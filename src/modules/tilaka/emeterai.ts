import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../lib/prisma.js';
import { PushService } from '../../lib/push.js';
import { triggerQueueUpdate } from '../../lib/firebase.js';
import { sendNotification } from '../notifications/notifications.router.js';
import { convertHtmlToPdfBuffer, injectSignaturesToHtml } from '../documents/documents.router.js';
import { getTilakaConfig, isSignerStep, readDocumentMetadata, type TilakaQrModel } from './tilaka-config.js';
import {
  findMarkerBoxes,
  renderPdfWithSignerPlacement,
  resolveUploadFile,
  whiteMarkerPngDataUrl,
  type SignaturePlacement,
} from './tilaka-pdf.helper.js';
import {
  checkEmeteraiStampingStatus,
  downloadSignedPdfBuffer,
  requestEmeteraiStamping,
  uploadPdfToTilakaLite,
} from './tilaka.service.js';

// ── E-METERAI ────────────────────────────────────────────────────────────────
// Alur (disetujui user 21-12-2026, opsi B):
//   1. Surat dibuat & direvisi seperti biasa; pemparaf & approver memeriksa.
//   2. Setelah semua pemparaf & approver setuju, penandatangan BELUM diaktifkan (gerbang).
//      Pembuat surat / admin menekan "Bubuhi e-Meterai".
//   3. Amanah merender PDF final (QR penandatangan sesuai model), Tilaka membubuhkan meterai.
//   4. Setelah status SUCCESS, PDF bermeterai menjadi dasar tanda tangan Tilaka dan isi surat
//      terkunci; penandatangan pertama diaktifkan & diberi notifikasi.
// Hanya untuk template tertentu, surat ber-Tilaka, dan saat addon Tilaka + e-Meterai aktif.

export const EMETERAI_TEMPLATES: Record<
  string,
  { label: string; defaultNamaDoc: string; defaultNamaDocLabel: string; amountKeys: string[] }
> = {
  'B-0771-INVOICE': {
    label: 'Invoice / Tagihan',
    defaultNamaDoc: '4a',
    defaultNamaDocLabel: 'Dokumen pernyataan jumlah uang lebih dari 5jt',
    amountKeys: ['nominalTotal', 'nominalBruto'],
  },
  'KWITANSI-KEUANGAN': {
    label: 'Kwitansi',
    defaultNamaDoc: '4a',
    defaultNamaDocLabel: 'Dokumen penerimaan uang (lebih dari 5 juta)',
    amountKeys: ['jumlahUang'],
  },
};

/** Keuangan (21-12-2026): meterai hanya untuk nominal DI ATAS Rp5.000.000. */
export function emeteraiMinAmount(): number {
  const v = Number(process.env.TILAKA_EMETERAI_MIN_AMOUNT);
  return Number.isFinite(v) && v > 0 ? v : 5_000_000;
}

/** "Rp 1.500.000,00" → 1500000. null bila tidak terbaca. */
export function parseRupiah(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  let t = String(raw).replace(/<[^>]*>/g, '').replace(/rp\.?/gi, '').replace(/\s/g, '');
  t = t.replace(/,\d{1,2}$/, '').replace(/[.,]/g, '');
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function documentAmount(templateCode: string, meta: Record<string, any> | null): number | null {
  const vars = meta?.templateVariables || {};
  for (const key of EMETERAI_TEMPLATES[templateCode]?.amountKeys || []) {
    const n = parseRupiah(vars[key]);
    if (n !== null) return n;
  }
  return null;
}

/** Ukuran unik gambar penanda kotak meterai (berbeda dari penanda QR 337 px). */
export const METERAI_MARKER_PX = 331;
/** Ukuran meterai bila surat tidak punya kotak penanda (surat lama), ≈ kotak 84 px CSS. */
const FALLBACK_SIZE_PT = 60;
// Gambar di dalam kotak meterai harus persis seukuran kotak. Tanpa !important, aturan CSS
// unduhan lama (td img { max-width: 75px; width: auto !important }) membuat gambar melebar
// keluar kotak, sehingga posisi meterai yang dikirim ke Tilaka menimpa QR di sebelahnya.
const SLOT_IMG_FILL =
  'display: block !important; width: 100% !important; height: 100% !important; min-width: 0 !important; min-height: 0 !important; max-width: none !important; max-height: none !important;';
/**
 * Gambar meterai dari Tilaka memuat margin putih bawaan: bagian bergambar hanya ±84% kotak
 * (diukur dari PDF hasil stamping). Agar meterai tampak sama besar dengan QR, kotak yang
 * dikirim ke Tilaka diperbesar sebesar margin itu; marginnya sendiri menjadi jarak ke QR.
 */
const METERAI_IMAGE_COVERAGE = Number(process.env.TILAKA_EMETERAI_IMAGE_COVERAGE) || 0.84;
/** Jarak tampak tambahan antara meterai dan QR (px), di luar margin putih bawaan meterai. */
const METERAI_QR_GAP_PX = 4;

/**
 * Kotak meterai dikunci pada ukuran template (sama dengan QR, 60px) dibagi cakupan gambar,
 * dengan !important: aturan CSS lama untuk QR (div[style*="width: 60px"][style*="height: 60px"]
 * { width: 52px !important }) ikut mengecilkan kotak, padahal gambar QR tetap 60px.
 * Margin kiri negatif menyeimbangkan margin putih bawaan, sehingga pasangan meterai + QR yang
 * terlihat tetap rata tengah terhadap jabatan dan nama.
 */
function lockSlotSize(attrs: string): string {
  return attrs.replace(/style="([^"]*)"/, (_m, st: string) => {
    const w = Number(/(?:^|;)\s*width:\s*(\d+(?:\.\d+)?)px/.exec(st)?.[1]) || 0;
    const h = Number(/(?:^|;)\s*height:\s*(\d+(?:\.\d+)?)px/.exec(st)?.[1]) || 0;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const W = w ? r2(w / METERAI_IMAGE_COVERAGE) : 0;
    const H = h ? r2(h / METERAI_IMAGE_COVERAGE) : 0;
    const inset = W ? r2((W - w) / 2) : 0;
    const lock = (prop: string, v: number) =>
      v ? ` ${prop}: ${v}px !important; min-${prop}: ${v}px !important; max-${prop}: ${v}px !important;` : '';
    const margin = ` margin: 0 ${METERAI_QR_GAP_PX}px 0 ${inset ? -inset : 0}px !important;`;
    return `style="${st.replace(/;?\s*$/, ';')} border: none; padding: 0;${margin}${lock('width', W)}${lock('height', H)}"`;
  });
}

