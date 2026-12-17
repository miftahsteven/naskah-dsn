import fs from 'fs';
import path from 'path';
import qrcode from 'qrcode';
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

/**
 * Measure the bounding box of the QR signature block in Puppeteer so Tilaka places
 * Amanah's QR code at the exact signature position on the PDF.
 */
async function measureQrPlacementInHtml(html: string): Promise<SignaturePlacement> {
  const fallback: SignaturePlacement = {
    coordinateX: 420,
    coordinateY: 640,
    width: 65,
    height: 65,
    pageNumber: 1,
  };

  let browser: any;
  try {
    browser = await launchPuppeteerBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1 });
    await page.emulateMediaType('print');
    await page.setContent(html, { waitUntil: ['load', 'domcontentloaded'], timeout: 30000 });

    const rect = await page.evaluate(() => {
      const marker = document.querySelector('[data-tilaka-marker="true"]') as HTMLElement | null;
      const imgs = document.querySelectorAll('img.qr-signature-img');
      const target = marker || (imgs.length > 0 ? (imgs[imgs.length - 1] as HTMLElement) : null);
      if (!target) return null;
      const box = target.getBoundingClientRect();
      const pageHeightPx = 1123; // A4 height at 96 DPI
      const pageNumber = Math.max(1, Math.floor(box.top / pageHeightPx) + 1);
      const yOnPage = box.top - (pageNumber - 1) * pageHeightPx;
      return {
        x: Math.round(box.left),
        y: Math.round(yOnPage),
        width: Math.max(50, Math.round(box.width || 65)),
        height: Math.max(50, Math.round(box.height || 65)),
        pageNumber,
      };
    });

    await browser.close();
    if (rect) {
      return {
        coordinateX: rect.x,
        coordinateY: rect.y,
        width: rect.width,
        height: rect.height,
        pageNumber: rect.pageNumber,
      };
    }
  } catch (err) {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    console.warn('[TilakaPDF] Gagal mengukur koordinat tanda tangan, pakai fallback:', err);
  }
  return fallback;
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

  if (existingTilakaDone?.signedPdfUrl) {
    const signedPath = resolveUploadFile(existingTilakaDone.signedPdfUrl);
    if (signedPath) {
      return {
        pdfBuffer: fs.readFileSync(signedPath),
        qrDataUrl,
        qrPayload,
        placement: {
          coordinateX: existingTilakaDone.coordinateX ? existingTilakaDone.coordinateX - 110 : 300,
          coordinateY: existingTilakaDone.coordinateY || 640,
          width: 65,
          height: 65,
          pageNumber: existingTilakaDone.pageNumber || 1,
        },
        originalFilename: `${safeBaseName}.pdf`,
      };
    }
  }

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
      placement: {
        coordinateX: 420,
        coordinateY: 640,
        width: 65,
        height: 65,
        pageNumber: 1,
      },
      originalFilename: `${safeBaseName}.pdf`,
    };
  }

  // Case B: HTML letter template -> render PDF without current signer's QR image,
  // measure exact coordinates, and let Tilaka embed Amanah's QR image cryptographically.
  const rawHtml = fs.readFileSync(filePath, 'utf8');
  const currentUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, fullName: true, jobTitle: true },
  });

  const simulatedSigs = [
    ...doc.signatures,
    {
      documentId,
      userId,
      signedAt: new Date(),
      user: currentUser,
    },
  ];

  // Inject to locate where this signer's QR block sits
  const htmlWithQr = await injectSignaturesToHtml(rawHtml, simulatedSigs, baseUrl);
  const placement = await measureQrPlacementInHtml(htmlWithQr);

  // Build PDF for Tilaka WITHOUT the current signer's QR image (keep only already-signed ones)
  const cleanHtmlForTilaka = await injectSignaturesToHtml(rawHtml, doc.signatures, baseUrl);
  const pdfBuffer = await convertHtmlToPdfBuffer(cleanHtmlForTilaka, doc.evidenceFiles || []);

  return {
    pdfBuffer,
    qrDataUrl,
    qrPayload,
    placement,
    originalFilename: `${safeBaseName}.pdf`,
  };
}
