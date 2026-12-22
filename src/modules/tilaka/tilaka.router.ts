import { Router } from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import {
  TILAKA_QR_MODELS,
  getTilakaConfig,
  getTilakaQrModel,
  requireTilakaEnabled,
  resolveSigningMode,
  saveTilakaConfig,
} from './tilaka-config.js';
import { recordAuditLog } from '../audit/audit.router.js';
import {
  EmeteraiError,
  activateFirstWaitingSigner,
  describeStampError,
  getEmeteraiState,
  isSignerGateClosed,
  refreshStamp,
  releaseStuckWorkflows,
  skipEmeterai,
  startStamping,
} from './emeterai.js';
import { getEmeteraiJenisDoc, getTilakaQuota } from './tilaka.service.js';
import type { AuthRequest } from '../../middleware/auth.js';
import { AuthService } from '../auth/auth.service.js';
import { PushService } from '../../lib/push.js';
import { sendNotification } from '../notifications/notifications.router.js';
import { triggerQueueUpdate } from '../../lib/firebase.js';
import {
  TILAKA_CONFIG,
  buildActivationWebviewUrl,
  buildChangeMfaWebviewUrl,
  buildChangeSignatureWebviewUrl,
  buildReenrollWebviewUrl,
  buildRegisterWebviewUrl,
  checkCertStatus,
  checkSignStatusTilakaLite,
  computeConsentHash,
  downloadSignedPdfBuffer,
  executeSignTilakaLite,
  formatTilakaDateExpire,
  formatTilakaTimestamp,
  generateUuid,
  getUserReenrollStatus,
  getUserRegStatus,
  registerForKycCheck,
  requestRevokeCertificate,
  requestSignTilakaLite,
  uploadPdfToTilakaLite,
  verifyCallbackValidationToken,
} from './tilaka.service.js';
import {
  TilakaSigningError,
  buildTilakaRequestId,
  prepareDocumentForTilakaSigning,
  resolveDocumentQrModel,
} from './tilaka-pdf.helper.js';
import { TILAKA_SNK_TEXT, TILAKA_SNK_VERSION } from './consent/snk-com-07-019-v2.0-id.js';
import {
  getTilakaMonitoring,
  NON_FINAL_STATUSES,
  type SignSlot,
  type SignStatusGroup,
} from './tilaka-monitoring.js';

const router = Router();

// S&K resmi dari Tilaka (COM-07-019 v2.0). Server SELALU memakai teks ini untuk consent_text
// & hash_consent; teks/versi dari klien diabaikan agar bukti persetujuan tidak bisa dimanipulasi.
const TILAKA_CONSENT_VERSION = TILAKA_SNK_VERSION;
const TILAKA_CONSENT_TEXT = TILAKA_SNK_TEXT;

const TILAKA_PUBLIC_DOCS = [
  { label: 'CP / CPS Tilaka', url: 'https://repository.tilaka.id/CP_CPS.pdf' },
  { label: 'Kebijakan Privasi', url: 'https://repository.tilaka.id/kebijakan-privasi.pdf' },
  { label: 'Kebijakan Jaminan', url: 'https://repository.tilaka.id/kebijakan-jaminan.pdf' },
  {
    label: 'Perjanjian Pemilik Sertifikat',
    url: 'https://repository.tilaka.id/perjanjian-pemilik-sertifikat.pdf',
  },
];

function getDefaultRedirectUrl(req: Request): string {
  const host = req.get('host') || 'localhost:4002';
  const proto = req.protocol || 'http';
  return `${proto}://${host}/api/tilaka/webview-done`;
}

/**
 * Finalize Amanah workflow step + save Tilaka signed PDF once Tilaka signing is DONE.
 */
async function finalizeTilakaSignedDocument(signReqId: string, presignedUrl?: string) {
  const signReq = await prisma.tilakaSignRequest.findUnique({
    where: { requestId: signReqId },
  });
  if (!signReq) return null;
  if (signReq.status === 'DONE' && signReq.signedPdfUrl) {
    return signReq;
  }

  let savedPdfUrl = signReq.signedPdfUrl;
  const downloadUrl = presignedUrl || signReq.presignedUrl;

  if (downloadUrl && !savedPdfUrl) {
    try {
      const pdfBuf = await downloadSignedPdfBuffer(downloadUrl);
      const uploadDir = process.env.UPLOAD_DIR || 'uploads';
      const absDir = path.resolve(process.cwd(), uploadDir);
      if (!fs.existsSync(absDir)) {
        fs.mkdirSync(absDir, { recursive: true });
      }
      const outFilename = `tilaka-signed-${signReq.documentId}-${Date.now()}.pdf`;
      const outPath = path.join(absDir, outFilename);
      fs.writeFileSync(outPath, pdfBuf);
      savedPdfUrl = `/uploads/${outFilename}`;
    } catch (err) {
      console.error('[Tilaka] Gagal mengunduh/menyimpan PDF bertandatangan:', err);
    }
  }

  const updatedSignReq = await prisma.tilakaSignRequest.update({
    where: { requestId: signReqId },
    data: {
      status: 'DONE',
      presignedUrl: downloadUrl || signReq.presignedUrl,
      signedPdfUrl: savedPdfUrl,
    },
  });

  // Update Amanah workflow step & DocumentSignature if step is still PENDING
  const step = await prisma.documentWorkflowStep.findUnique({
    where: { id: signReq.stepId },
    include: {
      workflowInstance: { include: { document: true } },
    },
  });

  if (step && step.status === 'PENDING') {
    const isPenandatangan = !step.roleId || step.roleId === 'PENANDATANGAN';
    const ops: any[] = [
      prisma.documentWorkflowStep.update({
        where: { id: step.id },
        data: {
          status: 'APPROVED',
          comment: signReq.comment || 'Ditandatangani secara elektronik melalui Tilaka',
          actionedAt: new Date(),
        },
      }),
    ];

    if (isPenandatangan) {
      ops.push(
        prisma.documentSignature.create({
          data: {
            documentId: signReq.documentId,
            userId: signReq.userId,
            signatureX: signReq.coordinateX ?? null,
            signatureY: signReq.coordinateY ?? null,
            pageNumber: signReq.pageNumber ?? 1,
            signedAt: new Date(),
          },
        })
      );
    }

    await prisma.$transaction(ops);

    const remainingUnapproved = await prisma.documentWorkflowStep.count({
      where: {
        workflowInstanceId: step.workflowInstanceId,
        status: { not: 'APPROVED' },
      },
    });

    if (remainingUnapproved === 0) {
      await prisma.$transaction([
        prisma.documentWorkflowInstance.update({
          where: { id: step.workflowInstanceId },
          data: { status: 'COMPLETED' },
        }),
        prisma.document.update({
          where: { id: signReq.documentId },
          data: { status: 'SIGNED' },
        }),
      ]);

      const docTitle = step.workflowInstance.document.title;
      const creatorId = step.workflowInstance.document.creatorId;
      triggerQueueUpdate(creatorId).catch(() => {});
      triggerQueueUpdate(signReq.userId).catch(() => {});

      Promise.all([
        PushService.sendNotification({
          userId: creatorId,
          title: 'Dokumen Selesai Ditandatangani',
          body: `Dokumen Anda "${docTitle}" telah selesai ditandatangani secara elektronik.`,
          data: { documentId: signReq.documentId, type: 'DOC_SIGNED' },
        }).catch(() => {}),
        sendNotification({
          userId: creatorId,
          type: 'DOC_SIGNED',
          title: 'Dokumen Selesai Ditandatangani',
          message: `Dokumen Anda "${docTitle}" telah selesai ditandatangani secara elektronik.`,
          link: `/documents/${signReq.documentId}`,
        }).catch(() => {}),
      ]).catch(() => {});
    } else {
      // Penandatangan berurutan: buka penandatangan berikutnya (WAITING → PENDING) + notifikasi,
      // sama seperti jalur "Setujui" di workflow. Tanpa ini alur berhenti setelah tanda tangan Tilaka pertama.
      const opened = isPenandatangan
        ? await activateFirstWaitingSigner(signReq.documentId, 'NEXT_SIGNER').catch((err) => {
            console.warn('[Tilaka] Gagal membuka penandatangan berikutnya:', err?.message || err);
            return false;
          })
        : false;
      const nextStep = opened
        ? null
        : await prisma.documentWorkflowStep.findFirst({
            where: { workflowInstanceId: step.workflowInstanceId, status: 'PENDING' },
            orderBy: { stepNumber: 'asc' },
          });
      if (nextStep && nextStep.userId) {
        triggerQueueUpdate(nextStep.userId).catch(() => {});
        const docTitle = step.workflowInstance.document.title;
        PushService.sendNotification({
          userId: nextStep.userId,
          title: 'Permohonan Persetujuan/Tanda Tangan',
          body: `Dokumen "${docTitle}" menunggu persetujuan Anda.`,
          data: { documentId: signReq.documentId, type: 'DOC_REVIEW' },
        }).catch(() => {});
      }
      triggerQueueUpdate(signReq.userId).catch(() => {});
    }
  }

  return updatedSignReq;
}