const SLOT_RE = /<div class="emeterai-slot"([^>]*)>[\s\S]*?<\/div>/g;

export type EmeteraiPhase =
  | 'NOT_REQUIRED'
  | 'WAITING_APPROVAL'
  | 'READY'
  | 'PROCESSING'
  | 'FAILED'
  | 'SUCCESS'
  | 'SKIPPED'
  | 'SIGNING_STARTED';

export class EmeteraiError extends Error {
  constructor(public code: string, message: string, public httpStatus = 400) {
    super(message);
  }
}

function templateCodeOf(meta: Record<string, any> | null): string | null {
  const code = meta?.selectedTemplate;
  return typeof code === 'string' && EMETERAI_TEMPLATES[code] ? code : null;
}

async function latestVersion(documentId: string) {
  return prisma.documentVersion.findFirst({ where: { documentId }, orderBy: { versionNum: 'desc' } });
}

async function activeWorkflow(documentId: string) {
  return prisma.documentWorkflowInstance.findFirst({
    where: { documentId },
    orderBy: { createdAt: 'desc' },
    include: {
      steps: { orderBy: { stepNumber: 'asc' }, include: { user: { select: { id: true, fullName: true, jobTitle: true } } } },
    },
  });
}

type WorkflowWithSteps = NonNullable<Awaited<ReturnType<typeof activeWorkflow>>>;

function reviewersDone(wf: WorkflowWithSteps | null): boolean {
  if (!wf) return false;
  return wf.steps.filter((s) => !isSignerStep(s)).every((s) => s.status === 'APPROVED');
}

async function signingStarted(documentId: string, wf: WorkflowWithSteps | null): Promise<boolean> {
  if (wf?.steps.some((s) => isSignerStep(s) && s.status === 'APPROVED')) return true;
  const signReq = await prisma.tilakaSignRequest.count({ where: { documentId } });
  return signReq > 0;
}

/** Apakah surat wajib bermeterai menurut pengaturan & metadata (tanpa melihat status alur). */
export async function emeteraiRequirement(documentId: string) {
  const cfg = getTilakaConfig();
  const meta = await readDocumentMetadata(documentId);
  const templateCode = templateCodeOf(meta);
  const usesTilaka = meta?.useTilakaSign === true;
  const amount = templateCode ? documentAmount(templateCode, meta) : null;
  const minAmount = emeteraiMinAmount();
  // Nominal tak terbaca → tetap wajib (admin bisa melanjutkan tanpa meterai bila keliru).
  const aboveThreshold = amount === null || amount > minAmount;
  const required = Boolean(cfg.enabled && cfg.emeteraiEnabled && templateCode && usesTilaka && aboveThreshold);
  return { required, templateCode, usesTilaka, amount, minAmount, aboveThreshold, cfg, meta };
}

