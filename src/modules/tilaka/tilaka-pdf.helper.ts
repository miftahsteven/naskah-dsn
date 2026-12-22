import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import qrcode from 'qrcode';
import zlib from 'zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { prisma } from '../../lib/prisma.js';
import {
  convertHtmlToPdfBuffer,
  getLogoDsnBase64,
  injectSignaturesToHtml,
  launchPuppeteerBrowser,
} from '../documents/documents.router.js';
import { isSignerStep, type TilakaQrModel } from './tilaka-config.js';

export interface SignaturePlacement {
  coordinateX: number;
  coordinateY: number;
  width: number;
  height: number;
  pageNumber: number;
}

export interface PreparedTilakaPdf {
  pdfBuffer: Buffer;
  qrDataUrl: string;
  qrPayload: string;
  placement: SignaturePlacement;
  originalFilename: string;
  qrModel: TilakaQrModel;
}

/**
 * Generate the exact same Amanah verification QR Code (Data URL PNG) used across the system.
 */
export async function generateAmanahQrBase64(documentId: string): Promise<{
  qrDataUrl: string;
  qrPayload: string;
}> {
  const rawFrontendUrl = (
    process.env.FRONTEND_URL ||
    process.env.PUBLIC_PORTAL_URL ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  const officePath =
    process.env.FRONTEND_OFFICE_PATH !== undefined
      ? process.env.FRONTEND_OFFICE_PATH
      : rawFrontendUrl.endsWith('/office')
        ? ''
        : '/office';
  const qrPayload = `${rawFrontendUrl}${officePath}/verify/document/${documentId}`;

  const qrDataUrl = await qrcode.toDataURL(qrPayload, {
    margin: 0,
    width: 240,
    color: { dark: '#1F3F23', light: '#FFFFFF' },
    errorCorrectionLevel: 'H',
  });

  return { qrDataUrl: await composeQrWithDsnLogo(qrDataUrl), qrPayload };
}

/**
 * Tempel logo DSN di tengah QR (sama seperti QR di surat: logo 16px pada QR 60px)
 * lalu kembalikan sebagai satu PNG ber-header `data:image/png;base64,` untuk
 * signature_image Tilaka. Jika gagal, kembalikan QR polos.
 */
async function composeQrWithDsnLogo(qrDataUrl: string): Promise<string> {
  const logo = getLogoDsnBase64();
  if (!logo) return qrDataUrl;

  const size = 240;
  // Proporsi mengikuti tampilan surat: QR 60px, logo 16px + padding 2px + border 1px
  const scale = size / 60;
  const logoBox = Math.round((16 + 2 * 2 + 1 * 2) * scale);
  const html = `<!DOCTYPE html><html><head><style>
    html,body{margin:0;padding:0;background:#fff;}
    #wrap{position:relative;width:${size}px;height:${size}px;}
    #qr{width:${size}px;height:${size}px;display:block;}
    #logo{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
      width:${logoBox}px;height:${logoBox}px;box-sizing:border-box;background:#fff;
      border-radius:50%;padding:${Math.round(2 * scale)}px;border:${Math.round(scale)}px solid #1F3F23;object-fit:contain;}
  </style></head><body><div id="wrap"><img id="qr" src="${qrDataUrl}"/><img id="logo" src="${logo}"/></div></body></html>`;

  let browser: any;
  try {
    browser = await launchPuppeteerBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
    const el = await page.$('#wrap');
    const png: Buffer = Buffer.from(await el.screenshot({ type: 'png' }));
    await browser.close();
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch (err) {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    console.warn('[TilakaPDF] Gagal menggabungkan logo DSN ke QR, pakai QR polos:', err);
    return qrDataUrl;
  }
}

export function resolveUploadFile(fileUrl: string): string | null {
  if (!fileUrl) return null;
  const cleanPath = fileUrl.replace(/^\/+/, '');
  const relPathWithoutUploads = cleanPath.replace(/^uploads\/+/, '');
  const filename = path.basename(fileUrl);
  const uploadDir = process.env.UPLOAD_DIR || 'uploads';

  const candidates = [
    fs.existsSync(fileUrl) ? fileUrl : null,
    path.resolve(process.cwd(), cleanPath),
    path.resolve(process.cwd(), uploadDir, relPathWithoutUploads),
    path.resolve(process.cwd(), 'uploads', relPathWithoutUploads),
    path.resolve(process.cwd(), uploadDir, filename),
    path.resolve(process.cwd(), 'uploads', filename),
  ].filter(Boolean) as string[];

  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

// ── PENEMPATAN QR TILAKA ──────────────────────────────────────────────────────
// Tilaka membaca coordinate_x/coordinate_y/width/height dalam POINT PDF dengan titik nol
// kiri-atas (terbukti dari PDF hasil sandbox). Posisi diukur langsung dari PDF yang dikirim
// ke Tilaka: QR Amanah penandatangan saat ini diganti gambar putih berukuran unik (penanda),
// PDF dirender lewat jalur yang sama dengan surat resmi (skala/auto-fit ikut), lalu letak
// gambar penanda dicari di content stream PDF. Hasilnya sama dengan posisi & ukuran QR Amanah.

const MARKER_PX = 337; // ukuran piksel unik agar gambar penanda mudah dikenali di PDF

/** Ukuran QR internal (60 px CSS) pada PDF skala 0,95 ≈ 43 pt; dipakai bila posisi tak terukur. */
const FALLBACK_PLACEMENT: SignaturePlacement = {
  coordinateX: 420,
  coordinateY: 640,
  width: 43,
  height: 43,
  pageNumber: 1,
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** PNG putih polos px × px (tanpa dependensi tambahan); ukuran unik = penanda yang dicari di PDF. */
export function whiteMarkerPngDataUrl(px: number = MARKER_PX): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(px, 0);
  ihdr.writeUInt32BE(px, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + px * 3, 0xff);
  row[0] = 0; // filter: none
  const raw = Buffer.concat(Array.from({ length: px }, () => row));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

const QR_IMG_RE = /<img src="([^"]+)" alt="QR Signature" class="qr-signature-img"[^>]*\/?>(\s*<img[^>]*alt="Logo"[^>]*\/?>)?/g;

/**
 * Ganti QR (dan logo DSN di atasnya) milik penandatangan saat ini dengan gambar penanda putih.
 * QR penandatangan saat ini = QR yang ada di htmlWithSigner tetapi tidak ada di htmlWithoutSigner.
 */
function markCurrentSignerQr(htmlWithSigner: string, htmlWithoutSigner: string): { html: string; count: number } {
  const existing = new Set<string>();
  for (const m of htmlWithoutSigner.matchAll(QR_IMG_RE)) existing.add(m[1]!);
  const marker = whiteMarkerPngDataUrl();
  let count = 0;
  const html = htmlWithSigner.replace(QR_IMG_RE, (full, src: string) => {
    if (existing.has(src)) return full;
    count++;
    const imgOnly = full.replace(/(\s*<img[^>]*alt="Logo"[^>]*\/?>)$/, '');
    return imgOnly.replace(src, marker).replace('alt="QR Signature"', 'alt="Tilaka Signature Area"');
  });
  return { html, count };
}

type Mat = [number, number, number, number, number, number];
const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

/** Tokenizer content stream PDF sederhana: angka, nama, operator; string/array/dict dilewati. */
function* pdfTokens(src: string): Generator<{ t: 'num' | 'name' | 'op'; v: string }> {
  let i = 0;
  const n = src.length;
  const isWs = (c: string) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0';
  const isDelim = (c: string) => '()<>[]{}/%'.includes(c);
  while (i < n) {
    const c = src[i]!;
    if (isWs(c)) { i++; continue; }
    if (c === '%') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; continue; }
    if (c === '(') {
      let depth = 1; i++;
      while (i < n && depth > 0) {
        const d = src[i]!;
        if (d === '\\') { i += 2; continue; }
        if (d === '(') depth++;
        else if (d === ')') depth--;
        i++;
      }
      continue;
    }
    if (c === '<') {
      if (src[i + 1] === '<') { i += 2; continue; }
      while (i < n && src[i] !== '>') i++;
      i++;
      continue;
    }
    if (c === '>' || c === '[' || c === ']' || c === '{' || c === '}') { i++; continue; }
    if (c === '/') {
      let j = i + 1;
      while (j < n && !isWs(src[j]!) && !isDelim(src[j]!)) j++;
      yield { t: 'name', v: src.slice(i + 1, j) };
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !isWs(src[j]!) && !isDelim(src[j]!)) j++;
    if (j === i) { i++; continue; }
    const word = src.slice(i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) { yield { t: 'num', v: word }; continue; }
    if (word === 'BI') {
      // Lewati inline image sampai "EI"
      const k = src.indexOf('EI', i);
      i = k < 0 ? n : k + 2;
      continue;
    }
    yield { t: 'op', v: word };
  }
}

function streamText(stream: any): string {
  if (stream instanceof PDFRawStream) return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
  if (stream && typeof stream.getContents === 'function') return Buffer.from(stream.getContents()).toString('latin1');
  return '';
}

/** Cari semua kotak gambar penanda (MARKER_PX × MARKER_PX) di PDF, dalam koordinat PDF (kiri-bawah). */
export async function findMarkerBoxes(pdfBuffer: Buffer, markerPx: number = MARKER_PX) {
  const pdf = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  const ctx = pdf.context;
  const hits: Array<{ page: number; x0: number; y0: number; x1: number; y1: number; pageHeight: number }> = [];

  const walk = (content: string, resources: PDFDict | undefined, base: Mat, pageIdx: number, pageHeight: number, depth: number) => {
    if (depth > 6) return;
    const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    let ctm: Mat = base;
    const stack: Mat[] = [];
    const nums: number[] = [];
    for (const tok of pdfTokens(content)) {
      if (tok.t === 'num') { nums.push(parseFloat(tok.v)); continue; }
      if (tok.t === 'name') {
        if (!xobjects) { nums.length = 0; continue; }
        (nums as any).lastName = tok.v;
        continue;
      }
      const op = tok.v;
      if (op === 'q') stack.push(ctm);
      else if (op === 'Q') ctm = stack.pop() || base;
      else if (op === 'cm' && nums.length >= 6) {
        const m = nums.slice(-6) as Mat;
        ctm = mul(m, ctm);
      } else if (op === 'Do' && xobjects) {
        const name = (nums as any).lastName as string | undefined;
        const xo = name ? xobjects.lookup(PDFName.of(name)) : undefined;
        const dict = (xo as any)?.dict as PDFDict | undefined;
        if (dict) {
          const subtype = dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString();
          if (subtype === '/Image') {
            const w = dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber();
            const h = dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber();
            if (w === markerPx && h === markerPx) {
              const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => [
                u! * ctm[0] + v! * ctm[2] + ctm[4],
                u! * ctm[1] + v! * ctm[3] + ctm[5],
              ]);
              const xs = pts.map((p) => p[0]!);
              const ys = pts.map((p) => p[1]!);
              hits.push({ page: pageIdx, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), pageHeight });
            }
          } else if (subtype === '/Form') {
            const mArr = dict.lookupMaybe(PDFName.of('Matrix'), PDFArray);
            const fm: Mat = mArr
              ? (mArr.asArray().map((x) => (x as PDFNumber).asNumber()) as Mat)
              : [1, 0, 0, 1, 0, 0];
            const fres = dict.lookupMaybe(PDFName.of('Resources'), PDFDict) || resources;
            walk(streamText(xo), fres, mul(fm, ctm), pageIdx, pageHeight, depth + 1);
          }
        }
      }
      nums.length = 0;
    }
  };

  pdf.getPages().forEach((page, idx) => {
    const contents = page.node.Contents();
    const parts: any[] = [];
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) parts.push(ctx.lookup(contents.get(i)));
    } else if (contents) {
      parts.push(contents);
    }
    const text = parts.map(streamText).join('\n');
    walk(text, page.node.Resources(), [1, 0, 0, 1, 0, 0], idx, page.getHeight(), 0);
  });
  return hits;
}