// ── WEBVIEW REDIRECT LANDING PAGE (for React Native WebView interception) ────
router.get('/webview-done', (req: Request, res: Response) => {
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  // Aman disisipkan ke <script>: JSON string + escape '<' agar tidak bisa menutup tag script
  const safeQsJs = JSON.stringify(qs).replace(/</g, '\\u003c');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Selesai</title></head>
<body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a;">
  <div style="text-align:center;padding:24px;">
    <h3 style="margin:0 0 8px;">Proses Selesai</h3>
    <p style="margin:0;color:#475569;font-size:14px;">Anda dapat menutup halaman ini untuk kembali ke aplikasi Amanah.</p>
    <script>
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'TILAKA_WEBVIEW_DONE', query: ${safeQsJs} }));
      }
    </script>
  </div>
</body>
</html>`);
});

// ── ADDON TILAKA: AKTIF / NONAKTIF (diatur admin dari web) ──────────────────
router.get('/config', authenticate, (_req: AuthRequest, res: Response) => {
  res.json({ status: 'success', data: getTilakaConfig() });
});

router.put(
  '/config',
  authenticate,
  authorize(['SUPER_ADMIN', 'ORG_ADMIN']),
  async (req: AuthRequest, res: Response) => {
    const { enabled, qrModel, emeteraiEnabled } = req.body || {};
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return res.status(400).json({ status: 'error', message: 'Field "enabled" harus boolean.' });
    }
    if (qrModel !== undefined && !TILAKA_QR_MODELS.includes(qrModel)) {
      return res.status(400).json({ status: 'error', message: 'Field "qrModel" harus DSNMUI atau TILAKA.' });
    }
    if (emeteraiEnabled !== undefined && typeof emeteraiEnabled !== 'boolean') {
      return res.status(400).json({ status: 'error', message: 'Field "emeteraiEnabled" harus boolean.' });
    }
    if (enabled === undefined && qrModel === undefined && emeteraiEnabled === undefined) {
      return res.status(400).json({ status: 'error', message: 'Kirim "enabled", "qrModel", dan/atau "emeteraiEnabled".' });
    }
    const before = getTilakaConfig();
    const updated = saveTilakaConfig({ enabled, qrModel, emeteraiEnabled }, req.user?.email || req.user?.fullName || req.user?.id);
    console.log(
      `[Tilaka Config] enabled ${before.enabled}→${updated.enabled}, qrModel ${before.qrModel}→${updated.qrModel}, emeterai ${before.emeteraiEnabled}→${updated.emeteraiEnabled} oleh ${updated.updatedBy}`
    );
    if (req.user?.id && req.user.organizationId) {
      await recordAuditLog({
        userId: req.user.id,
        organizationId: req.user.organizationId,
        action: 'TILAKA_CONFIG_UPDATE',
        resource: 'TILAKA',
        details: {
          before: { enabled: before.enabled, qrModel: before.qrModel, emeteraiEnabled: before.emeteraiEnabled },
          after: { enabled: updated.enabled, qrModel: updated.qrModel, emeteraiEnabled: updated.emeteraiEnabled },
        },
        ...(req.ip ? { ip: req.ip } : {}),
        ...(req.get('user-agent') ? { userAgent: req.get('user-agent')! } : {}),
      });
    }
    const parts: string[] = [];
    if (enabled !== undefined) {
      parts.push(
        enabled
          ? 'Tanda tangan elektronik Tilaka diaktifkan.'
          : 'Tanda tangan elektronik Tilaka dinonaktifkan. Penandatangan kembali memakai QR Code internal DSN-MUI.'
      );
    }
    if (qrModel !== undefined) {
      parts.push(
        updated.qrModel === 'TILAKA'
          ? 'Model QR: QR Tilaka di slot QR DSN-MUI.'
          : 'Model QR: QR DSN-MUI (default), tanda tangan Tilaka tak terlihat.'
      );
    }
    if (emeteraiEnabled !== undefined) {
      parts.push(
        updated.emeteraiEnabled
          ? 'e-Meterai diaktifkan untuk surat Invoice & Kwitansi ber-Tilaka.'
          : 'e-Meterai dinonaktifkan. Surat tidak lagi menunggu pembubuhan meterai.'
      );
    }
    if (before.enabled !== updated.enabled || before.emeteraiEnabled !== updated.emeteraiEnabled) {
      // Surat yang tertahan menunggu meterai dilepas bila meterai tidak lagi wajib.
      releaseStuckWorkflows().catch((err) => console.warn('[e-Meterai] Gagal melepas surat tertahan:', err));
    }
    res.json({ status: 'success', message: parts.join(' '), data: updated });
  }
);

// ── MODE TANDA TANGAN UNTUK SEBUAH SURAT (dipakai aplikasi mobile) ─────────────
router.get('/sign/mode/:documentId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const documentId = String(req.params.documentId);
    const stepId = req.query.stepId ? String(req.query.stepId) : '';
    const step = stepId
      ? await prisma.documentWorkflowStep.findUnique({ where: { id: stepId }, select: { roleId: true } })
      : null;
    const mode = await resolveSigningMode(documentId, step);
    const qrModel = await resolveDocumentQrModel(documentId, getTilakaQrModel());
    res.json({ status: 'success', data: { ...mode, qrModel } });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message || 'Gagal membaca mode tanda tangan' });
  }
});

// ── CONSENT S&K METADATA ─────────────────────────────────────────────────────
router.get('/consent', authenticate, (_req: AuthRequest, res: Response) => {
  res.json({
    status: 'success',
    data: {
      version: TILAKA_CONSENT_VERSION,
      consentText: TILAKA_CONSENT_TEXT,
      publicDocuments: TILAKA_PUBLIC_DOCS,
    },
  });
});

// ── SYNC & GET USER TILAKA STATUS ────────────────────────────────────────────
const TILAKA_USER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  tilakaName: true,
  tilakaCertStatus: true,
  tilakaRequestId: true,
  tilakaKycStatus: true,
  tilakaManualStatus: true,
  tilakaReasonCode: true,
  tilakaCertSerial: true,
  tilakaCertExpiry: true,
} as const;

/**
 * Tarik status terbaru langsung dari API Tilaka (userregstatus / userreenrollstatus
 * lalu checkcertstatus) dan simpan ke user. Dipakai oleh GET /status dan oleh callback,
 * sehingga isi body callback tidak pernah dipercaya begitu saja.
 */
async function syncUserTilakaStatus(userId: string) {
  let user = await prisma.user.findUnique({ where: { id: userId }, select: TILAKA_USER_SELECT });
  if (!user) return null;

  // 1. Sync KYC / Re-enroll status if user has tilakaRequestId and cert not yet active
  if (user.tilakaRequestId && user.tilakaCertStatus !== 3) {
    const isReenroll = user.tilakaRequestId.toLowerCase().startsWith('issue-');
    try {
      const kycRes = isReenroll
        ? await getUserReenrollStatus(user.tilakaRequestId)
        : await getUserRegStatus(user.tilakaRequestId);

      if (kycRes?.success && kycRes?.data) {
        const d = kycRes.data;
        const updateData: any = {
          tilakaKycStatus: d.status ?? user.tilakaKycStatus,
          tilakaManualStatus: d.manual_registration_status ?? user.tilakaManualStatus,
          tilakaReasonCode: d.reason_code ?? user.tilakaReasonCode,
        };
        if (d.tilaka_name) {
          updateData.tilakaName = d.tilaka_name;
        }
        user = await prisma.user.update({
          where: { id: user.id },
          data: updateData,
          select: TILAKA_USER_SELECT,
        });
      }
    } catch (err) {
      console.warn('[Tilaka] Sync KYC status warning:', err);
    }
  }

  // 2. Sync Certificate Status if tilakaName exists
  if (user.tilakaName) {
    try {
      const certRes = await checkCertStatus(user.tilakaName);
      if (typeof certRes?.status === 'number') {
        const firstCert = Array.isArray(certRes.data) && certRes.data[0] ? certRes.data[0] : null;
        user = await prisma.user.update({
          where: { id: user.id },
          data: {
            tilakaCertStatus: certRes.status,
            tilakaCertSerial: firstCert?.serialnumber ?? user.tilakaCertSerial,
            tilakaCertExpiry: firstCert?.expiry_date
              ? new Date(firstCert.expiry_date.replace(' ', 'T') + '+07:00')
              : user.tilakaCertExpiry,
          },
          select: TILAKA_USER_SELECT,
        });
      }
    } catch (err) {
      console.warn('[Tilaka] Sync checkcertstatus warning:', err);
    }
  }

  return user;
}

router.get('/status', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    // Saat addon nonaktif, jangan memanggil API Tilaka; cukup data tersimpan.
    const shouldSync = req.query.sync !== 'false' && getTilakaConfig().enabled;
    const user = shouldSync
      ? await syncUserTilakaStatus(req.user!.id)
      : await prisma.user.findUnique({ where: { id: req.user!.id }, select: TILAKA_USER_SELECT });

    if (!user) {
      return res.status(404).json({ status: 'error', message: 'User tidak ditemukan' });
    }

    res.json({ status: 'success', data: { ...user, tilakaEnabled: getTilakaConfig().enabled } });
  } catch (err: any) {
    console.error('[Tilaka] GET /status error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memeriksa status Tilaka' });
  }
});

// ── REGISTER / RESUME REGISTRATION WEBVIEW ────────────────────────────────────
router.post('/register', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const { email, name, nik, photoKtpBase64, isApproved, forceNew } = req.body;
    const redirectUrl = req.body.redirectUrl || getDefaultRedirectUrl(req);

    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) return res.status(404).json({ status: 'error', message: 'User tidak ditemukan' });

    // IAT Register 5.0 / 6.0: Resume active request_id if still in B/D or manual P/I
    if (!forceNew && user.tilakaRequestId && !user.tilakaRequestId.toLowerCase().startsWith('issue-')) {
      try {
        const regStatus = await getUserRegStatus(user.tilakaRequestId);
        const st = regStatus?.data?.status;
        const mst = regStatus?.data?.manual_registration_status;
        const reasonCode = regStatus?.data?.reason_code;
        if (
          reasonCode !== '3' &&
          (['B', 'D'].includes(st) || ['P', 'I'].includes(mst))
        ) {
          const webviewUrl = buildRegisterWebviewUrl(user.tilakaRequestId, redirectUrl);
          return res.json({
            status: 'success',
            data: {
              resumed: true,
              requestId: user.tilakaRequestId,
              webviewUrl,
            },
          });
        }
      } catch {
        // Proceed to create a new registration if status check fails
      }
    }

    if (!isApproved) {
      return res.status(400).json({
        status: 'error',
        message: 'Anda wajib menyetujui Syarat & Ketentuan Tilaka sebelum mendaftar.',
      });
    }
    if (!nik || !/^\d{16}$/.test(String(nik).trim())) {
      return res.status(400).json({ status: 'error', message: 'NIK harus 16 digit angka.' });
    }
    if (!photoKtpBase64) {
      return res.status(400).json({ status: 'error', message: 'Foto KTP (base64) wajib diunggah.' });
    }

    // Nama & email yang sama dipakai di generateUUID (wajib untuk channel korporasi)
    // dan di registerForKycCheck.
    const regName = String(name || user.fullName || '').trim();
    const regEmail = String(email || user.email || '').trim();
    if (!regName || !regEmail) {
      return res.status(400).json({
        status: 'error',
        message: 'Nama lengkap dan email wajib diisi untuk registrasi sertifikat Tilaka.',
      });
    }

    const uuidRes = await generateUuid({ name: regName, email: regEmail });
    const requestId = uuidRes?.data?.[0];
    if (!uuidRes?.success || !requestId) {
      return res.status(400).json({
        status: 'error',
        message: uuidRes?.message || 'Gagal generate UUID dari Tilaka',
      });
    }

    const finalConsentText = TILAKA_CONSENT_TEXT;
    const finalVersion = TILAKA_CONSENT_VERSION.slice(0, 20);
    const consentTimestamp = formatTilakaTimestamp();
    const hashConsent = computeConsentHash(finalConsentText, finalVersion, consentTimestamp);
    // date_expire: batas waktu registration_id (maks 7 hari menurut Tilaka). Pakai 24 jam.
    const dateExpire = formatTilakaDateExpire(new Date(Date.now() + 24 * 60 * 60 * 1000));

    // Field persis seperti Postman: Register/registerForKycCheck
    const kycRes = await registerForKycCheck({
      registration_id: requestId,
      email: regEmail,
      name: regName,
      date_expire: dateExpire,
      nik: String(nik).trim(),
      photo_ktp: photoKtpBase64,
      is_approved: true,
      consent_text: finalConsentText,
      version: finalVersion,
      hash_consent: hashConsent,
      consent_timestamp: consentTimestamp,
    });

    if (!kycRes?.success) {
      return res.status(400).json({
        status: 'error',
        message: kycRes?.message || 'Registrasi KYC ditolak oleh Tilaka',
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        tilakaRequestId: requestId,
        tilakaKycStatus: 'B',
        tilakaManualStatus: null,
        tilakaReasonCode: null,
      },
    });

    const webviewUrl = buildRegisterWebviewUrl(requestId, redirectUrl);
    res.json({
      status: 'success',
      data: {
        resumed: false,
        requestId,
        webviewUrl,
      },
    });
  } catch (err: any) {
    console.error('[Tilaka] POST /register error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memproses registrasi Tilaka' });
  }
});

// ── ACTIVATION WEBVIEW URL ───────────────────────────────────────────────────
router.post('/activation-url', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.tilakaRequestId) {
      return res.status(400).json({
        status: 'error',
        message: 'Belum ada request ID registrasi/re-enroll. Silakan lakukan registrasi terlebih dahulu.',
      });
    }
    const redirectUrl = req.body.redirectUrl || getDefaultRedirectUrl(req);
    const isReenroll = user.tilakaRequestId.toLowerCase().startsWith('issue-');
    const webviewUrl = buildActivationWebviewUrl(user.tilakaRequestId, redirectUrl, isReenroll);
    res.json({ status: 'success', data: { webviewUrl, requestId: user.tilakaRequestId } });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── RE-ENROLL ────────────────────────────────────────────────────────────────
router.post('/reenroll', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const { isApproved } = req.body;
    const redirectUrl = req.body.redirectUrl || getDefaultRedirectUrl(req);

    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.tilakaName) {
      return res.status(400).json({
        status: 'error',
        message: 'Akun belum memiliki Tilaka Name. Silakan lakukan registrasi baru.',
      });
    }
    if (!isApproved) {
      return res.status(400).json({
        status: 'error',
        message: 'Anda wajib menyetujui Syarat & Ketentuan Tilaka sebelum re-enroll.',
      });
    }

    const uuidRes = await generateUuid({
      requestType: 're_enroll',
      userIdentifier: user.tilakaName,
    });
    const issueId = uuidRes?.data?.[0];
    if (!uuidRes?.success || !issueId) {
      return res.status(400).json({
        status: 'error',
        message: uuidRes?.message || 'Gagal generate UUID re-enroll dari Tilaka',
      });
    }

    const finalConsentText = TILAKA_CONSENT_TEXT;
    const finalVersion = TILAKA_CONSENT_VERSION.slice(0, 20);
    const consentTimestamp = formatTilakaTimestamp();
    const hashConsent = computeConsentHash(finalConsentText, finalVersion, consentTimestamp);

    // Field persis seperti Postman: Re-enroll/registerForKycCheck re-enroll
    const kycRes = await registerForKycCheck({
      registration_id: issueId,
      consent_text: finalConsentText,
      is_approved: true,
      version: finalVersion,
      hash_consent: hashConsent,
      consent_timestamp: consentTimestamp,
    });
    if (!kycRes?.success) {
      return res.status(400).json({
        status: 'error',
        message: kycRes?.message || 'Re-enroll ditolak oleh Tilaka',
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        tilakaRequestId: issueId,
        tilakaKycStatus: 'B',
        tilakaReasonCode: null,
      },
    });

    const webviewUrl = buildReenrollWebviewUrl(issueId, redirectUrl);
    res.json({
      status: 'success',
      data: { issueId, webviewUrl },
    });
  } catch (err: any) {
    console.error('[Tilaka] POST /reenroll error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memproses re-enroll' });
  }
});

// ── CHANGE MFA & SIGNATURE WEBVIEW URLS ──────────────────────────────────────
router.post('/mfa-url', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.tilakaName) {
      return res.status(400).json({ status: 'error', message: 'Akun Tilaka belum ditautkan.' });
    }
    const redirectUrl = req.body.redirectUrl || getDefaultRedirectUrl(req);
    const webviewUrl = buildChangeMfaWebviewUrl(user.tilakaName, redirectUrl);
    res.json({ status: 'success', data: { webviewUrl } });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/signature-setting-url', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.tilakaName) {
      return res.status(400).json({ status: 'error', message: 'Akun Tilaka belum ditautkan.' });
    }
    const redirectUrl = req.body.redirectUrl || getDefaultRedirectUrl(req);
    const webviewUrl = buildChangeSignatureWebviewUrl(user.tilakaName, redirectUrl);
    res.json({ status: 'success', data: { webviewUrl } });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── REVOKE CERTIFICATE ───────────────────────────────────────────────────────
router.post('/revoke', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ status: 'error', message: 'Alasan pencabutan sertifikat wajib diisi.' });
    }
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.tilakaName) {
      return res.status(400).json({ status: 'error', message: 'Akun Tilaka belum ditautkan.' });
    }

    const revokeRes = await requestRevokeCertificate(user.tilakaName, String(reason).trim());
    if (!revokeRes?.success || !Array.isArray(revokeRes?.data) || revokeRes.data.length < 2) {
      return res.status(400).json({
        status: 'error',
        message: revokeRes?.message || 'Gagal mengajukan revoke sertifikat',
      });
    }

    const [revokeId, webviewUrl] = revokeRes.data;
    res.json({ status: 'success', data: { revokeId, webviewUrl } });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── SIGNING FLOW (TILAKA LITE + AMANAH QR CODE) ──────────────────────────────
/**
 * qr_option selalu QRONLY. Slot QR surat berbentuk persegi (model TILAKA) atau 1 × 1 (model DSNMUI),
 * sedangkan Tilaka mewajibkan height < width untuk QRCOMBINE (QR + teks) — terbukti dari respons
 * "invalid dimension: height (43) must be less than width (43) for qr_option: QRCOMBINE".
 * TILAKA_QR_OPTION tidak dipakai lagi; bila masih di-set, hanya dicatat sebagai peringatan.
 */
const TILAKA_QR_OPTION = 'QRONLY' as const;
if (process.env.TILAKA_QR_OPTION && process.env.TILAKA_QR_OPTION.trim().toUpperCase() !== TILAKA_QR_OPTION) {
  console.warn(
    `[Tilaka] TILAKA_QR_OPTION=${process.env.TILAKA_QR_OPTION} diabaikan: qr_option selalu QRONLY (model QR diatur di Pengaturan).`
  );
}

router.post('/sign/initiate', authenticate, requireTilakaEnabled, async (req: AuthRequest, res: Response) => {
  try {
    const { documentId, stepId, comment, pin, redirectUrl } = req.body;
    if (!documentId || !stepId) {
      return res.status(400).json({ status: 'error', message: 'documentId dan stepId wajib diisi.' });
    }

    // PIN Amanah tidak diwajibkan: tanda tangan tersertifikasi diautentikasi oleh MFA penyelenggara
    // sertifikat di webview (Tilaka Name + kata sandi, lalu face recognition / OTP). Aplikasi
    // versi lama masih mengirim PIN; bila dikirim, PIN tetap diverifikasi.
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) return res.status(404).json({ status: 'error', message: 'User tidak ditemukan' });

    if (user.pinHash && pin) {
      const isPinValid = await AuthService.comparePassword(pin, user.pinHash);
      if (!isPinValid) {
        return res.status(401).json({ status: 'error', message: 'PIN yang Anda masukkan salah.' });
      }
    }

    // Verify workflow step belongs to this user and is PENDING
    const step = await prisma.documentWorkflowStep.findUnique({
      where: { id: stepId },
      include: { workflowInstance: true },
    });
    if (
      !step ||
      step.workflowInstance.documentId !== documentId ||
      step.userId !== user.id ||
      step.status !== 'PENDING'
    ) {
      return res.status(400).json({ status: 'error', message: 'Langkah persetujuan tidak valid atau sudah diproses.' });
    }

    // Cegah tanda tangan ganda selama tanda tangan sebelumnya masih diverifikasi.
    const waiting = await findWaitingSignRequest(documentId, { stepId });
    if (waiting) {
      return res.status(409).json({
        status: 'error',
        code: 'SIGN_PENDING_VERIFICATION',
        message: 'Tanda tangan Anda untuk surat ini sedang menunggu verifikasi. Status akan diperbarui otomatis.',
      });
    }

    // Tilaka hanya untuk penandatangan pada surat yang mengaktifkan Tilaka.
    const mode = await resolveSigningMode(documentId, step);
    if (!mode.useTilaka) {
      return res.status(409).json({
        status: 'error',
        code: 'TILAKA_NOT_USED',
        message: 'Surat ini ditandatangani dengan QR Code DSN-MUI (tanpa Tilaka).',
      });
    }

    // Mandatory Tilaka active certificate check (IAT Signing 5.0)
    if (!user.tilakaName) {
      return res.status(400).json({
        status: 'error',
        code: 'TILAKA_NOT_REGISTERED',
        message: 'Akun Anda belum terdaftar/tertaut dengan sertifikat elektronik Tilaka. Silakan registrasi di menu Profil Saya.',
      });
    }

    // Live check certificate status with Tilaka before signing
    const certRes = await checkCertStatus(user.tilakaName);
    const liveStatus = typeof certRes?.status === 'number' ? certRes.status : user.tilakaCertStatus;
    if (liveStatus !== user.tilakaCertStatus) {
      await prisma.user.update({
        where: { id: user.id },
        data: { tilakaCertStatus: liveStatus },
      });
    }

    if (liveStatus !== 3) {
      const code = liveStatus === 2 ? 'TILAKA_NEED_ACTIVATION' : liveStatus === 0 ? 'TILAKA_CERT_INACTIVE' : 'TILAKA_NOT_ACTIVE';
      return res.status(400).json({
        status: 'error',
        code,
        tilakaCertStatus: liveStatus,
        message:
          liveStatus === 2
            ? 'Sertifikat Tilaka Anda sudah terbit namun belum diaktivasi. Silakan selesaikan aktivasi di menu Profil Saya.'
            : liveStatus === 1
              ? 'Sertifikat Tilaka Anda masih dalam proses verifikasi validator.'
              : 'Sertifikat Tilaka Anda belum aktif atau sudah expired/revoked. Silakan lakukan registrasi/re-enroll di menu Profil Saya.',
      });
    }

    // 1. Prepare PDF & Amanah QR Code (signature_image)
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    let prepared;
    try {
      prepared = await prepareDocumentForTilakaSigning(documentId, user.id, baseUrl, getTilakaQrModel());
    } catch (e: any) {
      if (e instanceof TilakaSigningError) {
        return res.status(409).json({ status: 'error', code: e.code, message: e.message });
      }
      throw e;
    }

    // 2. Upload PDF to Tilaka Lite (103.30.247.35:8088)
    const uploadRes = await uploadPdfToTilakaLite(prepared.pdfBuffer, prepared.originalFilename);
    if (!uploadRes?.success || !uploadRes?.filename) {
      return res.status(502).json({
        status: 'error',
        message: uploadRes?.message || 'Gagal mengunggah PDF ke Tilaka Lite',
      });
    }

    // 3. Request Sign with Amanah's own QR Code as signature_image
    //    Field persis seperti Postman: Signing/requestsign
    const signerEmail = (user.email || '').trim();
    if (!signerEmail) {
      return res.status(400).json({
        status: 'error',
        message: 'Email akun Anda kosong. Email wajib untuk permintaan tanda tangan Tilaka.',
      });
    }
    // Model QR tersimpan di request_id (amn-d- = QR DSN-MUI, amn-t- = QR Tilaka).
    const requestId = buildTilakaRequestId(prepared.qrModel);
    console.log(
      `[Tilaka] requestsign ${requestId} model=${prepared.qrModel} hal=${prepared.placement.pageNumber} ` +
        `x=${prepared.placement.coordinateX} y=${prepared.placement.coordinateY} ` +
        `${prepared.placement.width}x${prepared.placement.height}pt`
    );
    const reqSignRes = await requestSignTilakaLite({
      request_id: requestId,
      signatures: [
        {
          user_identifier: user.tilakaName,
          email: signerEmail,
          // QR verifikasi Amanah (dengan logo DSN), base64 ber-header sesuai konfirmasi Tilaka
          signature_image: prepared.qrDataUrl,
        },
      ],
      list_pdf: [
        {
          filename: uploadRes.filename,
          signatures: [
            {
              user_identifier: user.tilakaName,
              email: signerEmail,
              // Konfirmasi Tilaka: qr_option di body requestsign. QRONLY = QR saja (pas di slot persegi).
              qr_option: TILAKA_QR_OPTION,
              reason: 'Ditandatangani secara elektronik melalui Sistem Digital Amanah DSN-MUI',
              location: 'Jakarta',
              width: prepared.placement.width,
              height: prepared.placement.height,
              coordinate_x: prepared.placement.coordinateX,
              coordinate_y: prepared.placement.coordinateY,
              page_number: prepared.placement.pageNumber,
            },
          ],
        },
      ],
    });

    if (!reqSignRes?.success || !Array.isArray(reqSignRes?.auth_urls) || !reqSignRes.auth_urls[0]?.url) {
      return res.status(400).json({
        status: 'error',
        message: reqSignRes?.message || 'Gagal membuat permintaan tanda tangan di Tilaka Lite',
      });
    }

    const rawAuthUrl: string = reqSignRes.auth_urls[0].url;
    const finalRedirect = redirectUrl || getDefaultRedirectUrl(req);
    const sep = rawAuthUrl.includes('?') ? '&' : '?';
    const authUrl = `${rawAuthUrl}${sep}redirect_url=${encodeURIComponent(finalRedirect)}&lang=id`;

    await prisma.tilakaSignRequest.create({
      data: {
        requestId,
        documentId,
        stepId,
        userId: user.id,
        tilakaName: user.tilakaName,
        tilakaFilename: uploadRes.filename,
        authUrl,
        status: 'UNAUTHORIZED',
        comment: comment || null,
        coordinateX: prepared.placement.coordinateX,
        coordinateY: prepared.placement.coordinateY,
        width: prepared.placement.width,
        height: prepared.placement.height,
        pageNumber: prepared.placement.pageNumber,
      },
    });

    res.json({
      status: 'success',
      data: {
        requestId,
        authUrl,
        tilakaFilename: uploadRes.filename,
        qrModel: prepared.qrModel,
      },
    });
  } catch (err: any) {
    console.error('[Tilaka] POST /sign/initiate error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memulai proses tanda tangan Tilaka' });
  }
});

router.post('/sign/execute', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { requestId } = req.body;
    if (!requestId) {
      return res.status(400).json({ status: 'error', message: 'requestId wajib diisi.' });
    }

    const signReq = await prisma.tilakaSignRequest.findUnique({ where: { requestId } });
    if (!signReq || signReq.userId !== req.user!.id) {
      return res.status(404).json({ status: 'error', message: 'Permintaan tanda tangan tidak ditemukan.' });
    }

    const execRes = await executeSignTilakaLite(requestId, signReq.tilakaName);
    if (!execRes?.success) {
      return res.status(400).json({
        status: 'error',
        message: execRes?.message || 'Gagal mengeksekusi tanda tangan di Tilaka Lite',
      });
    }

    await prisma.tilakaSignRequest.update({
      where: { requestId },
      data: { status: 'PROCESS' },
    });

    res.json({ status: 'success', message: execRes.message, data: { requestId } });
  } catch (err: any) {
    console.error('[Tilaka] POST /sign/execute error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal mengeksekusi tanda tangan' });
  }
});

/**
 * Status checksignstatus menurut PRD signing Tilaka:
 *   UNAUTHORIZED = request sign berhasil, menunggu MFA; PROCESS = sedang ditandatangani;
 *   DONE = selesai; FAILED = gagal; DENIED = MFA gagal 5x;
 *   IDLE (user_info) = error proses: jaringan / REST / proxy / token kedaluwarsa.
 */
const TILAKA_SIGN_FAILED_MESSAGES: Record<string, string> = {
  FAILED: 'Proses tanda tangan di Tilaka gagal. Silakan tandatangani ulang.',
  DENIED: 'Otentikasi Tilaka gagal 5 kali. Silakan tandatangani ulang untuk membuat permintaan baru.',
  IDLE: 'Terjadi gangguan saat proses tanda tangan di Tilaka (jaringan atau sesi kedaluwarsa). Silakan tandatangani ulang.',
};

/**
 * Ambil status tanda tangan langsung dari Tilaka (/api/v1/checksignstatus) dan, bila DONE,
 * finalisasi workflow Amanah. Presigned URL hanya diambil dari respons API ini, tidak dari callback.
 */
async function pullSignStatusFromTilaka(signReq: {
  requestId: string;
  tilakaName: string;
  status: string;
  signedPdfUrl: string | null;
}) {
  const statusRes = await checkSignStatusTilakaLite(signReq.requestId);
  const userStatusObj = Array.isArray(statusRes?.status)
    ? statusRes.status.find((s: any) => s.user_identifier === signReq.tilakaName) || statusRes.status[0]
    : null;
  const signStatus: string = userStatusObj?.status || statusRes?.message || signReq.status;
  const pdfInfo = Array.isArray(statusRes?.list_pdf) ? statusRes.list_pdf[0] : null;
  const presignedUrl: string | undefined = pdfInfo?.presigned_url;

  if (signStatus === 'DONE') {
    const finalized = await finalizeTilakaSignedDocument(signReq.requestId, presignedUrl);
    return {
      signStatus: 'DONE',
      presignedUrl: finalized?.presignedUrl || presignedUrl,
      signedPdfUrl: finalized?.signedPdfUrl ?? null,
      finalized: true,
    };
  }

  // Status akhir gagal (PRD signing Tilaka): penandatangan cukup menandatangani ulang,
  // yang selalu membuat request_id baru (DENIED tidak bisa diulang dengan request yang sama).
  if (TILAKA_SIGN_FAILED_MESSAGES[signStatus]) {
    await prisma.tilakaSignRequest.update({
      where: { requestId: signReq.requestId },
      data: { status: signStatus, errorMessage: TILAKA_SIGN_FAILED_MESSAGES[signStatus] },
    });
    return {
      signStatus,
      message: TILAKA_SIGN_FAILED_MESSAGES[signStatus],
      presignedUrl,
      signedPdfUrl: signReq.signedPdfUrl,
      finalized: false,
    };
  }

  return { signStatus, presignedUrl, signedPdfUrl: signReq.signedPdfUrl, finalized: false };
}

/**
 * Penyelesai otomatis: callback hash-sign tidak selalu sampai, dan aplikasi hanya mengecek
 * beberapa detik setelah otentikasi. Fungsi ini dipanggil berkala oleh server untuk menarik
 * status permintaan yang sedang diproses (PROCESS) dan yang sudah DONE tetapi
 * PDF-nya belum berhasil diunduh, lalu memfinalisasi workflow Amanah bila Tilaka sudah DONE.
 * Tetap berjalan walau addon dinonaktifkan agar proses yang sudah dimulai bisa selesai.
 */
let tilakaSignSyncRunning = false;
export async function syncPendingTilakaSignRequests(): Promise<void> {
  if (tilakaSignSyncRunning) return;
  tilakaSignSyncRunning = true;
  try {
    const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const pending = await prisma.tilakaSignRequest.findMany({
      where: {
        createdAt: { gte: since },
        OR: [
          { status: { in: ['PENDING', 'PROCESS'] } },
          { status: 'DONE', signedPdfUrl: null },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    for (const signReq of pending) {
      try {
        const result = await pullSignStatusFromTilaka(signReq);
        if (result.signStatus !== signReq.status || result.finalized) {
          console.log(`[Tilaka] Sync tanda tangan ${signReq.requestId}: ${signReq.status} -> ${result.signStatus}`);
        }
      } catch (err: any) {
        console.warn(`[Tilaka] Sync tanda tangan ${signReq.requestId} gagal:`, err?.message || err);
      }
    }
  } catch (err) {
    console.warn('[Tilaka] Sync tanda tangan berkala gagal:', err);
  } finally {
    tilakaSignSyncRunning = false;
  }
}

router.get('/sign/status/:requestId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const requestId = String(req.params.requestId);
    const signReq = await prisma.tilakaSignRequest.findUnique({ where: { requestId } });
    if (!signReq || signReq.userId !== req.user!.id) {
      return res.status(404).json({ status: 'error', message: 'Permintaan tanda tangan tidak ditemukan.' });
    }

    if (signReq.status === 'DONE' && signReq.signedPdfUrl) {
      return res.json({
        status: 'success',
        data: {
          requestId,
          signStatus: 'DONE',
          presignedUrl: signReq.presignedUrl,
          signedPdfUrl: signReq.signedPdfUrl,
          finalized: true,
        },
      });
    }

    const result = await pullSignStatusFromTilaka(signReq);
    res.json({ status: 'success', data: { requestId, ...result } });
  } catch (err: any) {
    console.error('[Tilaka] GET /sign/status error:', err);
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memeriksa status tanda tangan' });
  }
});

// ── DASHBOARD E-SIGN (monitoring penggunaan, khusus admin) ───────────────────────
const MONITORING_ROLES = ['SUPER_ADMIN', 'ORG_ADMIN'];
const KNOWN_SIGN_STATUSES = ['UNAUTHORIZED', 'PENDING', 'PROCESS', 'DONE', 'FAILED', 'DENIED', 'IDLE'];

function parseDateParam(v: unknown, endOfDay = false): Date | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+07:00`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

