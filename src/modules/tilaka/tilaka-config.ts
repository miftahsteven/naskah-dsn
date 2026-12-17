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
export interface TilakaConfig {
  enabled: boolean;
  updatedAt: string;
  updatedBy?: string;
}

const TILAKA_CONFIG_PATH = path.resolve(process.cwd(), 'data', 'tilaka-config.json');

export function getTilakaConfig(): TilakaConfig {
  try {
    if (fs.existsSync(TILAKA_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(TILAKA_CONFIG_PATH, 'utf-8'));
      return {
        enabled: parsed.enabled === true,
        updatedAt: parsed.updatedAt || new Date(0).toISOString(),
        ...(parsed.updatedBy ? { updatedBy: String(parsed.updatedBy) } : {}),
      };
    }
  } catch (err) {
    console.warn('[Tilaka Config] Gagal membaca tilaka-config.json, pakai default (nonaktif):', err);
  }
  return { enabled: false, updatedAt: new Date(0).toISOString() };
}

export function saveTilakaConfig(enabled: boolean, updatedBy?: string): TilakaConfig {
  const next: TilakaConfig = {
    enabled,
    updatedAt: new Date().toISOString(),
    ...(updatedBy ? { updatedBy } : {}),
  };
  const dir = path.dirname(TILAKA_CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(TILAKA_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf-8');
  return next;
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