/**
 * Render surat dengan penanda di posisi QR penandatangan saat ini dan ukur posisinya di PDF.
 * Mengembalikan PDF tersebut (untuk dikirim ke Tilaka) beserta penempatan dalam point kiri-atas.
 */
export async function renderPdfWithSignerPlacement(
  htmlWithSigner: string,
  htmlWithoutSigner: string,
  evidenceFiles: any[]
): Promise<{ pdfBuffer: Buffer; placement: SignaturePlacement | null }> {
  const { html, count } = markCurrentSignerQr(htmlWithSigner, htmlWithoutSigner);
  if (count === 0) {
    console.warn(
      '[TilakaPDF] Penandatangan tidak memiliki slot QR di surat ini (nama tidak cocok dengan slot penandatangan); pakai posisi cadangan.'
    );
    return { pdfBuffer: await convertHtmlToPdfBuffer(htmlWithoutSigner, evidenceFiles), placement: null };
  }
  const pdfBuffer = await convertHtmlToPdfBuffer(html, evidenceFiles);
  try {
    const hits = await findMarkerBoxes(pdfBuffer);
    const first = hits.sort((a, b) => a.page - b.page || b.y1 - a.y1)[0];
    if (first) {
      return {
        pdfBuffer,
        placement: {
          coordinateX: Math.round(first.x0),
          coordinateY: Math.round(first.pageHeight - first.y1),
          width: Math.round(first.x1 - first.x0),
          height: Math.round(first.y1 - first.y0),
          pageNumber: first.page + 1,
        },
      };
    }
    console.warn('[TilakaPDF] Gambar penanda tidak ditemukan di PDF; pakai posisi cadangan.');
  } catch (err) {
    console.warn('[TilakaPDF] Gagal membaca posisi penanda di PDF; pakai posisi cadangan:', err);
  }
  return { pdfBuffer, placement: null };
}