async function lastMonitoringSync() {
  const log = await prisma.auditLog.findFirst({
    where: { action: 'TILAKA_MONITORING_SYNC' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, newValue: true, user: { select: { fullName: true } } },
  });
  return log ? { at: log.createdAt, by: log.user?.fullName || null, result: log.newValue } : null;
}

// ── E-METERAI ─────────────────────────────────────────────────────────────────
let jenisDocCache: { at: number; data: any[] } | null = null;

router.get('/emeterai/jenisdoc', authenticate, async (_req: AuthRequest, res: Response) => {
  try {
    if (!jenisDocCache || Date.now() - jenisDocCache.at > 3600_000) {
      const r = await getEmeteraiJenisDoc();
      if (!r?.success || !Array.isArray(r.data)) {
        return res.status(502).json({ status: 'error', message: r?.message || 'Daftar jenis dokumen e-Meterai tidak tersedia.' });
      }
      jenisDocCache = { at: Date.now(), data: r.data.map((d: any) => ({ id: d.id, kode: String(d.kode), nama: String(d.nama) })) };
    }
    res.json({ status: 'success', data: jenisDocCache.data });
  } catch (err: any) {
    res.status(502).json({ status: 'error', message: err?.message || 'Gagal memuat jenis dokumen e-Meterai.' });
  }
});