export async function getEmeteraiState(documentId: string) {
  const [req, version, wf] = await Promise.all([
    emeteraiRequirement(documentId),
    latestVersion(documentId),
    activeWorkflow(documentId),
  ]);
  const stamp = version
    ? await prisma.tilakaStampRequest.findFirst({
        where: { documentId, versionNum: version.versionNum },
        orderBy: { createdAt: 'desc' },
      })
    : null;
  const started = await signingStarted(documentId, wf);
  const approvalsDone = reviewersDone(wf);

  let phase: EmeteraiPhase;
  if (stamp?.status === 'SUCCESS') phase = 'SUCCESS';
  else if (stamp?.status === 'SKIPPED') phase = 'SKIPPED';
  else if (!req.required) phase = 'NOT_REQUIRED';
  else if (stamp?.status === 'PROCESSED') phase = 'PROCESSING';
  else if (started) phase = 'SIGNING_STARTED';
  else if (!wf || wf.status === 'REJECTED' || !approvalsDone) phase = 'WAITING_APPROVAL';
  else if (stamp?.status === 'FAILED') phase = 'FAILED';
  else phase = 'READY';

  const tpl = req.templateCode ? EMETERAI_TEMPLATES[req.templateCode]! : null;
  return {
    phase,
    required: req.required,
    addonEnabled: req.cfg.enabled && req.cfg.emeteraiEnabled,
    templateCode: req.templateCode,
    templateLabel: tpl?.label ?? null,
    usesTilaka: req.usesTilaka,
    amount: req.amount,
    minAmount: req.minAmount,
    aboveThreshold: req.aboveThreshold,
    defaultNamaDoc: tpl?.defaultNamaDoc ?? null,
    defaultNamaDocLabel: tpl?.defaultNamaDocLabel ?? null,
    workflowStatus: wf?.status ?? null,
    stamp: stamp
      ? {
          requestId: stamp.requestId,
          status: stamp.status,
          namaDoc: stamp.namaDoc,
          namaDocLabel: stamp.namaDocLabel,
          tglDoc: stamp.tglDoc,
          pageNumber: stamp.pageNumber,
          hasStampedPdf: Boolean(stamp.stampedPdfUrl),
          errorMessage: stamp.errorMessage,
          createdBy: stamp.createdBy,
          createdAt: stamp.createdAt,
          updatedAt: stamp.updatedAt,
        }
      : null,
  };
}

/**
 * Gerbang penandatangan: true bila penandatangan belum boleh diaktifkan karena surat masih
 * menunggu e-Meterai. Surat yang penandatanganannya sudah berjalan tidak pernah ditahan.
 */
export async function isSignerGateClosed(documentId: string): Promise<boolean> {
  try {
    const { required } = await emeteraiRequirement(documentId);
    if (!required) return false;
    const version = await latestVersion(documentId);
    if (!version) return false;
    const done = await prisma.tilakaStampRequest.count({
      where: { documentId, versionNum: version.versionNum, status: { in: ['SUCCESS', 'SKIPPED'] } },
    });
    if (done > 0) return false;
    const wf = await activeWorkflow(documentId);
    return !(await signingStarted(documentId, wf));
  } catch (err) {
    console.warn('[e-Meterai] Gagal mengecek gerbang, penandatangan tidak ditahan:', err);
    return false;
  }
}

/** Isi surat terkunci (tidak boleh versi baru / revisi / ubah alur) selama meterai diproses atau sudah ada. */
export async function isContentLockedByEmeterai(documentId: string): Promise<boolean> {
  const version = await latestVersion(documentId);
  if (!version) return false;
  const n = await prisma.tilakaStampRequest.count({
    where: { documentId, versionNum: version.versionNum, status: { in: ['PROCESSED', 'SUCCESS'] } },
  });
  return n > 0;
}

function notifyUser(userId: string, documentId: string, title: string, body: string, type: string) {
  triggerQueueUpdate(userId).catch(() => {});
  Promise.all([
    PushService.sendNotification({ userId, title, body, data: { documentId, type } }).catch(() => {}),
    sendNotification({ userId, type, title, message: body, link: `/documents/${documentId}` }).catch(() => {}),
  ]).catch(() => {});
}

/** Beri tahu pembuat surat bahwa surat menunggu pembubuhan e-Meterai (dipanggil saat gerbang menahan). */
export async function notifyReadyForEmeterai(documentId: string) {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { creatorId: true, title: true } });
  if (!doc) return;
  notifyUser(
    doc.creatorId,
    documentId,
    'Surat Siap Dibubuhi e-Meterai',
    `Pemeriksaan "${doc.title}" selesai. Bubuhi e-Meterai agar surat dapat ditandatangani.`,
    'EMETERAI_READY'
  );
}

/**
 * Aktifkan penandatangan pertama yang masih WAITING bila alur tidak punya langkah aktif dan
 * semua pemparaf/approver sudah setuju. Aman dipanggil berulang.
 */
export async function activateFirstWaitingSigner(
  documentId: string,
  reason: 'EMETERAI' | 'RELEASE' | 'NEXT_SIGNER'
): Promise<boolean> {
  const wf = await activeWorkflow(documentId);
  if (!wf || wf.status !== 'ACTIVE') return false;
  if (wf.steps.some((s) => s.status === 'PENDING' || s.status === 'REVISION')) return false;
  if (!reviewersDone(wf)) return false;
  const next = wf.steps.find((s) => isSignerStep(s) && s.status === 'WAITING');
  if (!next) return false;
  const updated = await prisma.documentWorkflowStep.updateMany({
    where: { id: next.id, status: 'WAITING' },
    data: { status: 'PENDING' },
  });
  if (updated.count === 0) return false;
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { title: true } });
  if (next.userId) {
    notifyUser(
      next.userId,
      documentId,
      'Giliran Anda Menandatangani Dokumen',
      reason === 'EMETERAI'
        ? `Dokumen "${doc?.title || ''}" telah dibubuhi e-Meterai dan siap untuk Anda tandatangani.`
        : reason === 'NEXT_SIGNER'
          ? `Dokumen "${doc?.title || ''}" telah ditandatangani pejabat sebelumnya, sekarang giliran Anda.`
          : `Dokumen "${doc?.title || ''}" siap untuk Anda tandatangani.`,
      'WORKFLOW_PENDING'
    );
  }
  return true;
}