// ── MODEL QR & PENGUNCIAN PER SURAT ─────────────────────────────────────────
// PDF hasil Tilaka adalah tanda tangan sertifikasi (DocMDP P=2): setelah tanda tangan pertama
// hanya boleh ditambah tanda tangan lain; menambah gambar/anotasi membuat tanda tangan
// sebelumnya tidak sah. Karena itu:
// - Model DSNMUI: seluruh tampilan (QR DSN-MUI semua penandatangan) harus final sebelum tanda
//   tangan pertama. PDF dirender lewat jalur yang sama dengan surat sebelum Tilaka (posisi QR di
//   antara jabatan & nama tidak berubah), lalu setiap penandatangan menambah tanda tangan Tilaka
//   tak terlihat (1 × 1 pt) di atas PDF tersebut.
// - Model TILAKA: QR Tilaka adalah tampilan tanda tangan itu sendiri, ditempel Tilaka di slot QR
//   penandatangan (posisi & ukuran persis QR DSN-MUI, diukur dari PDF).
// Model dikunci per versi surat oleh tanda tangan Tilaka pertama, agar penggantian pengaturan di
// tengah alur tidak membuat tampilan surat campur aduk.

const REQUEST_PREFIX: Record<TilakaQrModel, string> = { DSNMUI: 'amn-d-', TILAKA: 'amn-t-' };

