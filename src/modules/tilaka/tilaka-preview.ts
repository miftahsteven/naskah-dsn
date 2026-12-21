import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef } from 'pdf-lib';
import { prisma } from '../../lib/prisma.js';

/**
 * Pratinjau HTML surat bermodel QR TILAKA.
 *
 * Pratinjau (/render, /download?preview=html) membangun ulang surat dari HTML dan menyuntikkan
 * QR DSN-MUI. Untuk penandatangan yang menandatangani lewat Tilaka dengan model QR TILAKA, QR yang
 * sah adalah QR Tilaka di PDF bertanda tangan. Modul ini mengambil gambar QR Tilaka itu langsung
 * dari tampilan (appearance) tanda tangan di PDF, lalu menggantikan QR DSN-MUI penandatangan
 * tersebut di HTML pratinjau, sehingga pratinjau web/mobile sama dengan PDF resmi.
 */

const TILAKA_MODEL_PREFIX = 'amn-t-';
const RECT_TOLERANCE_PT = 3;
const cache = new Map<string, Map<string, string>>(); // signedPdfUrl -> (requestId -> PNG data URL)

function resolveUpload(fileUrl: string): string | null {
  const clean = fileUrl.replace(/^\/+/, '');
  const rel = clean.replace(/^uploads\/+/, '');
  const uploadDir = process.env.UPLOAD_DIR || 'uploads';
  const cands = [
    path.resolve(process.cwd(), clean),
    path.resolve(process.cwd(), uploadDir, rel),
    path.resolve(process.cwd(), 'uploads', rel),
    path.resolve(process.cwd(), uploadDir, path.basename(fileUrl)),
  ];
  return cands.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
}

// ── PNG ─────────────────────────────────────────────────────────────────────
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let c = 0xffffffff;
  for (const b of td) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** Buang filter PNG (predictor 10–15) per baris. bpp = byte per piksel. */
function unpredictPng(data: Buffer, width: number, bpp: number): Buffer {
  const stride = width * bpp;
  const rows = Math.floor(data.length / (stride + 1));
  const out = Buffer.alloc(rows * stride);
  for (let y = 0; y < rows; y++) {
    const ft = data[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[src + x]!;
      const a = x >= bpp ? out[dst + x - bpp]! : 0;
      const b = y > 0 ? out[dst - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp]! : 0;
      let v = raw;
      if (ft === 1) v = raw + a;
      else if (ft === 2) v = raw + b;
      else if (ft === 3) v = raw + ((a + b) >> 1);
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[dst + x] = v & 0xff;
    }
  }
  return out;
}

/** Piksel mentah gambar PDF (Flate, opsional predictor PNG). Null bila format tidak didukung. */
function imagePixels(stream: PDFRawStream, comps: number): { w: number; h: number; px: Buffer } | null {
  const d = stream.dict;
  const w = d.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber();
  const h = d.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber();
  const bpc = d.lookupMaybe(PDFName.of('BitsPerComponent'), PDFNumber)?.asNumber();
  const filter = d.lookup(PDFName.of('Filter'));
  if (!w || !h || bpc !== 8 || !(filter instanceof PDFName) || filter.asString() !== '/FlateDecode') return null;
  let data: Buffer = Buffer.from(zlib.inflateSync(Buffer.from(stream.getContents())));
  const parms = d.lookupMaybe(PDFName.of('DecodeParms'), PDFDict);
  const predictor = parms?.lookupMaybe(PDFName.of('Predictor'), PDFNumber)?.asNumber() ?? 1;
  if (predictor >= 10) data = unpredictPng(data, w, comps);
  else if (predictor !== 1) return null;
  if (data.length < w * h * comps) return null;
  return { w, h, px: data };
}