/**
 * Lepaskan surat yang tertahan gerbang padahal meterai tidak lagi wajib (mis. addon dimatikan).
 * Dipanggil saat pengaturan berubah.
 */
export async function releaseStuckWorkflows(): Promise<number> {
  const waiting = await prisma.documentWorkflowInstance.findMany({
    where: {
      status: 'ACTIVE',
      steps: { none: { status: { in: ['PENDING', 'REVISION'] } }, some: { status: 'WAITING' } },
    },
    select: { documentId: true },
    take: 500,
  });
  let released = 0;
  for (const { documentId } of waiting) {
    if (await isSignerGateClosed(documentId)) continue;
    if (await activateFirstWaitingSigner(documentId, 'RELEASE')) released++;
  }
  if (released) console.log(`[e-Meterai] ${released} surat dilepas dari gerbang meterai.`);
  return released;
}

// ── PDF DASAR UNTUK METERAI ───────────────────────────────────────────────────

function jakartaDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function markSlot(html: string): { html: string; count: number } {
  const marker = whiteMarkerPngDataUrl(METERAI_MARKER_PX);
  let count = 0;
  const out = html.replace(SLOT_RE, (_full, attrs: string) => {
    count++;
    // box-sizing: border-box + ukuran tetap → ukuran luar sama dengan kotak bergaris di tampilan biasa.
    const a = lockSlotSize(attrs);
    return `<div class="emeterai-slot"${a}><img src="${marker}" alt="e-Meterai Area" style="${SLOT_IMG_FILL}" /></div>`;
  });
  return { html: out, count };
}

async function buildBasePdf(documentId: string, baseUrl: string, qrModel: TilakaQrModel) {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      versions: { orderBy: { versionNum: 'desc' }, take: 1 },
      signatures: { include: { user: { select: { id: true, fullName: true, jobTitle: true } } } },
      evidenceFiles: true,
    },
  });
  if (!doc) throw new EmeteraiError('NOT_FOUND', 'Dokumen tidak ditemukan', 404);
  const version = doc.versions[0];
  const filePath = version ? resolveUploadFile(version.fileUrl) : null;
  if (!version || !filePath || !/\.html?$/i.test(filePath)) {
    throw new EmeteraiError('EMETERAI_NOT_HTML', 'e-Meterai hanya tersedia untuk surat yang dibuat dari template Amanah.');
  }
  const rawHtml = fs.readFileSync(filePath, 'utf8');
  const wf = await activeWorkflow(documentId);
  const steps = wf?.steps ?? [];

  // Tanda tangan yang sudah ada, dihimpun seperti unduhan surat (signatures + langkah APPROVED).
  const existingSigs: any[] = [...doc.signatures];
  for (const st of steps) {
    if (st.status === 'APPROVED' && st.userId && isSignerStep(st) && !existingSigs.some((s) => s.userId === st.userId)) {
      existingSigs.push({ id: st.id, documentId, userId: st.userId, signedAt: st.actionedAt || st.updatedAt, user: st.user });
    }
  }
  const signerSteps = steps.filter(
    (st) => st.userId && isSignerStep(st) && st.status !== 'APPROVED' && st.status !== 'REJECTED'
  );
  const asSig = (st: (typeof steps)[number], docId = documentId) => ({
    documentId: docId,
    userId: st.userId!,
    signedAt: new Date(),
    user: st.user,
  });

  // Sama dengan PDF pertama tanda tangan Tilaka: model DSNMUI memuat QR DSN-MUI semua
  // penandatangan; model TILAKA membiarkan slot QR kosong (QR Tilaka ditempel saat tanda tangan).
  const finalSigs =
    qrModel === 'DSNMUI'
      ? [...existingSigs, ...signerSteps.filter((st) => !existingSigs.some((s) => s.userId === st.userId)).map((st) => asSig(st))]
      : existingSigs;
  const finalHtml = await injectSignaturesToHtml(rawHtml, finalSigs, baseUrl);

  const marked = markSlot(finalHtml);
  if (marked.count > 0) {
    const pdfBuffer = await convertHtmlToPdfBuffer(marked.html, doc.evidenceFiles || []);
    const hits = await findMarkerBoxes(pdfBuffer, METERAI_MARKER_PX);
    const box = hits.sort((a, b) => a.page - b.page || b.y1 - a.y1)[0];
    if (!box) throw new EmeteraiError('EMETERAI_NO_SLOT', 'Posisi kotak e-Meterai tidak terbaca pada PDF surat.');
    return {
      pdfBuffer,
      placement: {
        coordinateX: box.x0,
        coordinateY: box.pageHeight - box.y1,
        width: box.x1 - box.x0,
        height: box.y1 - box.y0,
        pageNumber: box.page + 1,
      } as SignaturePlacement,
      doc,
    };
  }

  // Surat lama tanpa kotak penanda: letakkan meterai di kiri QR penandatangan pertama.
  const first = signerSteps[0];
  if (!first) throw new EmeteraiError('EMETERAI_NO_SLOT', 'Surat tidak memiliki penandatangan untuk menentukan posisi e-Meterai.');
  const markerFirst = { ...asSig(first, `${documentId}#emeterai-anchor`) };
  const withFirst = [...existingSigs.filter((s) => s.userId !== first.userId), markerFirst];
  const withoutFirst =
    qrModel === 'DSNMUI' ? finalSigs.filter((s) => s.userId !== first.userId) : existingSigs.filter((s) => s.userId !== first.userId);
  const measureWith =
    qrModel === 'DSNMUI' ? [...withoutFirst, markerFirst] : withFirst;
  const [measured, pdfBuffer] = await Promise.all([
    renderPdfWithSignerPlacement(
      await injectSignaturesToHtml(rawHtml, measureWith, baseUrl),
      await injectSignaturesToHtml(rawHtml, withoutFirst, baseUrl),
      doc.evidenceFiles || []
    ),
    convertHtmlToPdfBuffer(finalHtml, doc.evidenceFiles || []),
  ]);
  const qr = measured.placement;
  if (!qr) {
    throw new EmeteraiError(
      'EMETERAI_NO_SLOT',
      'Surat ini tidak memiliki kotak e-Meterai dan posisi QR penandatangan tidak terbaca. Buat ulang surat dari template terbaru.'
    );
  }
  const left = qr.coordinateX - FALLBACK_SIZE_PT - 6;
  return {
    pdfBuffer,
    placement: {
      coordinateX: left >= 10 ? left : qr.coordinateX + qr.width + 6,
      coordinateY: qr.coordinateY + qr.height / 2 - FALLBACK_SIZE_PT / 2,
      width: FALLBACK_SIZE_PT,
      height: FALLBACK_SIZE_PT,
      pageNumber: qr.pageNumber,
    } as SignaturePlacement,
    doc,
  };
}