/** request_id Tilaka yang menyimpan model QR (tanpa perubahan skema DB). */
export function buildTilakaRequestId(model: TilakaQrModel): string {
  // Panjang tetap 36 karakter seperti request_id sebelumnya (prefix 6 + 30 hex acak).
  return `${REQUEST_PREFIX[model]}${crypto.randomUUID().replace(/-/g, '').slice(0, 30)}`;
}

/** Model QR dari request_id. request_id lama (`amn-<hex>`) dibuat dengan QR Tilaka. */
export function qrModelFromRequestId(requestId: string): TilakaQrModel {
  return requestId.startsWith(REQUEST_PREFIX.DSNMUI) ? 'DSNMUI' : 'TILAKA';
}

export class TilakaSigningError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** Ukuran tanda tangan Tilaka tak terlihat pada model DSNMUI (arahan Tilaka: width & height = 1). */
const INVISIBLE_SIZE = 1;

/**
 * PDF Tilaka terakhir yang sah untuk versi surat saat ini (dibuat setelah versi terakhir).
 * PDF dari versi sebelumnya (sebelum revisi) tidak dipakai lagi.
 */
export async function findCurrentTilakaSignedPdf(documentId: string) {
  const latestVersion = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { createdAt: true },
  });
  return prisma.tilakaSignRequest.findFirst({
    where: {
      documentId,
      status: 'DONE',
      signedPdfUrl: { not: null },
      ...(latestVersion ? { createdAt: { gte: latestVersion.createdAt } } : {}),
    },
    orderBy: { updatedAt: 'desc' },
    select: { requestId: true, signedPdfUrl: true },
  });
}

