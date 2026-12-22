/**
 * Surat uji e-Meterai + e-Sign Tilaka dengan SATU akun penguji (default: Miftahuddin), TANPA
 * melibatkan pejabat DSN-MUI. Semua surat bertanda tangan Tilaka ON.
 *
 *   UJI-METERAI-INVOICE          Invoice, nominal > Rp5 jt. Alur: Pemparaf → Approver → Penandatangan
 *                                (ketiganya akun penguji). Menguji gerbang meterai setelah approver,
 *                                tombol "Bubuhi e-Meterai", lalu tanda tangan Tilaka di atas PDF bermeterai.
 *   UJI-METERAI-KWITANSI         Kwitansi Rp7.500.000, langsung penandatangan. Penandatangan DITAHAN
 *                                (WAITING) seperti hasil /workflow/submit saat gerbang meterai aktif.
 *   UJI-METERAI-KWITANSI-KECIL   Kwitansi Rp1.500.000 (≤ Rp5 jt) → tidak perlu meterai, langsung
 *                                PENDING ke penandatangan.
 *
 * Sumber: surat Invoice & Kwitansi yang sudah ada (hanya dibaca). Nama penandatangan diganti akun
 * penguji dan kotak e-Meterai versi template terbaru disisipkan (surat sumber dibuat sebelum kotak ada).
 *
 * Jalankan DI SERVER produksi (file HTML surat sumber ada di folder uploads server):
 *   npx tsx scripts/seed-emeterai-test-letters.ts                   # pratinjau saja
 *   npx tsx scripts/seed-emeterai-test-letters.ts --apply           # buat surat uji yang belum ada
 *   npx tsx scripts/seed-emeterai-test-letters.ts --remove          # pratinjau penghapusan
 *   npx tsx scripts/seed-emeterai-test-letters.ts --remove --apply  # hapus surat uji + datanya
 *
 * Opsi:
 *   --signer "Miftahuddin"                     Nama lengkap akun penguji (harus tepat satu akun)
 *   --sekretaris "Sekretaris Uji E-Materai"    Akun penandatangan Sekretaris pada Invoice (wajib untuk Invoice;
 *                                              harus bersertifikat Tilaka). Alur Invoice: Pemparaf → Approver →
 *                                              Sekretaris (kanan hal. 1) → Ketua (kiri hal. 1 & hal. 2).
 *   --invoice "B-1163/DSN-MUI/XII/2026"        Nomor surat Invoice sumber
 *   --kwitansi "U-1163/Keu-567DSN-MUI/XII/2026" Nomor surat Kwitansi sumber
 *   --preview-dir <folder>                     (pratinjau) simpan HTML surat uji untuk diperiksa
 *
 * Jaminan keamanan:
 * - Skrip ini TIDAK membuat notifikasi, push, email, maupun undangan. Pembuat surat dan semua langkah
 *   alur = akun penguji (dan Sekretaris uji pada Invoice), sehingga notifikasi otomatis hanya ke akun uji.
 * - Surat sumber hanya dibaca. Nomor surat berawalan "UJI-METERAI-" dan tanggal dibuat dicatat di
 *   tahun sebelumnya agar penomoran resmi tidak terganggu.
 * - --remove hanya menyentuh surat bernomor "UJI-METERAI-…" (termasuk data e-Meterai & tanda tangan Tilaka).
 * - Pembubuhan e-Meterai memakai kuota Tilaka sungguhan sesuai lingkungan (TILAKA_ENV) server.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/prisma.js';

const PREFIX = 'UJI-METERAI-';
const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const opt = (f: string, d: string) => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? String(args[i + 1]) : d;
};
const APPLY = has('--apply');
const REMOVE = has('--remove');
const SIGNER_NAME = opt('--signer', 'Miftahuddin');
const SEKRETARIS_NAME = opt('--sekretaris', 'Sekretaris Uji E-Materai');
const INVOICE_SOURCE = opt('--invoice', 'B-1163/DSN-MUI/XII/2026');
const KWITANSI_SOURCE = opt('--kwitansi', 'U-1163/Keu-567DSN-MUI/XII/2026');
const PREVIEW_DIR = opt('--preview-dir', '');
const METADATA_RE = /(<script id="template-metadata" type="application\/json">\s*)([\s\S]*?)(\s*<\/script>)/;

// Sama dengan default-templates.ts (kotak e-Meterai).
const SLOT_STYLE =
  'width: 84px; height: 84px; box-sizing: border-box; border: 1px dashed #94a3b8; border-radius: 2px; color: #94a3b8; font-family: Arial, sans-serif; font-size: 7pt; line-height: 1.2; display: flex; align-items: center; justify-content: center; text-align: center; padding: 4px;';
const KW_SLOT_STYLE = SLOT_STYLE.replace('width: 84px; height: 84px;', 'width: 76px; height: 76px;');

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const log = (...a: any[]) => console.log('[uji-meterai]', ...a);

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
  if (docs.length === 0) return log('Tidak ada surat uji (UJI-METERAI-…) untuk dihapus.');
  for (const d of docs) log(`${APPLY ? 'Menghapus' : 'Akan menghapus'}: ${d.documentNumber} — ${d.title}`);
  if (!APPLY) return log('Pratinjau saja. Tambahkan --apply untuk benar-benar menghapus.');

  for (const d of docs) {
    const tilaka = await prisma.tilakaSignRequest.findMany({ where: { documentId: d.id }, select: { signedPdfUrl: true } });
    const stamps = await prisma.tilakaStampRequest.findMany({
      where: { documentId: d.id },
      select: { basePdfUrl: true, stampedPdfUrl: true },
    });
    const instances = await prisma.documentWorkflowInstance.findMany({ where: { documentId: d.id }, select: { id: true } });
    await prisma.$transaction([
      prisma.tilakaStampRequest.deleteMany({ where: { documentId: d.id } }),
      prisma.tilakaSignRequest.deleteMany({ where: { documentId: d.id } }),
      prisma.documentSignature.deleteMany({ where: { documentId: d.id } }),
      prisma.documentWorkflowStep.deleteMany({ where: { workflowInstanceId: { in: instances.map((i) => i.id) } } }),
      prisma.documentWorkflowInstance.deleteMany({ where: { documentId: d.id } }),
      prisma.documentVersion.deleteMany({ where: { documentId: d.id } }),
      prisma.document.delete({ where: { id: d.id } }),
    ]);
    const files = [
      ...d.versions.map((v) => v.fileUrl),
      ...tilaka.map((t) => t.signedPdfUrl || ''),
      ...stamps.flatMap((s) => [s.basePdfUrl || '', s.stampedPdfUrl || '']),
    ];
    for (const f of files) {
      const p = f ? resolveUpload(f) : null;
      const base = p ? path.basename(p) : '';
      if (
        p &&
        (base.includes('uji-meterai') ||
          base.startsWith(`tilaka-signed-${d.id}`) ||
          base.startsWith(`emeterai-${d.id}`) ||
          base.startsWith(`emeterai-base-${d.id}`))
      ) {
        fs.unlinkSync(p);
      }
    }
    log(`Terhapus: ${d.documentNumber}`);
  }
}

async function readSource(documentNumber: string) {
  const source = await prisma.document.findUnique({
    where: { documentNumber },
    include: { versions: { orderBy: { versionNum: 'desc' }, take: 1 } },
  });
  if (!source || !source.versions[0]) throw new Error(`Surat sumber ${documentNumber} tidak ditemukan.`);
  const srcPath = resolveUpload(source.versions[0].fileUrl);
  if (!srcPath || !/\.html?$/i.test(srcPath)) {
    throw new Error(`File HTML surat sumber ${documentNumber} tidak ada: ${source.versions[0].fileUrl}. Jalankan skrip ini di server produksi.`);
  }
  const html = fs.readFileSync(srcPath, 'utf8');
  const m = html.match(METADATA_RE);
  if (!m) throw new Error(`Surat sumber ${documentNumber} tidak memiliki metadata template.`);
  return { source, html, meta: JSON.parse(m[2]!) };
}

/** Sisipkan kotak e-Meterai versi template terbaru (surat sumber dibuat sebelum kotak ditambahkan). */
function injectSlot(html: string, kind: 'INVOICE' | 'KWITANSI'): { html: string; ok: boolean } {
  if (html.includes('class="emeterai-slot"')) return { html, ok: true };
  if (kind === 'INVOICE') {
    // Sama dengan template terbaru: jabatan "Ketua," di atas, QR di tengah (wadah 60px), kotak meterai
    // menempel di kiri QR dan sejajar bawahnya (tidak menyentuh nama).
    const re =
      /<div style="display: inline-block; text-align: center; min-width: 200px;">\s*<div style="border: 1px solid #ef4444;[^"]*">\s*([\s\S]*?)\s*<\/div>\s*(<!-- QR_CODE_TTE_PLACEHOLDER -->\s*<div style="height: \d+px;"><\/div>)([\s\S]*?<\/span>)(\s*<\/div>)/;
    if (!re.test(html)) return { html, ok: false };
    return {
      ok: true,
      html: html.replace(
        re,
        (_m, label: string, qr: string, name: string, close: string) =>
          `<div style="display: inline-block; text-align: center; min-width: 200px;">\n` +
          `<div style="font-weight: bold; font-size: 10.5pt; margin-bottom: 4px;">Ketua,</div>\n` +
          `<div style="position: relative; width: 60px; min-height: 68px; margin: 0 auto;">\n` +
          `<div class="emeterai-slot" style="position: absolute; right: 100%; bottom: 8px; margin-right: 0; ${KW_SLOT_STYLE}"><span>${label.trim() || 'e-Meterai'}</span></div>` +
          `${qr}\n</div>${name}${close}`
      ),
    };
  }
  const re = /<div style="min-height: 52px; display: flex; align-items: center; justify-content: center; margin: 1px 0;">(\s*<!-- QR_CODE_TTE_PLACEHOLDER -->)/;
  if (!re.test(html)) return { html, ok: false };
  return {
    ok: true,
    html: html.replace(
      re,
      (_m, ph: string) =>
        `<div style="min-height: 52px; display: flex; align-items: center; justify-content: center; margin: 1px 0; position: relative;">\n` +
        `<div class="emeterai-slot" style="position: absolute; right: calc(50% + 70px); bottom: 0; ${KW_SLOT_STYLE}"><span>e-Meterai</span></div>${ph}`
    ),
  };
}