/** Image XObject PDF (RGB/Gray + SMask) → PNG RGBA data URL. */
export function imageToPngDataUrl(stream: PDFRawStream): string | null {
  const cs = stream.dict.lookup(PDFName.of('ColorSpace'));
  const comps = cs instanceof PDFName && cs.asString() === '/DeviceGray' ? 1 : 3;
  const color = imagePixels(stream, comps);
  if (!color) return null;
  const smaskObj = stream.dict.lookup(PDFName.of('SMask'));
  const smask = smaskObj instanceof PDFRawStream ? smaskObj : null;
  const alpha = smask ? imagePixels(smask, 1) : null;
  const { w, h, px } = color;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 4);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const o = row + 1 + x * 4;
      raw[o] = px[i * comps]!;
      raw[o + 1] = px[i * comps + (comps === 3 ? 1 : 0)]!;
      raw[o + 2] = px[i * comps + (comps === 3 ? 2 : 0)]!;
      raw[o + 3] = alpha && alpha.w === w && alpha.h === h ? alpha.px[i]! : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** Gambar terbesar di appearance stream widget (rekursif ke Form XObject). */
function findAppearanceImage(form: any, depth = 0): PDFRawStream | null {
  if (!form || depth > 4) return null;
  const xobjects = form.dict?.lookupMaybe(PDFName.of('Resources'), PDFDict)?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (!xobjects) return null;
  let best: PDFRawStream | null = null;
  let bestArea = 0;
  for (const key of xobjects.keys()) {
    const xo = xobjects.lookup(key);
    if (!(xo instanceof PDFRawStream)) continue;
    const subtype = xo.dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString();
    if (subtype === '/Image') {
      const area =
        (xo.dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() || 0) *
        (xo.dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() || 0);
      if (area > bestArea) {
        best = xo;
        bestArea = area;
      }
    } else if (subtype === '/Form') {
      const inner = findAppearanceImage(xo, depth + 1);
      if (inner) return inner;
    }
  }
  return best;
}

/** Widget tanda tangan di PDF: halaman, kotak (point kiri-atas), dan gambar tampilannya. */
export async function readSignatureWidgets(pdfBuffer: Buffer) {
  const pdf = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  const pages = pdf.getPages();
  const pageIndex = new Map<string, number>();
  pages.forEach((p, i) => pageIndex.set(p.ref.toString(), i));
  const out: Array<{ page: number; x: number; y: number; w: number; h: number; image: PDFRawStream | null }> = [];
  pages.forEach((page, idx) => {
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) return;
    const pageHeight = page.getHeight();
    for (let i = 0; i < annots.size(); i++) {
      const a = annots.lookup(i);
      if (!(a instanceof PDFDict)) continue;
      if (a.lookupMaybe(PDFName.of('FT'), PDFName)?.asString() !== '/Sig') continue;
      const rect = a.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray().map((n) => (n as PDFNumber).asNumber());
      if (!rect || rect.length !== 4) continue;
      const [x0, y0, x1, y1] = [Math.min(rect[0]!, rect[2]!), Math.min(rect[1]!, rect[3]!), Math.max(rect[0]!, rect[2]!), Math.max(rect[1]!, rect[3]!)];
      const ap = a.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookup(PDFName.of('N'));
      const pRef = a.get(PDFName.of('P'));
      out.push({
        page: pRef instanceof PDFRef ? (pageIndex.get(pRef.toString()) ?? idx) : idx,
        x: x0,
        y: pageHeight - y1,
        w: x1 - x0,
        h: y1 - y0,
        image: findAppearanceImage(ap),
      });
    }
  });
  return out;
}

/**
 * QR Tilaka per penandatangan (userId → PNG data URL) untuk surat bermodel QR TILAKA pada versi
 * surat saat ini. Kosong bila surat tidak memakai model TILAKA / belum ada PDF Tilaka.
 */
