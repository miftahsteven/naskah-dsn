/**
 * Surat uji Tilaka: 4 surat keluar untuk menguji posisi, ukuran, dan pemilihan QR tanda tangan
 * (slot KIRI/KANAN × toggle "Tanda tangan Tilaka" ON/OFF) dengan satu akun penguji, TANPA
 * melibatkan pejabat DSN-MUI.
 *   UJI-TILAKA-KIRI / UJI-TILAKA-KANAN          toggle Tilaka ON  → webview Tilaka, QR sesuai Pengaturan
 *   UJI-TILAKA-OFF-KIRI / UJI-TILAKA-OFF-KANAN  toggle Tilaka OFF → alur lama (PIN saja), QR DSN-MUI
 *
 * Jalankan DI SERVER produksi (file HTML surat harus berada di folder uploads server):
 *   npx tsx scripts/seed-tilaka-test-letters.ts                 # pratinjau saja (tidak menulis apa pun)
 *   npx tsx scripts/seed-tilaka-test-letters.ts --apply         # buat surat uji yang belum ada
 *   npx tsx scripts/seed-tilaka-test-letters.ts --remove        # pratinjau penghapusan
 *   npx tsx scripts/seed-tilaka-test-letters.ts --remove --apply  # hapus surat uji + datanya
 *
 * Opsi:
 *   --signer "Miftahuddin"                Nama lengkap akun penguji (harus tepat satu akun). Default: Miftahuddin
 *   --preview-dir <folder>                (pratinjau) simpan HTML surat uji ke folder ini untuk diperiksa
 *   --source "U-1231/DSN-MUI/XII/2026"    Surat sumber bertemplate standar dengan variabel nama
 *                                         penandatangan (namaKetua/namaSekretaris). Default: U-1231
 *
 * Jaminan keamanan:
 * - Skrip ini TIDAK membuat notifikasi, push, email, maupun undangan rapat. Satu-satunya langkah
 *   workflow adalah penandatangan = akun penguji, dan pembuat surat = akun penguji, sehingga
 *   notifikasi otomatis setelah tanda tangan juga hanya ke akun penguji.
 * - Surat sumber hanya dibaca; tidak ada data surat lain yang diubah.
 * - Penomoran surat resmi tidak terganggu: nomor surat berawalan "UJI-TILAKA-" dan tanggal dibuat
 *   dicatat di tahun sebelumnya (penomoran resmi menghitung surat yang dibuat tahun berjalan).
 * - --remove hanya menyentuh surat bernomor "UJI-TILAKA-…".
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/prisma.js';

const PREFIX = 'UJI-TILAKA-';
const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const opt = (f: string, d: string) => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? String(args[i + 1]) : d;
};
const APPLY = has('--apply');
const REMOVE = has('--remove');
const SIGNER_NAME = opt('--signer', 'Miftahuddin');
const SOURCE_NUMBER = opt('--source', 'U-1231/DSN-MUI/XII/2026');
const PREVIEW_DIR = opt('--preview-dir', '');
const METADATA_RE = /(<script id="template-metadata" type="application\/json">\s*)([\s\S]*?)(\s*<\/script>)/;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const log = (...a: any[]) => console.log('[uji-tilaka]', ...a);

function resolveUpload(fileUrl: string): string | null {
  const clean = fileUrl.replace(/^\/+/, '');
  const rel = clean.replace(/^uploads\/+/, '');
  const uploadDir = process.env.UPLOAD_DIR || 'uploads';
  const cands = [
    path.resolve(process.cwd(), clean),
    path.resolve(process.cwd(), uploadDir, rel),
    path.resolve(process.cwd(), 'uploads', rel),
  ];
  return cands.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
}

async function remove() {
  const docs = await prisma.document.findMany({
    where: { documentNumber: { startsWith: PREFIX } },
    select: { id: true, documentNumber: true, title: true, versions: { select: { fileUrl: true } } },
  });
  if (docs.length === 0) return log('Tidak ada surat uji (UJI-TILAKA-…) untuk dihapus.');
  for (const d of docs) log(`${APPLY ? 'Menghapus' : 'Akan menghapus'}: ${d.documentNumber} — ${d.title}`);
  if (!APPLY) return log('Pratinjau saja. Tambahkan --apply untuk benar-benar menghapus.');

  for (const d of docs) {
    const tilaka = await prisma.tilakaSignRequest.findMany({ where: { documentId: d.id }, select: { signedPdfUrl: true } });
    const instances = await prisma.documentWorkflowInstance.findMany({ where: { documentId: d.id }, select: { id: true } });
    await prisma.$transaction([
      prisma.tilakaSignRequest.deleteMany({ where: { documentId: d.id } }),
      prisma.documentSignature.deleteMany({ where: { documentId: d.id } }),
      prisma.documentWorkflowStep.deleteMany({ where: { workflowInstanceId: { in: instances.map((i) => i.id) } } }),
      prisma.documentWorkflowInstance.deleteMany({ where: { documentId: d.id } }),
      prisma.documentVersion.deleteMany({ where: { documentId: d.id } }),
      prisma.document.delete({ where: { id: d.id } }),
    ]);
    for (const f of [...d.versions.map((v) => v.fileUrl), ...tilaka.map((t) => t.signedPdfUrl || '')]) {
      const p = f ? resolveUpload(f) : null;
      if (p && path.basename(p).includes('uji-tilaka')) fs.unlinkSync(p);
      else if (p && path.basename(p).startsWith('tilaka-signed-' + d.id)) fs.unlinkSync(p);
    }
    log(`Terhapus: ${d.documentNumber}`);
  }
}

async function seed() {
  const signers = await prisma.user.findMany({
    where: { fullName: SIGNER_NAME },
    select: { id: true, fullName: true, organizationId: true, tilakaName: true, tilakaCertStatus: true },
  });
  if (signers.length !== 1) {
    throw new Error(`Akun penguji "${SIGNER_NAME}" harus tepat satu (ditemukan ${signers.length}). Pakai --signer "<nama lengkap>".`);
  }
  const signer = signers[0]!;
  log(`Penguji: ${signer.fullName} (Tilaka: ${signer.tilakaName || '-'}, status sertifikat ${signer.tilakaCertStatus ?? '-'})`);

  const source = await prisma.document.findUnique({
    where: { documentNumber: SOURCE_NUMBER },
    include: { versions: { orderBy: { versionNum: 'desc' }, take: 1 } },
  });
  if (!source || !source.versions[0]) throw new Error(`Surat sumber ${SOURCE_NUMBER} tidak ditemukan.`);
  const srcPath = resolveUpload(source.versions[0].fileUrl);
  if (!srcPath || !/\.html?$/i.test(srcPath)) {
    throw new Error(`File HTML surat sumber tidak ada di server: ${source.versions[0].fileUrl}. Jalankan skrip ini di server produksi.`);
  }
  const srcHtml = fs.readFileSync(srcPath, 'utf8');
  const metaMatch = srcHtml.match(METADATA_RE);
  if (!metaMatch) throw new Error('Surat sumber tidak memiliki metadata template.');
  const srcMeta = JSON.parse(metaMatch[2]!);
  const tv = srcMeta.templateVariables || {};
  if (!tv.namaKetua || !tv.namaSekretaris || srcMeta.selectedTemplate === 'SK-UNIVERSAL') {
    throw new Error('Surat sumber harus template standar dengan variabel namaKetua & namaSekretaris (bukan SK-UNIVERSAL).');
  }
  log(`Sumber: ${SOURCE_NUMBER} (template ${srcMeta.selectedTemplate}) — Kiri: ${tv.namaKetua}, Kanan: ${tv.namaSekretaris}`);

  const now = new Date();
  const roman = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'][now.getMonth()];
  // Di luar tahun berjalan agar tidak ikut dihitung penomoran surat resmi (lihat /generate-number).
  const createdAt = new Date(Date.UTC(now.getFullYear() - 1, 11, 31, 5, 0, 0));
  const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');

  const variants = [
    { slot: 'KIRI', tilaka: true },
    { slot: 'KANAN', tilaka: true },
    { slot: 'KIRI', tilaka: false },
    { slot: 'KANAN', tilaka: false },
  ] as const;
  for (const { slot, tilaka } of variants) {
    const code = `${tilaka ? '' : 'OFF-'}${slot}`;
    const documentNumber = `${PREFIX}${code}/DSN-MUI/${roman}/${now.getFullYear()}`;
    const exists = await prisma.document.findUnique({ where: { documentNumber }, select: { id: true } });
    if (exists) {
      log(`${documentNumber} sudah ada (id ${exists.id}), dilewati. Pakai --remove --apply untuk membuat ulang.`);
      continue;
    }
    const oldName: string = slot === 'KIRI' ? tv.namaKetua : tv.namaSekretaris;
    const newName = signer.fullName.toUpperCase();
    const title = `[UJI COBA ${tilaka ? 'TILAKA ON' : 'TILAKA OFF / QR DSN'}] Slot ${slot === 'KIRI' ? 'Kiri' : 'Kanan'} - jangan diproses/dikirim`;

    // Ganti nama penandatangan di slot (isi surat & metadata) dan nomor surat. Tata letak tetap.
    let html = srcHtml.replace(new RegExp(escapeRe(oldName), 'gi'), newName);
    if (source.documentNumber) html = html.split(source.documentNumber).join(documentNumber);
    const meta = JSON.parse(html.match(METADATA_RE)![2]!);
    meta.steps = [{ userId: signer.id, role: 'PENANDATANGAN' }];
    meta.pemparafList = [];
    meta.approverList = [];
    meta.penandatanganList = [{ userId: signer.id }];
    meta.useTilakaSign = tilaka;
    meta.ujiCobaTilaka = true;
    html = html.replace(METADATA_RE, (_m, a, _b, c) => `${a}${JSON.stringify(meta)}${c}`);

    const occurrences = (html.match(new RegExp(escapeRe(newName), 'g')) || []).length;
    if (occurrences < 2) throw new Error(`Nama slot ${slot} tidak berhasil diganti (ditemukan ${occurrences}).`);

    const filename = `file-uji-tilaka-${code.toLowerCase()}-${Date.now()}.html`;
    log(`${APPLY ? 'Membuat' : 'Akan membuat'}: ${documentNumber} — Tilaka ${tilaka ? 'ON' : 'OFF'}, slot ${slot} = ${newName} (menggantikan ${oldName})`);
    if (!APPLY) {
      if (PREVIEW_DIR) {
        fs.mkdirSync(PREVIEW_DIR, { recursive: true });
        fs.writeFileSync(path.join(PREVIEW_DIR, filename), html, 'utf8');
        log(`Pratinjau HTML: ${path.join(PREVIEW_DIR, filename)}`);
      }
      continue;
    }

    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, filename), html, 'utf8');
    try {
      const docId = crypto.randomUUID();
      await prisma.$transaction([
        prisma.document.create({
          data: {
            id: docId,
            title,
            documentNumber,
            organizationId: source.organizationId,
            unitId: source.unitId,
            categoryId: source.categoryId,
            subCategory: source.subCategory,
            classificationId: source.classificationId,
            creatorId: signer.id,
            documentType: 'OUTGOING',
            approvalFlowType: 'SEQUENTIAL',
            status: 'PENDING_APPROVAL',
            currentVersion: 1,
            documentDate: now,
            createdAt,
          },
        }),
        prisma.documentVersion.create({
          data: {
            documentId: docId,
            versionNum: 1,
            fileUrl: `uploads/${filename}`,
            fileName: `UJI-TILAKA-${code}.html`,
            fileSize: Buffer.byteLength(html, 'utf8'),
            mimeType: 'text/html',
            changeNotes: 'Surat uji Tilaka (seed)',
            createdBy: signer.id,
          },
        }),
        prisma.documentWorkflowInstance.create({
          data: {
            documentId: docId,
            status: 'ACTIVE',
            currentStep: 1,
            steps: { create: [{ stepNumber: 1, roleId: null, userId: signer.id, status: 'PENDING' }] },
          },
        }),
      ]);
      log(`Dibuat: ${documentNumber} (id ${docId})`);
    } catch (err) {
      fs.unlinkSync(path.join(uploadDir, filename));
      throw err;
    }
  }
  if (!APPLY) log('Pratinjau saja. Tambahkan --apply untuk membuat surat uji.');
}

try {
  if (REMOVE) await remove();
  else await seed();
} catch (err: any) {
  console.error('[uji-tilaka] GAGAL:', err.message || err);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