/**
 * Koordinat vis* untuk Tilaka, satuan point. Walau Tilaka menjawab "kiri-atas", hasil stamping
 * nyata menunjukkan titik nol KIRI-BAWAH: LL = sudut kiri-bawah kotak, UR = kanan-atas, Y dari tepi bawah.
 * TILAKA_EMETERAI_Y_ORIGIN=top mengembalikan perilaku lama bila penyelenggara mengubahnya.
 */
function visCoordinates(p: SignaturePlacement, pageHeight: number) {
  const r = (n: number) => Math.round(n * 100) / 100;
  const top = p.coordinateY;
  const bottom = p.coordinateY + p.height;
  // Terbukti pada stamping 21-12-2026: e-Meterai memakai titik nol KIRI-BAWAH (standar PDF),
  // berbeda dengan e-sign (kiri-atas). Y dikirim 507–561 dari atas, meterai tampil 507–561 dari bawah.
  const fromBottom = (process.env.TILAKA_EMETERAI_Y_ORIGIN || 'bottom').toLowerCase() !== 'top';
  return {
    visLLX: r(p.coordinateX),
    visLLY: r(fromBottom ? pageHeight - bottom : bottom),
    visURX: r(p.coordinateX + p.width),
    visURY: r(fromBottom ? pageHeight - top : top),
  };
}

function saveUpload(prefix: string, documentId: string, buf: Buffer): string {
  const uploadDir = process.env.UPLOAD_DIR || 'uploads';
  const absDir = path.resolve(process.cwd(), uploadDir);
  if (!fs.existsSync(absDir)) fs.mkdirSync(absDir, { recursive: true });
  const name = `${prefix}-${documentId}-${Date.now()}.pdf`;
  fs.writeFileSync(path.join(absDir, name), buf);
  return `/uploads/${name}`;
}

const SAME_ID_RE = /same request_id/i;
/** Tilaka Lite kadang menjawab ini sebelum request tercatat di sisinya; status dicek ulang, bukan langsung gagal. */
const NOT_FOUND_RE = /request id tidak ditemukan|request.?id not found/i;
const NOT_FOUND_GRACE_MS = Number(process.env.TILAKA_EMETERAI_NOTFOUND_GRACE_MS) || 90_000;
const inFlight = new Set<string>();

/** Pesan Tilaka → bahasa pengguna (detail asli tetap disimpan di errorMessage). */
export function describeStampError(message: string | null | undefined): string {
  const m = message || '';
  if (/insufficient e-meterai quota/i.test(m)) return 'Kuota e-Meterai habis. Hubungi admin untuk menambah kuota, lalu coba lagi.';
  if (SAME_ID_RE.test(m)) return 'Pembubuhan belum selesai di sisi penyelenggara. Silakan coba lagi (kuota tidak terpotong dua kali).';
  if (/contain certificate|certificate/i.test(m)) return 'PDF sudah memuat tanda tangan elektronik sehingga tidak dapat dibubuhi meterai.';
  if (/nama_doc/i.test(m)) return 'Jenis dokumen e-Meterai tidak valid.';
  if (NOT_FOUND_RE.test(m)) return 'Permintaan pembubuhan tidak tercatat di penyelenggara e-Meterai. Silakan coba lagi; bila berulang, hubungi admin (layanan e-Meterai channel perlu dicek ke Tilaka).';
  if (/not registered/i.test(m)) return 'Channel belum terdaftar untuk layanan e-Meterai. Hubungi admin.';
  return m || 'Pembubuhan e-Meterai gagal.';
}