router.get('/emeterai/quota', authenticate, authorize(MONITORING_ROLES), async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ status: 'success', data: await getTilakaQuota() });
  } catch (err: any) {
    res.status(502).json({ status: 'error', message: err?.message || 'Gagal memuat kuota.' });
  }
});

async function emeteraiStateResponse(documentId: string) {
  let state = await getEmeteraiState(documentId);
  if (state.phase === 'PROCESSING' && state.stamp) {
    await refreshStamp(state.stamp.requestId).catch((err) =>
      console.warn(`[e-Meterai] Cek status ${state.stamp?.requestId} gagal:`, err?.message || err)
    );
    state = await getEmeteraiState(documentId);
  } else if (state.templateCode && ['NOT_REQUIRED', 'SKIPPED', 'SUCCESS', 'SIGNING_STARTED'].includes(state.phase)) {
    // Surat yang sempat tertahan (mis. addon dimatikan, atau penandatangan berikutnya tidak terbuka
    // setelah tanda tangan Tilaka) dilanjutkan ke penandatangan.
    if (!(await isSignerGateClosed(documentId))) {
      await activateFirstWaitingSigner(documentId, state.phase === 'SIGNING_STARTED' ? 'NEXT_SIGNER' : 'RELEASE');
    }
  }
  return {
    ...state,
    stamp: state.stamp ? { ...state.stamp, userMessage: state.stamp.errorMessage ? describeStampError(state.stamp.errorMessage) : null } : null,
  };
}

