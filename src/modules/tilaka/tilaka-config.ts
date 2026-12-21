import fs from 'fs';
import path from 'path';
import type { Response, NextFunction } from 'express';
import type { AuthRequest } from '../../middleware/auth.js';

/**
 * Pengaturan global addon Tilaka E-Sign (diatur admin dari web: Pengaturan).
 * Disimpan sebagai file JSON seperti mobile-2fa-config, sehingga tidak perlu perubahan skema DB.
 *
 * enabled = false  → penandatangan memakai QR Code internal DSN-MUI (alur /workflow/action),
 *                    fitur registrasi/tanda tangan Tilaka ditutup.
 * enabled = true   → penandatangan wajib memakai sertifikat elektronik Tilaka.
 *
 * Default NONAKTIF: Tilaka adalah addon, sistem tetap berjalan dengan QR internal
 * sampai admin menyalakannya (mis. saat kuota Tilaka tersedia).
 */
/**
 * Model QR Code pada surat yang ditandatangani lewat Tilaka:
 * - DSNMUI (default): tampilan surat persis seperti sebelum Tilaka. QR DSN-MUI dirender oleh
 *   Amanah di antara jabatan dan nama pejabat; tanda tangan Tilaka dibuat tak terlihat (width &
 *   height = 1, sesuai arahan Tilaka) tetapi tetap tertanam secara kriptografis di PDF.
 * - TILAKA: Tilaka menempelkan QR miliknya tepat di slot QR DSN-MUI (posisi & ukuran sama).
 */
export type TilakaQrModel = 'DSNMUI' | 'TILAKA';
export const TILAKA_QR_MODELS: readonly TilakaQrModel[] = ['DSNMUI', 'TILAKA'];

export interface TilakaConfig {
  enabled: boolean;
  qrModel: TilakaQrModel;
  /** Addon e-Meterai (Tilaka). Hanya berlaku bila tanda tangan Tilaka juga aktif. Default nonaktif. */
  emeteraiEnabled: boolean;
  updatedAt: string;
  updatedBy?: string;
}

function normalizeQrModel(v: unknown): TilakaQrModel {
  return v === 'TILAKA' ? 'TILAKA' : 'DSNMUI';
}

const TILAKA_CONFIG_PATH = path.resolve(process.cwd(), 'data', 'tilaka-config.json');

export function getTilakaConfig(): TilakaConfig {
  try {
    if (fs.existsSync(TILAKA_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(TILAKA_CONFIG_PATH, 'utf-8'));
      return {
        enabled: parsed.enabled === true,
        qrModel: normalizeQrModel(parsed.qrModel),
        emeteraiEnabled: parsed.emeteraiEnabled === true,
        updatedAt: parsed.updatedAt || new Date(0).toISOString(),
        ...(parsed.updatedBy ? { updatedBy: String(parsed.updatedBy) } : {}),
      };
    }
  } catch (err) {
    console.warn('[Tilaka Config] Gagal membaca tilaka-config.json, pakai default (nonaktif):', err);
  }
  return { enabled: false, qrModel: 'DSNMUI', emeteraiEnabled: false, updatedAt: new Date(0).toISOString() };
}

/** Simpan sebagian pengaturan (field yang tidak dikirim tetap). Ditulis atomik (tmp + rename). */
export function saveTilakaConfig(
  patch: { enabled?: boolean; qrModel?: TilakaQrModel; emeteraiEnabled?: boolean },
  updatedBy?: string
): TilakaConfig {
  const current = getTilakaConfig();
  const next: TilakaConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    qrModel: patch.qrModel ? normalizeQrModel(patch.qrModel) : current.qrModel,
    emeteraiEnabled: typeof patch.emeteraiEnabled === 'boolean' ? patch.emeteraiEnabled : current.emeteraiEnabled,
    updatedAt: new Date().toISOString(),
    ...(updatedBy ? { updatedBy } : {}),
  };
  const dir = path.dirname(TILAKA_CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${TILAKA_CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, TILAKA_CONFIG_PATH);
  return next;
}