export async function startStamping(params: {
  documentId: string;
  userId: string;
  baseUrl: string;
  namaDoc?: string;
  namaDocLabel?: string;
}) {
  const { documentId, userId, baseUrl } = params;
  if (inFlight.has(documentId)) throw new EmeteraiError('EMETERAI_BUSY', 'Pembubuhan e-Meterai untuk surat ini sedang diproses.', 409);
  inFlight.add(documentId);
  try {
    const state = await getEmeteraiState(documentId);
    if (state.phase !== 'READY' && state.phase !== 'FAILED') {
      const msg: Record<string, string> = {
        NOT_REQUIRED: state.templateCode && !state.aboveThreshold
          ? `Nominal surat ini tidak melebihi Rp${state.minAmount.toLocaleString('id-ID')}, sehingga tidak memerlukan e-Meterai.`
          : 'Surat ini tidak memerlukan e-Meterai (bukan Invoice/Kwitansi ber-Tilaka, atau addon nonaktif).',
        WAITING_APPROVAL: 'e-Meterai baru bisa dibubuhkan setelah semua pemparaf dan approver menyetujui surat.',
        PROCESSING: 'Pembubuhan e-Meterai sedang diproses.',
        SUCCESS: 'Surat ini sudah dibubuhi e-Meterai.',
        SKIPPED: 'Surat ini ditandai tanpa e-Meterai.',
        SIGNING_STARTED: 'Penandatanganan sudah dimulai; e-Meterai tidak dapat dibubuhkan pada PDF yang sudah ditandatangani.',
      };
      throw new EmeteraiError(`EMETERAI_${state.phase}`, msg[state.phase] || 'Status surat tidak valid.', 409);
    }

    const version = (await latestVersion(documentId))!;
    const previous = await prisma.tilakaStampRequest.findFirst({
      where: { documentId, versionNum: version.versionNum },
      orderBy: { createdAt: 'desc' },
    });

    // Tilaka: "Request stamping again by using the same request_id" → ulangi dengan body yang sama.
    if (previous?.status === 'FAILED' && SAME_ID_RE.test(previous.errorMessage || '') && previous.tilakaFilename) {
      await prisma.tilakaStampRequest.update({
        where: { id: previous.id },
        data: { status: 'PROCESSED', errorMessage: null },
      });
      const res = await requestEmeteraiStamping({
        request_id: previous.requestId,
        file_name: previous.tilakaFilename,
        nama_doc: previous.namaDoc,
        tgl_doc: previous.tglDoc,
        location: previous.location,
        visLLX: previous.visLLX!,
        visLLY: previous.visLLY!,
        visURX: previous.visURX!,
        visURY: previous.visURY!,
        signature_page: previous.pageNumber!,
        reason: previous.reason,
      });
      return recordStampResponse(previous.requestId, res);
    }

    const namaDoc = (params.namaDoc || state.defaultNamaDoc || '').trim();
    const namaDocLabel = (params.namaDocLabel || (params.namaDoc ? '' : state.defaultNamaDocLabel) || '').trim();
    if (!namaDoc) throw new EmeteraiError('EMETERAI_NAMA_DOC', 'Jenis dokumen e-Meterai wajib dipilih.');

    const qrModel: TilakaQrModel = getTilakaConfig().qrModel;
    const built = await buildBasePdf(documentId, baseUrl, qrModel);
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.load(built.pdfBuffer, { updateMetadata: false });
    const pageHeight = pdf.getPage(built.placement.pageNumber - 1).getHeight();
    const vis = visCoordinates(built.placement, pageHeight);

    const basePdfUrl = saveUpload('emeterai-base', documentId, built.pdfBuffer);
    const docNumber = built.doc.documentNumber || built.doc.title || documentId;
    const safeName = docNumber.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 60);
    const upload = await uploadPdfToTilakaLite(built.pdfBuffer, `${safeName}.pdf`);
    if (!upload?.success || !upload.filename) {
      throw new EmeteraiError('EMETERAI_UPLOAD_FAILED', `Gagal mengunggah PDF ke penyelenggara: ${upload?.message || 'tanpa pesan'}`, 502);
    }

    const requestId = `amn-m-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const body = {
      request_id: requestId,
      file_name: upload.filename,
      nama_doc: namaDoc,
      tgl_doc: jakartaDate(built.doc.documentDate || built.doc.createdAt),
      location: (process.env.TILAKA_EMETERAI_LOCATION || 'Jakarta').slice(0, 100),
      ...vis,
      signature_page: built.placement.pageNumber,
      reason: `Bea meterai ${docNumber}`.slice(0, 255),
    };
    await prisma.tilakaStampRequest.create({
      data: {
        requestId,
        documentId,
        versionNum: version.versionNum,
        status: 'PROCESSED',
        namaDoc,
        namaDocLabel: namaDocLabel || null,
        tglDoc: body.tgl_doc,
        location: body.location,
        reason: body.reason,
        pageNumber: body.signature_page,
        visLLX: body.visLLX,
        visLLY: body.visLLY,
        visURX: body.visURX,
        visURY: body.visURY,
        qrModel,
        tilakaFilename: upload.filename,
        basePdfUrl,
        createdBy: userId,
      },
    });
    console.log(`[e-Meterai] Stamping ${requestId} dokumen ${documentId} hal ${body.signature_page}`, vis);
    const res = await requestEmeteraiStamping(body);
    console.log(`[e-Meterai] Respons stamping ${requestId}:`, JSON.stringify(res));
    return recordStampResponse(requestId, res);
  } finally {
    inFlight.delete(documentId);
  }
}

async function recordStampResponse(requestId: string, res: any) {
  if (res?.success && res?.data?.status !== 'FAILED') {
    return prisma.tilakaStampRequest.findUnique({ where: { requestId } });
  }
  const message = String(res?.message || 'Pembubuhan e-Meterai ditolak penyelenggara');
  console.warn(`[e-Meterai] Stamping ${requestId} ditolak: ${message}`, JSON.stringify(res));
  if (NOT_FOUND_RE.test(message)) {
    // Tetap PROCESSED: poller memastikan lewat endpoint status sebelum dinyatakan gagal.
    return prisma.tilakaStampRequest.findUnique({ where: { requestId } });
  }
  return prisma.tilakaStampRequest.update({ where: { requestId }, data: { status: 'FAILED', errorMessage: message } });
}

const lastPoll = new Map<string, number>();

/** Cek status ke Tilaka (dibatasi tiap 4 detik per request). Menyelesaikan surat saat SUCCESS. */
export async function refreshStamp(requestId: string, force = false) {
  const now = Date.now();
  if (!force && now - (lastPoll.get(requestId) || 0) < 4000) return null;
  lastPoll.set(requestId, now);
  if (lastPoll.size > 500) lastPoll.delete(lastPoll.keys().next().value!);

  const stamp = await prisma.tilakaStampRequest.findUnique({ where: { requestId } });
  if (!stamp || stamp.status !== 'PROCESSED') return stamp;

  const res = await checkEmeteraiStampingStatus(requestId);
  const status = res?.data?.status;
  if (status === 'PROCESSED' || /process is running/i.test(res?.message || '')) return stamp;
  if (NOT_FOUND_RE.test(res?.message || '') && now - stamp.createdAt.getTime() < NOT_FOUND_GRACE_MS) {
    console.warn(`[e-Meterai] Status ${requestId} belum ditemukan Tilaka; dicek ulang.`);
    return stamp;
  }

  if (res?.success && status === 'SUCCESS' && res.data?.presigned_url) {
    const pdf = await downloadSignedPdfBuffer(res.data.presigned_url);
    const stampedPdfUrl = saveUpload('emeterai', stamp.documentId, pdf);
    const updated = await prisma.tilakaStampRequest.updateMany({
      where: { requestId, status: 'PROCESSED' },
      data: { status: 'SUCCESS', stampedPdfUrl, errorMessage: null },
    });
    if (updated.count > 0) await onStampSucceeded(stamp.documentId);
    return prisma.tilakaStampRequest.findUnique({ where: { requestId } });
  }

  const message = String(res?.message || `Status ${status || 'tidak dikenal'}`);
  console.warn(`[e-Meterai] Status ${requestId} gagal — respons Tilaka:`, JSON.stringify(res));
  const failed = await prisma.tilakaStampRequest.update({
    where: { requestId },
    data: { status: 'FAILED', errorMessage: message },
  });
  const doc = await prisma.document.findUnique({ where: { id: stamp.documentId }, select: { title: true } });
  notifyUser(
    stamp.createdBy,
    stamp.documentId,
    'e-Meterai Gagal Dibubuhkan',
    `"${doc?.title || ''}": ${describeStampError(message)}`,
    'EMETERAI_FAILED'
  );
  return failed;
}

async function onStampSucceeded(documentId: string) {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { title: true, creatorId: true } });
  console.log(`[e-Meterai] Berhasil dibubuhkan pada dokumen ${documentId}; penandatangan diaktifkan.`);
  await activateFirstWaitingSigner(documentId, 'EMETERAI');
  if (doc) {
    notifyUser(
      doc.creatorId,
      documentId,
      'e-Meterai Berhasil Dibubuhkan',
      `"${doc.title}" telah bermeterai dan diteruskan ke penandatangan.`,
      'EMETERAI_SUCCESS'
    );
  }
}

/** Tandai surat tanpa meterai (admin), lalu lanjutkan ke penandatangan. */
export async function skipEmeterai(documentId: string, userId: string, reason: string) {
  const state = await getEmeteraiState(documentId);
  if (!['READY', 'FAILED'].includes(state.phase)) {
    throw new EmeteraiError(`EMETERAI_${state.phase}`, 'Surat ini tidak sedang menunggu e-Meterai.', 409);
  }
  const version = (await latestVersion(documentId))!;
  await prisma.tilakaStampRequest.create({
    data: {
      requestId: `amn-m-skip-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      documentId,
      versionNum: version.versionNum,
      status: 'SKIPPED',
      namaDoc: '-',
      tglDoc: jakartaDate(new Date()),
      location: '-',
      reason: (reason || 'Tanpa e-Meterai').slice(0, 255),
      createdBy: userId,
    },
  });
  await activateFirstWaitingSigner(documentId, 'RELEASE');
}