/** Ganti nilai variabel yang tampil di surat (di dalam tag tertentu) dan di metadata. */
function replaceShown(html: string, oldVal: string, newVal: string): string {
  if (!oldVal || oldVal === newVal) return html;
  return html.replace(new RegExp(`>(\\s*)${escapeRe(oldVal)}(\\s*)<`, 'g'), `>$1${newVal}$2<`);
}

type Step = { role: 'PEMPARAF' | 'APPROVER' | 'PENANDATANGAN'; status: 'PENDING' | 'WAITING'; sekretaris?: boolean };

async function seed() {
  const signers = await prisma.user.findMany({
    where: { fullName: SIGNER_NAME },
    select: { id: true, fullName: true, tilakaName: true, tilakaCertStatus: true },
  });
  if (signers.length !== 1) {
    throw new Error(`Akun penguji "${SIGNER_NAME}" harus tepat satu (ditemukan ${signers.length}). Pakai --signer "<nama lengkap>".`);
  }
  const signer = signers[0]!;
  log(`Penguji: ${signer.fullName} (Tilaka: ${signer.tilakaName || '-'}, status sertifikat ${signer.tilakaCertStatus ?? '-'})`);
  const newName = signer.fullName.toUpperCase();

  // Invoice asli ditandatangani dua orang: Sekretaris (kanan hal. 1) lalu Ketua (kiri hal. 1 & hal. 2).
  const sekretarisList = await prisma.user.findMany({
    where: { fullName: SEKRETARIS_NAME, id: { not: signer.id } },
    select: { id: true, fullName: true, tilakaCertStatus: true },
  });
  const sekretaris = sekretarisList.length === 1 ? sekretarisList[0]! : null;
  if (!sekretaris) {
    log(`Peringatan: akun Sekretaris uji "${SEKRETARIS_NAME}" ${sekretarisList.length ? 'lebih dari satu' : 'tidak ditemukan'}; surat uji Invoice dilewati. Pakai --sekretaris "<nama lengkap>".`);
  } else {
    log(`Sekretaris uji: ${sekretaris.fullName} (status sertifikat Tilaka ${sekretaris.tilakaCertStatus ?? '-'})`);
    if (sekretaris.tilakaCertStatus !== 3) log('  Peringatan: sertifikat Tilaka Sekretaris uji belum aktif; ia belum bisa menandatangani.');
  }

  const invoice = await readSource(INVOICE_SOURCE);
  const kwitansi = await readSource(KWITANSI_SOURCE);
  if (invoice.meta.selectedTemplate !== 'B-0771-INVOICE') throw new Error(`${INVOICE_SOURCE} bukan template B-0771-INVOICE.`);
  if (kwitansi.meta.selectedTemplate !== 'KWITANSI-KEUANGAN') throw new Error(`${KWITANSI_SOURCE} bukan template KWITANSI-KEUANGAN.`);

  const now = new Date();
  const roman = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'][now.getMonth()];
  // Di luar tahun berjalan agar tidak ikut dihitung penomoran surat resmi (lihat /generate-number).
  const createdAt = new Date(Date.UTC(now.getFullYear() - 1, 11, 31, 5, 0, 0));
  const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');

  const variants: Array<{
    code: string;
    src: typeof invoice;
    kind: 'INVOICE' | 'KWITANSI';
    title: string;
    amount?: { key: string; value: string; terbilang: string };
    steps: Step[];
  }> = [
    {
      code: 'INVOICE',
      src: invoice,
      kind: 'INVOICE',
      title: '[UJI COBA E-METERAI] Invoice - Pemparaf, Approver, Sekretaris, Ketua - jangan dikirim',
      steps: [
        { role: 'PEMPARAF', status: 'PENDING' },
        { role: 'APPROVER', status: 'WAITING' },
        { role: 'PENANDATANGAN', status: 'WAITING', sekretaris: true },
        { role: 'PENANDATANGAN', status: 'WAITING' },
      ],
    },
    {
      code: 'KWITANSI',
      src: kwitansi,
      kind: 'KWITANSI',
      title: '[UJI COBA E-METERAI] Kwitansi Rp7.500.000 - jangan dikirim',
      amount: { key: 'jumlahUang', value: '7.500.000', terbilang: 'Tujuh juta lima ratus ribu Rupiah' },
      // Ditahan gerbang meterai, sama seperti hasil /workflow/submit.
      steps: [{ role: 'PENANDATANGAN', status: 'WAITING' }],
    },
    {
      code: 'KWITANSI-KECIL',
      src: kwitansi,
      kind: 'KWITANSI',
      title: '[UJI COBA E-METERAI] Kwitansi Rp1.500.000 (tanpa meterai) - jangan dikirim',
      amount: { key: 'jumlahUang', value: '1.500.000', terbilang: 'Satu juta lima ratus ribu Rupiah' },
      steps: [{ role: 'PENANDATANGAN', status: 'PENDING' }],
    },
  ];

  for (const v of variants) {
    if (v.kind === 'INVOICE' && !sekretaris) continue;
    const uid = (s: Step) => (s.sekretaris && sekretaris ? sekretaris.id : signer.id);
    const documentNumber = `${PREFIX}${v.code}/DSN-MUI/${roman}/${now.getFullYear()}`;
    const exists = await prisma.document.findUnique({ where: { documentNumber }, select: { id: true } });
    if (exists) {
      log(`${documentNumber} sudah ada (id ${exists.id}), dilewati. Pakai --remove --apply untuk membuat ulang.`);
      continue;
    }
    const { source } = v.src;
    let html = v.src.html;
    const tv = { ...(v.src.meta.templateVariables || {}) };

    // Nama penandatangan → akun penguji (slot kiri/tunggal & penandatangan invoice).
    const oldNames = [tv.namaKetua, tv.namaPenandatanganInvoice, tv.namaPenandatangan].filter(
      (n, i, a): n is string => typeof n === 'string' && n.trim().length > 0 && a.indexOf(n) === i
    );
    if (oldNames.length === 0) throw new Error(`Surat sumber ${source.documentNumber} tidak memiliki nama penandatangan.`);
    for (const n of oldNames) html = html.replace(new RegExp(escapeRe(n), 'gi'), newName);
    if (source.documentNumber) html = html.split(source.documentNumber).join(documentNumber);

    let amountShown = '';
    if (v.amount) {
      const oldAmount = String(tv[v.amount.key] || '');
      html = replaceShown(html, oldAmount, v.amount.value);
      if (tv.terbilang) html = replaceShown(html, String(tv.terbilang), v.amount.terbilang);
      amountShown = v.amount.value;
    } else {
      amountShown = String(tv.nominalTotal || tv.nominalBruto || '?');
    }

    if (v.kind === 'INVOICE' && sekretaris && typeof tv.namaSekretaris === 'string' && tv.namaSekretaris.trim()) {
      html = html.replace(new RegExp(escapeRe(tv.namaSekretaris), 'gi'), sekretaris.fullName.toUpperCase());
    }

    if (v.kind === 'INVOICE') {
      // Surat sumber dibuat saat jabatan terbawa dari template SK ("Wakil Ketua," / "Wakil Sekretaris,").
      html = html.replace(/>(\s*)Wakil Ketua,?(\s*)</g, '>$1Ketua,$2<').replace(/>(\s*)Wakil Sekretaris,*(\s*)</g, '>$1Sekretaris,$2<');
      tv.jabatanKetua = 'Ketua,';
      tv.jabatanSekretaris = 'Sekretaris,';
    }

    const slot = injectSlot(html, v.kind);
    html = slot.html;
    if (!slot.ok) log(`  Peringatan: kotak e-Meterai tidak dapat disisipkan pada ${v.code}; meterai akan memakai posisi cadangan (kiri QR).`);

    const meta = JSON.parse(html.match(METADATA_RE)![2]!);
    meta.templateVariables = { ...(meta.templateVariables || {}) };
    if (v.kind === 'INVOICE') {
      meta.templateVariables.jabatanKetua = 'Ketua,';
      meta.templateVariables.jabatanSekretaris = 'Sekretaris,';
      meta.templateVariables.jabatanPenandatanganInvoice = 'Ketua,';
      meta.templateVariables.namaKetua = newName;
      meta.templateVariables.namaPenandatanganInvoice = newName;
      if (sekretaris) meta.templateVariables.namaSekretaris = sekretaris.fullName.toUpperCase();
    }
    if (v.amount) {
      meta.templateVariables[v.amount.key] = v.amount.value;
      if (meta.templateVariables.terbilang) meta.templateVariables.terbilang = v.amount.terbilang;
    }
    meta.steps = v.steps.map((s) => ({ userId: uid(s), role: s.role }));
    meta.pemparafList = v.steps.some((s) => s.role === 'PEMPARAF') ? [{ userId: signer.id }] : [];
    meta.approverList = v.steps.some((s) => s.role === 'APPROVER') ? [{ userId: signer.id }] : [];
    meta.penandatanganList = v.steps.filter((s) => s.role === 'PENANDATANGAN').map((s) => ({ userId: uid(s) }));
    meta.useTilakaSign = true;
    meta.documentNumber = documentNumber;
    meta.ujiCobaEmeterai = true;
    html = html.replace(METADATA_RE, (_m, a, _b, c) => `${a}${JSON.stringify(meta).replace(/<\/script>/g, '<\\/script>')}${c}`);

    const occurrences = (html.match(new RegExp(escapeRe(newName), 'g')) || []).length;
    if (occurrences < 1) throw new Error(`Nama penandatangan pada ${v.code} tidak berhasil diganti.`);

    const filename = `file-uji-meterai-${v.code.toLowerCase()}-${Date.now()}.html`;
    log(
      `${APPLY ? 'Membuat' : 'Akan membuat'}: ${documentNumber} — nominal Rp${amountShown}, alur ${v.steps
        .map((s) => `${s.role}(${s.status})`)
        .join(' → ')}, kotak meterai ${slot.ok ? 'ada' : 'TIDAK ADA'}`
    );
    if (!APPLY) {
      if (PREVIEW_DIR) {
        fs.mkdirSync(PREVIEW_DIR, { recursive: true });
        fs.writeFileSync(path.join(PREVIEW_DIR, filename), html, 'utf8');
        log(`  Pratinjau HTML: ${path.join(PREVIEW_DIR, filename)}`);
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
            title: v.title,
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
            fileName: `UJI-METERAI-${v.code}.html`,
            fileSize: Buffer.byteLength(html, 'utf8'),
            mimeType: 'text/html',
            changeNotes: 'Surat uji e-Meterai (seed)',
            createdBy: signer.id,
          },
        }),
        prisma.documentWorkflowInstance.create({
          data: {
            documentId: docId,
            status: 'ACTIVE',
            currentStep: 1,
            steps: {
              create: v.steps.map((s, i) => ({ stepNumber: i + 1, roleId: s.role, userId: uid(s), status: s.status })),
            },
          },
        }),
      ]);
      log(`  Dibuat: ${documentNumber} (id ${docId})`);
    } catch (err) {
      fs.unlinkSync(path.join(uploadDir, filename));
      throw err;
    }
  }
  if (!APPLY) log('Pratinjau saja. Tambahkan --apply untuk membuat surat uji.');
  else log('Selesai. Pastikan Pengaturan → Tanda Tangan Tilaka dan e-Meterai sudah AKTIF sebelum menguji.');
}

try {
  if (REMOVE) await remove();
  else await seed();
} catch (err: any) {
  console.error('[uji-meterai] GAGAL:', err.message || err);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