export async function getTilakaQrImagesByUser(documentId: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const version = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { versionNum: 'desc' },
    select: { createdAt: true },
  });
  const done = await prisma.tilakaSignRequest.findMany({
    where: {
      documentId,
      status: 'DONE',
      signedPdfUrl: { not: null },
      ...(version ? { createdAt: { gte: version.createdAt } } : {}),
    },
    orderBy: { updatedAt: 'asc' },
    select: { requestId: true, userId: true, signedPdfUrl: true, coordinateX: true, coordinateY: true, width: true, height: true, pageNumber: true },
  });
  const tilakaModel = done.filter((r) => r.requestId.startsWith(TILAKA_MODEL_PREFIX));
  if (tilakaModel.length === 0) return result;

  // PDF terakhir memuat semua tanda tangan sebelumnya (penandatanganan berurutan).
  const latestUrl = done[done.length - 1]!.signedPdfUrl!;
  let images = cache.get(latestUrl);
  if (!images) {
    images = new Map();
    const file = resolveUpload(latestUrl);
    if (!file) return result;
    try {
      const widgets = await readSignatureWidgets(fs.readFileSync(file));
      for (const r of tilakaModel) {
        const wgt = widgets.find(
          (w) =>
            w.page === (r.pageNumber ?? 1) - 1 &&
            Math.abs(w.x - (r.coordinateX ?? -999)) <= RECT_TOLERANCE_PT &&
            Math.abs(w.y - (r.coordinateY ?? -999)) <= RECT_TOLERANCE_PT &&
            Math.abs(w.w - (r.width ?? -999)) <= RECT_TOLERANCE_PT
        );
        const url = wgt?.image ? imageToPngDataUrl(wgt.image) : null;
        if (url) images.set(r.requestId, url);
        else console.warn(`[TilakaPreview] QR Tilaka untuk ${r.requestId} tidak ditemukan di PDF bertanda tangan.`);
      }
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
      cache.set(latestUrl, images);
    } catch (err) {
      console.warn('[TilakaPreview] Gagal membaca QR Tilaka dari PDF:', err);
      return result;
    }
  }
  for (const r of tilakaModel) {
    const url = images.get(r.requestId);
    if (url) result.set(r.userId, url);
  }
  return result;
}

const QR_BLOCK_RE = /<img src="([^"]+)" alt="QR Signature" class="qr-signature-img"([^>]*)\/?>(\s*<img[^>]*alt="Logo"[^>]*\/?>)?/g;

/**
 * Bangun HTML pratinjau dengan QR Tilaka untuk penandatangan Tilaka bermodel TILAKA.
 * `inject` = injectSignaturesToHtml, `qrFor` = signatureQrDataUrl (dari documents.router).
 */
export async function injectSignaturesWithTilakaQr(
  documentId: string,
  rawHtml: string,
  signatures: any[],
  baseUrl: string,
  inject: (raw: string, sigs: any[], base: string) => Promise<string>,
  qrFor: (signatureDocumentId: string) => Promise<string>
): Promise<string> {
  let tilakaQr: Map<string, string>;
  try {
    tilakaQr = await getTilakaQrImagesByUser(documentId);
  } catch (err) {
    console.warn('[TilakaPreview] Lewati QR Tilaka:', err);
    tilakaQr = new Map();
  }
  if (tilakaQr.size === 0) return inject(rawHtml, signatures, baseUrl);

  // QR DSN penandatangan Tilaka dibuat unik (penanda) agar bisa diganti tepat pada slotnya.
  const sentinel = (userId: string) => `${documentId}#tilaka-qr-${userId}`;
  const sigs = signatures.map((s) => (s?.userId && tilakaQr.has(s.userId) ? { ...s, documentId: sentinel(s.userId) } : s));
  let html = await inject(rawHtml, sigs, baseUrl);

  const bySrc = new Map<string, string>();
  for (const [userId, png] of tilakaQr) bySrc.set(await qrFor(sentinel(userId)), png);
  html = html.replace(QR_BLOCK_RE, (full, src: string, attrs: string) => {
    const png = bySrc.get(src);
    if (!png) return full;
    // Tanpa logo DSN: QR Tilaka sudah membawa logonya sendiri.
    return `<img src="${png}" alt="QR Signature" class="qr-signature-img tilaka-qr"${attrs.replace(/\s*\/\s*$/, "")} />`;
  });
  return html;
}
