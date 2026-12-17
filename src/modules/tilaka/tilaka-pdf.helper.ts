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

function resolveUploadFile(fileUrl: string): string | null {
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
/** PNG putih polos MARKER_PX × MARKER_PX (tanpa dependensi tambahan). */
function whiteMarkerPngDataUrl(): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(MARKER_PX, 0);
  ihdr.writeUInt32BE(MARKER_PX, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + MARKER_PX * 3, 0xff);
  row[0] = 0; // filter: none
  const raw = Buffer.concat(Array.from({ length: MARKER_PX }, () => row));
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
async function findMarkerBoxes(pdfBuffer: Buffer) {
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
            if (w === MARKER_PX && h === MARKER_PX) {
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

/**
 * Prepare PDF buffer + Amanah QR Code (Base64) + placement coordinates for Tilaka Lite /requestsign.
 */
export async function prepareDocumentForTilakaSigning(
  documentId: string,
  userId: string,
  baseUrl: string
): Promise<PreparedTilakaPdf> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      versions: { orderBy: { versionNum: 'desc' }, take: 1 },
      signatures: { include: { user: { select: { id: true, fullName: true, jobTitle: true } } } },
      evidenceFiles: true,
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

  // If a signed Tilaka PDF already exists (multi-signer sequential), sign on top of that PDF
  const existingTilakaDone = await prisma.tilakaSignRequest.findFirst({
    where: { documentId, status: 'DONE', signedPdfUrl: { not: null } },
    orderBy: { updatedAt: 'desc' },
  });

  const filePath = resolveUploadFile(latestVersion.fileUrl);
  if (!filePath) {
    throw new Error(`File dokumen tidak ditemukan di server: ${latestVersion.fileUrl}`);
  }

  // Case A: Latest version is already a PDF file
  if (!filePath.toLowerCase().endsWith('.html')) {
    return {
      pdfBuffer: fs.readFileSync(filePath),
      qrDataUrl,
      qrPayload,
      placement: { ...FALLBACK_PLACEMENT },
      originalFilename: `${safeBaseName}.pdf`,
    };
  }

  // Case B: surat HTML -> render PDF dengan penanda di slot QR penandatangan saat ini,
  // ukur posisinya di PDF, dan Tilaka menempelkan QR-nya tepat di slot tersebut.
  const rawHtml = fs.readFileSync(filePath, 'utf8');
  const currentUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, fullName: true, jobTitle: true },
  });

  const simulatedSigs = [
    ...doc.signatures,
    {
      // URL QR internal dibuat per dokumen (sama untuk semua penandatangan). documentId khusus
      // membuat QR penandatangan saat ini unik sehingga bisa diganti penanda; QR ini tidak tampil.
      documentId: `${documentId}#tilaka-signer`,
      userId,
      signedAt: new Date(),
      user: currentUser,
    },
  ];

  // QR Amanah penandatangan saat ini dirender sebagai penanda putih, lalu posisinya diukur dari PDF.
  const htmlWithSigner = await injectSignaturesToHtml(rawHtml, simulatedSigs, baseUrl);
  const htmlWithoutSigner = await injectSignaturesToHtml(rawHtml, doc.signatures, baseUrl);
  const rendered = await renderPdfWithSignerPlacement(htmlWithSigner, htmlWithoutSigner, doc.evidenceFiles || []);
  const placement = rendered.placement || { ...FALLBACK_PLACEMENT };

  // Penandatangan berikutnya (berurutan) menandatangani di atas PDF Tilaka sebelumnya agar
  // tanda tangan elektronik sebelumnya tetap sah; posisinya tetap dari pengukuran di atas
  // (tata letak sama karena slot QR selalu berukuran tetap).
  let pdfBuffer = rendered.pdfBuffer;
  if (existingTilakaDone?.signedPdfUrl) {
    const signedPath = resolveUploadFile(existingTilakaDone.signedPdfUrl);
    if (signedPath) pdfBuffer = fs.readFileSync(signedPath);
  }

  return {
    pdfBuffer,
    qrDataUrl,
    qrPayload,
    placement,
    originalFilename: `${safeBaseName}.pdf`,
  };
}