async function canManageEmeterai(req: AuthRequest, documentId: string) {
  if (['SUPER_ADMIN', 'ORG_ADMIN'].includes(req.user!.role)) return true;
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { creatorId: true } });
  return doc?.creatorId === req.user!.id;
}

function sendEmeteraiError(res: Response, err: any) {
  if (err instanceof EmeteraiError) {
    return res.status(err.httpStatus).json({ status: 'error', code: err.code, message: err.message });
  }
  console.error('[e-Meterai] Error:', err);
  return res.status(500).json({ status: 'error', code: 'EMETERAI_ERROR', message: err?.message || 'Terjadi kesalahan e-Meterai.' });
}

router.get('/emeterai/:documentId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const documentId = String(req.params.documentId);
    const data = await emeteraiStateResponse(documentId);
    res.json({ status: 'success', data: { ...data, canManage: await canManageEmeterai(req, documentId) } });
  } catch (err) {
    sendEmeteraiError(res, err);
  }
});

router.post('/emeterai/:documentId/stamp', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const documentId = String(req.params.documentId);
    if (!(await canManageEmeterai(req, documentId))) {
      return res.status(403).json({ status: 'error', message: 'Hanya pembuat surat atau admin yang dapat membubuhkan e-Meterai.' });
    }
    const { namaDoc, namaDocLabel } = req.body || {};
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const stamp = await startStamping({
      documentId,
      userId: req.user!.id,
      baseUrl,
      ...(typeof namaDoc === 'string' ? { namaDoc } : {}),
      ...(typeof namaDocLabel === 'string' ? { namaDocLabel } : {}),
    });
    if (req.user?.organizationId) {
      await recordAuditLog({
        userId: req.user.id,
        organizationId: req.user.organizationId,
        action: 'EMETERAI_STAMP',
        resource: 'DOCUMENT',
        resourceId: documentId,
        details: { requestId: stamp?.requestId, status: stamp?.status, namaDoc: stamp?.namaDoc, error: stamp?.errorMessage },
        ...(req.ip ? { ip: req.ip } : {}),
      }).catch(() => {});
    }
    const data = await emeteraiStateResponse(documentId);
    if (stamp?.status === 'FAILED') {
      return res.status(422).json({
        status: 'error',
        code: 'EMETERAI_FAILED',
        message: describeStampError(stamp.errorMessage),
        data,
      });
    }
    res.json({ status: 'success', message: 'e-Meterai sedang dibubuhkan.', data });
  } catch (err) {
    sendEmeteraiError(res, err);
  }
});