/** PDF bermeterai versi terbaru (path lokal), untuk unduhan saat belum ada tanda tangan Tilaka. */
export async function currentStampedPdfPath(documentId: string): Promise<string | null> {
  const { findSuccessfulStamp } = await import('./tilaka-pdf.helper.js');
  const stamp = await findSuccessfulStamp(documentId);
  return stamp?.stampedPdfUrl ? resolveUploadFile(stamp.stampedPdfUrl) : null;
}

// ── PRATINJAU HTML ────────────────────────────────────────────────────────────
const stampImageCache = new Map<string, string | null>();

async function stampImage(stamp: { stampedPdfUrl: string | null; pageNumber: number | null; visLLX: number | null; visURY: number | null }) {
  if (!stamp.stampedPdfUrl) return null;
  if (stampImageCache.has(stamp.stampedPdfUrl)) return stampImageCache.get(stamp.stampedPdfUrl)!;
  let url: string | null = null;
  try {
    const file = resolveUploadFile(stamp.stampedPdfUrl);
    if (file) {
      const { readSignatureWidgets, imageToPngDataUrl } = await import('./tilaka-preview.js');
      const widgets = await readSignatureWidgets(fs.readFileSync(file));
      const page = (stamp.pageNumber ?? 1) - 1;
      const near = widgets
        .filter((w) => w.page === page && w.image)
        .sort(
          (a, b) =>
            Math.abs(a.x - (stamp.visLLX ?? 0)) + Math.abs(a.y - (stamp.visURY ?? 0)) -
            (Math.abs(b.x - (stamp.visLLX ?? 0)) + Math.abs(b.y - (stamp.visURY ?? 0)))
        )[0];
      url = near?.image ? imageToPngDataUrl(near.image) : null;
    }
  } catch (err) {
    console.warn('[e-Meterai] Gagal membaca gambar meterai dari PDF:', err);
  }
  if (stampImageCache.size > 200) stampImageCache.delete(stampImageCache.keys().next().value!);
  stampImageCache.set(stamp.stampedPdfUrl, url);
  return url;
}