/** e-Meterai yang berhasil dibubuhkan pada versi surat terbaru (null bila tidak ada). */
export async function findSuccessfulStamp(documentId: string) {
  const latest = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { versionNum: true },
  });
  if (!latest) return null;
  return prisma.tilakaStampRequest.findFirst({
    where: { documentId, versionNum: latest.versionNum, status: 'SUCCESS', stampedPdfUrl: { not: null } },
    orderBy: { updatedAt: 'desc' },
  });
}

/**
 * Model QR yang berlaku untuk surat: terkunci oleh tanda tangan Tilaka pertama atau oleh
 * pembubuhan e-Meterai, selain itu pengaturan admin.
 */
export async function resolveDocumentQrModel(documentId: string, configured: TilakaQrModel): Promise<TilakaQrModel> {
  const prev = await findCurrentTilakaSignedPdf(documentId);
  if (prev) return qrModelFromRequestId(prev.requestId);
  const stamp = await findSuccessfulStamp(documentId);
  if (stamp) return stamp.qrModel === 'TILAKA' ? 'TILAKA' : 'DSNMUI';
  return configured;
}

/**
 * Boleh menyajikan PDF kriptografis (bertanda tangan Tilaka / bermeterai) sebagai "PDF resmi"?
 * Model DSNMUI memuat QR DSN-MUI SEMUA penandatangan sejak PDF pertama (isi PDF terkunci setelah
 * ditandatangani), sehingga selama alur belum selesai QR penandatangan berikutnya tampak seolah
 * sudah menandatangani. Untuk model itu PDF kriptografis baru disajikan setelah surat selesai;
 * sebelumnya surat dirender ulang (hanya QR yang sudah menandatangani + gambar meterai).
 */
export async function canServeCryptoPdf(documentId: string): Promise<boolean> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { status: true } });
  if (doc?.status === 'SIGNED') return true;
  return (await resolveDocumentQrModel(documentId, 'DSNMUI')) === 'TILAKA';
}

/**
 * Prepare PDF buffer + Amanah QR Code (Base64) + placement coordinates for Tilaka Lite /requestsign.
 */