router.post(
  '/emeterai/:documentId/skip',
  authenticate,
  authorize(['SUPER_ADMIN', 'ORG_ADMIN']),
  async (req: AuthRequest, res: Response) => {
    try {
      const documentId = String(req.params.documentId);
      const reason = String(req.body?.reason || '').trim();
      if (!reason) return res.status(400).json({ status: 'error', message: 'Alasan wajib diisi.' });
      await skipEmeterai(documentId, req.user!.id, reason);
      if (req.user?.organizationId) {
        await recordAuditLog({
          userId: req.user.id,
          organizationId: req.user.organizationId,
          action: 'EMETERAI_SKIP',
          resource: 'DOCUMENT',
          resourceId: documentId,
          details: { reason },
          ...(req.ip ? { ip: req.ip } : {}),
        }).catch(() => {});
      }
      res.json({ status: 'success', message: 'Surat dilanjutkan ke penandatangan tanpa e-Meterai.', data: await emeteraiStateResponse(documentId) });
    } catch (err) {
      sendEmeteraiError(res, err);
    }
  }
);

router.get('/monitoring', authenticate, authorize(MONITORING_ROLES), async (req: AuthRequest, res: Response) => {
  try {
    const pick = <T extends string>(v: unknown, allowed: readonly T[]) =>
      typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(5, parseInt(String(req.query.pageSize || '20'), 10) || 20));
    const from = parseDateParam(req.query.from);
    const to = parseDateParam(req.query.to, true);
    const status = pick<SignStatusGroup>(req.query.status, ['SELESAI', 'MENUNGGU_OTENTIKASI', 'DIPROSES', 'GAGAL']);
    const slot = pick<SignSlot>(req.query.slot, ['KIRI', 'KANAN', 'TANPA_SLOT']);
    const qrModel = pick<'DSNMUI' | 'TILAKA'>(req.query.qrModel, ['DSNMUI', 'TILAKA']);
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 100) : undefined;

    const [data, lastSync] = await Promise.all([
      getTilakaMonitoring({
        page,
        pageSize,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(status ? { status } : {}),
        ...(slot ? { slot } : {}),
        ...(qrModel ? { qrModel } : {}),
        ...(search ? { search } : {}),
      }),
      lastMonitoringSync(),
    ]);
    res.json({ status: 'success', data: { ...data, lastSync, config: getTilakaConfig() } });
  } catch (err: any) {
    console.error('[Tilaka] GET /monitoring error:', err);
    res.status(500).json({ status: 'error', message: 'Gagal memuat data monitoring e-sign.' });
  }
});