/**
 * Tampilan kotak meterai di pratinjau HTML: gambar meterai bila sudah dibubuhkan, kotak penanda
 * bila surat menunggu meterai, disembunyikan bila surat tidak memakai e-Meterai (kecuali label
 * meterai fisik bawaan Invoice).
 */
/** Hapus kotak e-Meterai (surat tanpa pembubuhan). */
export function removeEmeteraiSlots(html: string): string {
  return html.replace(SLOT_RE, '');
}

export async function applyEmeteraiPreview(documentId: string, html: string): Promise<string> {
  if (!html.includes('emeterai-slot')) return html;
  try {
    const { findSuccessfulStamp } = await import('./tilaka-pdf.helper.js');
    const stamp = await findSuccessfulStamp(documentId);
    if (stamp) {
      const img = await stampImage(stamp);
      return html.replace(SLOT_RE, (_full, attrs: string) => {
        const a = lockSlotSize(attrs);
        const inner = img
          ? `<img src="${img}" alt="e-Meterai" style="${SLOT_IMG_FILL} object-fit: contain !important;" />`
          : `<div style="width: 100%; height: 100%; box-sizing: border-box; border: 1.5px solid #059669; color: #047857; font-family: Arial, sans-serif; font-size: 7pt; font-weight: bold; display: flex; align-items: center; justify-content: center; text-align: center;">e-METERAI<br/>TERBUBUH</div>`;
        return `<div class="emeterai-slot"${a}>${inner}</div>`;
      });
    }
    // Tanpa pembubuhan (tidak wajib, atau dilewati admin): kotak dihapus, hanya QR yang rata tengah.
    const { required } = await emeteraiRequirement(documentId);
    const version = required ? await latestVersion(documentId) : null;
    const skipped = version
      ? (await prisma.tilakaStampRequest.count({ where: { documentId, versionNum: version.versionNum, status: 'SKIPPED' } })) > 0
      : false;
    if (required && !skipped) return html;
    return removeEmeteraiSlots(html);
  } catch (err) {
    console.warn('[e-Meterai] Lewati pratinjau meterai:', err);
    return html;
  }
}

// ── POLLER ────────────────────────────────────────────────────────────────────
let poller: NodeJS.Timeout | null = null;

/** Cek berkala pembubuhan yang masih diproses (tidak ada callback dari Tilaka). */
export function startEmeteraiPoller(intervalMs = 20_000) {
  if (poller) return;
  poller = setInterval(async () => {
    try {
      const pending = await prisma.tilakaStampRequest.findMany({
        where: { status: 'PROCESSED', updatedAt: { gte: new Date(Date.now() - 3 * 24 * 3600 * 1000) } },
        select: { requestId: true },
        take: 20,
      });
      for (const p of pending) {
        await refreshStamp(p.requestId).catch((err) => console.warn(`[e-Meterai] Cek status ${p.requestId} gagal:`, err?.message || err));
      }
    } catch (err: any) {
      console.warn('[e-Meterai] Poller gagal:', err?.message || err);
    }
  }, intervalMs);
  poller.unref?.();
}