export async function prepareDocumentForTilakaSigning(
  documentId: string,
  userId: string,
  baseUrl: string,
  configuredModel: TilakaQrModel
): Promise<PreparedTilakaPdf> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      versions: { orderBy: { versionNum: 'desc' }, take: 1 },
      signatures: { include: { user: { select: { id: true, fullName: true, jobTitle: true } } } },
      evidenceFiles: true,
      workflowInstances: {
        include: {
          steps: {
            orderBy: { stepNumber: 'asc' },
            include: { user: { select: { id: true, fullName: true, jobTitle: true } } },
          },
        },
      },
    },
  });

  if (!doc) {
    throw new Error('Dokumen tidak ditemukan');
  }

  const latestVersion = doc.versions[0];
  if (!latestVersion) {
    throw new Error('Dokumen belum memiliki file versi');
  }

  const { qrDataUrl, qrPayload } = await generateAmanahQrBase64(documentId);
  const safeBaseName = (doc.documentNumber || doc.title || documentId)
    .replace(/[^a-zA-Z0-9-_]/g, '_')
    .slice(0, 60);

  // Penandatangan berikutnya menandatangani di atas PDF Tilaka sebelumnya (versi surat yang sama)
  // agar tanda tangan elektronik sebelumnya tetap sah. Model QR ikut PDF tersebut.
  const previous = await findCurrentTilakaSignedPdf(documentId);
  // Surat bermeterai: penandatangan pertama menandatangani PDF bermeterai (urutan wajib Tilaka:
  // meterai dulu, baru tanda tangan). Model QR terkunci sejak meterai dibubuhkan.
  const stamp = previous ? null : await findSuccessfulStamp(documentId);
  const qrModel: TilakaQrModel = previous
    ? qrModelFromRequestId(previous.requestId)
    : stamp
      ? (stamp.qrModel === 'TILAKA' ? 'TILAKA' : 'DSNMUI')
      : configuredModel;
  let previousPdf: Buffer | null = null;
  if (stamp?.stampedPdfUrl) {
    const stampedPath = resolveUploadFile(stamp.stampedPdfUrl);
    if (!stampedPath) {
      throw new TilakaSigningError(
        'TILAKA_PREVIOUS_PDF_MISSING',
        'PDF bermeterai tidak ditemukan di server. Hubungi admin sebelum melanjutkan.'
      );
    }
    previousPdf = fs.readFileSync(stampedPath);
  }
  if (previous?.signedPdfUrl) {
    const signedPath = resolveUploadFile(previous.signedPdfUrl);
    if (!signedPath) {
      throw new TilakaSigningError(
        'TILAKA_PREVIOUS_PDF_MISSING',
        'PDF bertanda tangan Tilaka sebelumnya tidak ditemukan di server. Hubungi admin sebelum melanjutkan.'
      );
    }
    previousPdf = fs.readFileSync(signedPath);
  }

  const filePath = resolveUploadFile(latestVersion.fileUrl);
  if (!filePath) {
    throw new Error(`File dokumen tidak ditemukan di server: ${latestVersion.fileUrl}`);
  }
  const base = { qrDataUrl, qrPayload, qrModel, originalFilename: `${safeBaseName}.pdf` };

  // Case A: surat berupa PDF unggahan (tanpa slot QR)
  if (!filePath.toLowerCase().endsWith('.html')) {
    return {
      ...base,
      pdfBuffer: previousPdf || fs.readFileSync(filePath),
      placement:
        qrModel === 'DSNMUI'
          ? { coordinateX: 1, coordinateY: 1, width: INVISIBLE_SIZE, height: INVISIBLE_SIZE, pageNumber: 1 }
          : { ...FALLBACK_PLACEMENT },
    };
  }

  // Case B: surat HTML
  // Tanpa e-Meterai berhasil: kotak meterai dihapus agar QR rata tengah (sama dengan pratinjau surat).
  // Dengan e-Meterai: kotak dipertahankan agar tata letak sama dengan PDF bermeterai.
  let rawHtml = fs.readFileSync(filePath, 'utf8');
  if (rawHtml.includes('emeterai-slot') && !(await findSuccessfulStamp(documentId))) {
    rawHtml = rawHtml.replace(/<div class="emeterai-slot"[^>]*>[\s\S]*?<\/div>/g, '');
  }
  const currentUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, fullName: true, jobTitle: true },
  });

  // Tanda tangan yang sudah ada, dihimpun persis seperti unduhan surat (signatures + langkah APPROVED).
  const existingSigs: any[] = [...doc.signatures];
  const steps = doc.workflowInstances.flatMap((wf) => wf.steps);
  for (const st of steps) {
    if (st.status === 'APPROVED' && st.userId && isSignerStep(st) && !existingSigs.some((s) => s.userId === st.userId)) {
      existingSigs.push({
        id: st.id,
        documentId,
        userId: st.userId,
        signedAt: st.actionedAt || st.updatedAt || new Date(),
        user: st.user,
      });
    }
  }
  const alreadySigned = (uid: string) => existingSigs.some((s) => s.userId === uid);

  // Ukur slot QR penandatangan saat ini (penanda putih di PDF yang dirender dengan jalur resmi).
  const markerSigs = [
    ...existingSigs,
    {
      // QR internal dibuat per dokumen (sama untuk semua). documentId khusus membuat QR penandatangan
      // saat ini unik agar bisa diganti penanda; QR ini hanya untuk pengukuran, tidak tampil.
      documentId: `${documentId}#tilaka-signer`,
      userId,
      signedAt: new Date(),
      user: currentUser,
    },
  ];
  const htmlWithMarkerSigner = await injectSignaturesToHtml(rawHtml, markerSigs, baseUrl);
  const htmlWithoutSigner = await injectSignaturesToHtml(rawHtml, existingSigs, baseUrl);

  if (qrModel === 'TILAKA') {
    const rendered = await renderPdfWithSignerPlacement(htmlWithMarkerSigner, htmlWithoutSigner, doc.evidenceFiles || []);
    if (!rendered.placement) {
      // Jangan menempelkan tanda tangan di posisi tebakan.
      throw new TilakaSigningError(
        'TILAKA_NO_SIGNER_SLOT',
        `Nama Anda (${currentUser?.fullName || '-'}) tidak tercantum pada slot penandatangan surat ini, sehingga posisi QR tidak dapat ditentukan. Perbaiki nama penandatangan pada surat, lalu coba lagi.`
      );
    }
    return { ...base, pdfBuffer: previousPdf || rendered.pdfBuffer, placement: rendered.placement };
  }

  // Model DSNMUI. PDF pertama dirender sekali dengan QR DSN-MUI SEMUA penandatangan (yang sudah,
  // sedang, dan akan menandatangani) lewat jalur render surat yang sama seperti sebelum Tilaka.
  // QR berisi tautan verifikasi dokumen; status tiap penandatangan tampil di halaman verifikasi.
  const signerSigs = (u: { id: string; fullName: string | null; jobTitle: string | null } | null, uid: string) => ({
    documentId,
    userId: uid,
    signedAt: new Date(),
    user: u,
  });
  const finalSigs: any[] = [...existingSigs];
  if (!alreadySigned(userId)) finalSigs.push(signerSigs(currentUser, userId));
  for (const st of steps) {
    if (
      st.userId &&
      st.status !== 'APPROVED' &&
      st.status !== 'REJECTED' &&
      isSignerStep(st) &&
      !finalSigs.some((s) => s.userId === st.userId)
    ) {
      finalSigs.push(signerSigs(st.user, st.userId));
    }
  }

  const [measured, finalPdf] = await Promise.all([
    renderPdfWithSignerPlacement(htmlWithMarkerSigner, htmlWithoutSigner, doc.evidenceFiles || []),
    previousPdf
      ? Promise.resolve(previousPdf)
      : injectSignaturesToHtml(rawHtml, finalSigs, baseUrl).then((html) =>
          convertHtmlToPdfBuffer(html, doc.evidenceFiles || [])
        ),
  ]);

  // Tanda tangan tak terlihat 1 × 1 pt diletakkan di sudut kiri-atas QR DSN-MUI penandatangan
  // (pola finder QR yang gelap), sehingga tidak tampak di surat.
  const p = measured.placement;
  if (!p) {
    console.warn('[TilakaPDF] Model DSNMUI: penandatangan tanpa slot QR; tanda tangan tak terlihat di sudut halaman 1.');
  }
  return {
    ...base,
    pdfBuffer: finalPdf,
    placement: {
      coordinateX: p ? p.coordinateX + 1 : 1,
      coordinateY: p ? p.coordinateY + 1 : 1,
      width: INVISIBLE_SIZE,
      height: INVISIBLE_SIZE,
      pageNumber: p ? p.pageNumber : 1,
    },
  };
}