let monitoringSyncRunning = false;
router.post('/monitoring/sync', authenticate, authorize(MONITORING_ROLES), async (req: AuthRequest, res: Response) => {
  if (monitoringSyncRunning) {
    return res.status(409).json({ status: 'error', message: 'Sinkronisasi sedang berjalan. Silakan tunggu.' });
  }
  monitoringSyncRunning = true;
  const startedAt = Date.now();
  try {
    // Hanya permintaan yang belum final (90 hari terakhir); yang sudah final tidak berubah lagi.
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const candidates = await prisma.tilakaSignRequest.findMany({
      where: {
        createdAt: { gte: since },
        OR: [{ status: { in: NON_FINAL_STATUSES } }, { status: 'DONE', signedPdfUrl: null }],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const result = { checked: 0, changed: 0, finalized: 0, errors: 0, remaining: 0 };
    const queue = [...candidates];
    const worker = async () => {
      for (let signReq = queue.shift(); signReq; signReq = queue.shift()) {
        try {
          const pulled = await pullSignStatusFromTilaka(signReq);
          result.checked++;
          if (pulled.finalized) result.finalized++;
          const next = pulled.signStatus;
          if (next !== signReq.status && KNOWN_SIGN_STATUSES.includes(next)) {
            result.changed++;
            // DONE & status gagal sudah disimpan oleh pullSignStatusFromTilaka; status antara disimpan di sini.
            if (NON_FINAL_STATUSES.includes(next)) {
              await prisma.tilakaSignRequest.update({ where: { id: signReq.id }, data: { status: next } });
            }
          }
        } catch (err) {
          result.errors++;
          console.warn(`[Tilaka] monitoring sync ${signReq.requestId} gagal:`, err);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    result.remaining = Math.max(
      0,
      (await prisma.tilakaSignRequest.count({
        where: {
          createdAt: { gte: since },
          OR: [{ status: { in: NON_FINAL_STATUSES } }, { status: 'DONE', signedPdfUrl: null }],
        },
      }))
    );

    const summary = { ...result, durationMs: Date.now() - startedAt };
    if (req.user?.id && req.user.organizationId) {
      await recordAuditLog({
        userId: req.user.id,
        organizationId: req.user.organizationId,
        action: 'TILAKA_MONITORING_SYNC',
        resource: 'TILAKA',
        details: summary,
        ...(req.ip ? { ip: req.ip } : {}),
        ...(req.get('user-agent') ? { userAgent: req.get('user-agent')! } : {}),
      });
    }
    res.json({ status: 'success', data: { ...summary, lastSync: await lastMonitoringSync() } });
  } catch (err: any) {
    console.error('[Tilaka] POST /monitoring/sync error:', err);
    res.status(500).json({ status: 'error', message: 'Sinkronisasi status dari penyelenggara sertifikat gagal.' });
  } finally {
    monitoringSyncRunning = false;
  }
});

// ── TANDA TANGAN YANG MENUNGGU VERIFIKASI (untuk halaman detail surat) ──────────
// Setelah otentikasi di webview, tanda tangan diverifikasi oleh penyelenggara sertifikat
// (otomatis di sandbox; di production dapat melalui verifikasi manual). Selama itu langkah
// workflow masih PENDING, jadi aplikasi perlu tahu agar menampilkan "Menunggu verifikasi".
const WAITING_VERIFICATION = ['PENDING', 'PROCESS'];

async function findWaitingSignRequest(documentId: string, where: Record<string, unknown> = {}) {
  const version = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { createdAt: true },
  });
  return prisma.tilakaSignRequest.findFirst({
    where: {
      documentId,
      ...where,
      ...(version ? { createdAt: { gte: version.createdAt } } : {}),
      OR: [{ status: { in: WAITING_VERIFICATION } }, { status: 'DONE', signedPdfUrl: null }],
    },
    orderBy: { updatedAt: 'desc' },
  });
}

router.get('/sign/pending/:documentId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const documentId = String(req.params.documentId);
    let signReq = await findWaitingSignRequest(documentId);
    if (!signReq) return res.json({ status: 'success', data: { pending: false } });

    // Penandatangan sendiri: cek langsung ke penyelenggara (paling lama sekali per 5 detik).
    if (signReq.userId === req.user!.id && Date.now() - signReq.updatedAt.getTime() > 5000) {
      try {
        await pullSignStatusFromTilaka(signReq);
      } catch (err) {
        console.warn('[Tilaka] /sign/pending: gagal memeriksa status:', err);
      }
      signReq = await findWaitingSignRequest(documentId);
      if (!signReq) return res.json({ status: 'success', data: { pending: false, justCompleted: true } });
    }

    const signer = await prisma.user.findUnique({ where: { id: signReq.userId }, select: { fullName: true } });
    res.json({
      status: 'success',
      data: {
        pending: true,
        requestId: signReq.userId === req.user!.id ? signReq.requestId : undefined,
        stepId: signReq.stepId,
        isMine: signReq.userId === req.user!.id,
        signerName: signer?.fullName || null,
        since: signReq.updatedAt,
      },
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message || 'Gagal memeriksa status verifikasi' });
  }
});

// ── TILAKA WEBHOOK CALLBACKS ─────────────────────────────────────────────────
// Prinsip keamanan: body callback TIDAK dipercaya. Callback hanya menjadi pemicu; data
// yang disimpan selalu diambil ulang dari API Tilaka (checkcertstatus / userregstatus /
// checksignstatus). Token HMAC x-validation-token (PRD-10-002 §1.4) diverifikasi terhadap
// raw body; callback dengan token tidak valid ditolak bila TILAKA_CALLBACK_ENFORCE_TOKEN=true.
// (Default: hanya dicatat ke log, sampai callback asli dari Tilaka terbukti lolos verifikasi.)

function checkCallbackToken(req: Request, name: string): boolean {
  const tokenHeader = req.header('x-validation-token');
  const tsHeader = req.header('x-request-timestamp');
  const raw = (req as any).rawBody ?? JSON.stringify(req.body ?? {});
  const valid = verifyCallbackValidationToken(tokenHeader, tsHeader, raw);
  const enforce = process.env.TILAKA_CALLBACK_ENFORCE_TOKEN === 'true';
  if (!valid) {
    console.warn(
      `[Tilaka Callback] ${name}: x-validation-token ${tokenHeader ? 'TIDAK VALID' : 'tidak ada'} ` +
        `(ip=${req.ip}, enforce=${enforce})`
    );
  }
  return valid || !enforce;
}

/** Cari user berdasar request_id (registrasi/re-enroll) atau tilaka_name, lalu sinkron dari API Tilaka. */
async function syncUserFromCallback(requestId?: unknown, tilakaName?: unknown) {
  const or: any[] = [];
  if (requestId) or.push({ tilakaRequestId: String(requestId) });
  if (tilakaName) or.push({ tilakaName: String(tilakaName) });
  if (or.length === 0) return 0;
  const users = await prisma.user.findMany({ where: { OR: or }, select: { id: true } });
  for (const u of users) {
    await syncUserTilakaStatus(u.id);
  }
  return users.length;
}

router.post('/callback/cert-status', async (req: Request, res: Response) => {
  try {
    if (!checkCallbackToken(req, 'cert-status')) {
      return res.status(401).json({ success: false });
    }
    const { user_identifier, request_id } = req.body || {};
    await syncUserFromCallback(request_id, user_identifier);
    res.status(200).json({ success: true });
  } catch (err) {
    console.error('[Tilaka] /callback/cert-status error:', err);
    res.status(200).json({ success: false });
  }
});

router.post('/callback/registration', async (req: Request, res: Response) => {
  try {
    if (!checkCallbackToken(req, 'registration')) {
      return res.status(401).json({ success: false });
    }
    const body = req.body || {};
    const registerId = body.RegisterID || body.registerId || body.registration_id;
    await syncUserFromCallback(registerId);
    res.status(200).json({ success: true });
  } catch (err) {
    console.error('[Tilaka] /callback/registration error:', err);
    res.status(200).json({ success: false });
  }
});

router.post('/callback/hash-sign', async (req: Request, res: Response) => {
  try {
    if (!checkCallbackToken(req, 'hash-sign')) {
      return res.status(401).json({ success: false });
    }
    const { request_id } = req.body || {};
    if (request_id) {
      const signReq = await prisma.tilakaSignRequest.findUnique({
        where: { requestId: String(request_id) },
      });
      // Abaikan request_id yang tidak kita buat; status & presigned URL diambil dari API Tilaka.
      if (signReq && !(signReq.status === 'DONE' && signReq.signedPdfUrl)) {
        await pullSignStatusFromTilaka(signReq);
      }
    }
    res.status(200).json({ success: true });
  } catch (err) {
    console.error('[Tilaka] /callback/hash-sign error:', err);
    res.status(200).json({ success: false });
  }
});

export default router;