export function getTilakaQrModel(): TilakaQrModel {
  return getTilakaConfig().qrModel;
}

export function isTilakaEnabled(): boolean {
  return getTilakaConfig().enabled;
}

/** Tutup endpoint Tilaka saat addon dinonaktifkan. Klien mobile beralih ke QR internal. */
export function requireTilakaEnabled(_req: AuthRequest, res: Response, next: NextFunction) {
  if (!isTilakaEnabled()) {
    return res.status(409).json({
      status: 'error',
      code: 'TILAKA_DISABLED',
      message:
        'Tanda tangan elektronik Tilaka sedang dinonaktifkan oleh admin. Dokumen ditandatangani dengan QR Code internal DSN-MUI.',
    });
  }
  next();
}

// ── SAKLAR TILAKA PER SURAT ──────────────────────────────────────────────────
// Disimpan sebagai `useTilakaSign: true` di metadata surat (<script id="template-metadata">)
// yang diatur saat membuat/mengubah surat keluar. Surat tanpa metadata (mis. unggahan PDF)
// dianggap tidak memakai Tilaka.

const METADATA_RE = /<script id="template-metadata" type="application\/json">\s*([\s\S]*?)\s*<\/script>/;

function resolveLocalUpload(fileUrl: string): string | null {
  if (!fileUrl) return null;
  const clean = fileUrl.replace(/^\/+/, '');
  const rel = clean.replace(/^uploads\/+/, '');
  const uploadDir = process.env.UPLOAD_DIR || 'uploads';
  const candidates = [
    path.resolve(process.cwd(), clean),
    path.resolve(process.cwd(), uploadDir, rel),
    path.resolve(process.cwd(), 'uploads', rel),
    path.resolve(process.cwd(), uploadDir, path.basename(fileUrl)),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
}

/** Metadata surat HTML versi terbaru (<script id="template-metadata">), null bila tidak ada. */
export async function readDocumentMetadata(documentId: string): Promise<Record<string, any> | null> {
  const { prisma } = await import('../../lib/prisma.js');
  const version = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { fileUrl: true },
  });
  const filePath = version?.fileUrl ? resolveLocalUpload(version.fileUrl) : null;
  if (!filePath || !/\.html?$/i.test(filePath)) return null;
  try {
    const m = fs.readFileSync(filePath, 'utf8').match(METADATA_RE);
    return m ? JSON.parse(m[1] || '{}') : null;
  } catch {
    return null;
  }
}

/** Apakah surat ini diatur memakai tanda tangan Tilaka (terlepas dari status addon global). */
export async function documentUsesTilaka(documentId: string): Promise<boolean> {
  const { prisma } = await import('../../lib/prisma.js');
  const version = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { fileUrl: true },
  });
  const filePath = version?.fileUrl ? resolveLocalUpload(version.fileUrl) : null;
  if (!filePath || !/\.html?$/i.test(filePath)) return false;
  try {
    const head = fs.readFileSync(filePath, 'utf8');
    const m = head.match(METADATA_RE);
    return m ? JSON.parse(m[1] || '{}')?.useTilakaSign === true : false;
  } catch {
    return false;
  }
}

/** Langkah penandatangan (bukan pemparaf/approver). Sama dengan aturan di aplikasi mobile. */
export function isSignerStep(step: { roleId?: string | null }): boolean {
  return !step.roleId || step.roleId === 'PENANDATANGAN';
}

/**
 * Mode tanda tangan untuk sebuah langkah: Tilaka hanya bila addon global aktif, surat
 * mengaktifkan Tilaka, dan langkahnya adalah penandatangan. Selain itu QR DSN-MUI.
 */
export async function resolveSigningMode(documentId: string, step: { roleId?: string | null } | null) {
  const globalEnabled = isTilakaEnabled();
  const documentEnabled = await documentUsesTilaka(documentId);
  const signer = step ? isSignerStep(step) : false;
  return { globalEnabled, documentEnabled, isSigner: signer, useTilaka: globalEnabled && documentEnabled && signer };
}
