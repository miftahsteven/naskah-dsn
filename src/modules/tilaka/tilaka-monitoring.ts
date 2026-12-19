/**
 * Dashboard E-Sign: rekap penggunaan tanda tangan elektronik tersertifikasi (Tilaka) langsung
 * dari database Amanah (TilakaSignRequest). Satu permintaan = satu tanda tangan pada satu slot
 * surat (kiri / kanan), sehingga surat dengan dua penandatangan terhitung dua tanda tangan.
 */
import { prisma } from '../../lib/prisma.js';
import { qrModelFromRequestId } from './tilaka-pdf.helper.js';

export type SignSlot = 'KIRI' | 'KANAN' | 'TANPA_SLOT';
export type SignStatusGroup = 'SELESAI' | 'MENUNGGU_OTENTIKASI' | 'DIPROSES' | 'GAGAL';

/** Lebar halaman A4 potret dalam point PDF; slot ditentukan dari titik tengah tanda tangan. */
const A4_WIDTH_PT = 595.28;

/** Status yang belum final: perlu ditarik ulang dari Tilaka saat sinkronisasi. */
export const NON_FINAL_STATUSES = ['UNAUTHORIZED', 'PENDING', 'PROCESS'];

export function slotOf(r: { coordinateX: number | null; coordinateY: number | null; width: number | null }): SignSlot {
  if (r.coordinateX == null) return 'TANPA_SLOT';
  // Penandatangan tanpa slot nama di surat (model QR DSN-MUI): penanda 1x1 di (1,1).
  if (r.coordinateX <= 1 && (r.coordinateY ?? 0) <= 1) return 'TANPA_SLOT';
  const center = r.coordinateX + (r.width ?? 0) / 2;
  return center < A4_WIDTH_PT / 2 ? 'KIRI' : 'KANAN';
}

export function statusGroupOf(r: { status: string; signedPdfUrl: string | null }): SignStatusGroup {
  if (r.status === 'DONE') return r.signedPdfUrl ? 'SELESAI' : 'DIPROSES';
  if (r.status === 'UNAUTHORIZED') return 'MENUNGGU_OTENTIKASI';
  if (r.status === 'PENDING' || r.status === 'PROCESS') return 'DIPROSES';
  return 'GAGAL'; // FAILED, DENIED, IDLE
}

export interface MonitoringQuery {
  from?: Date;
  to?: Date;
  status?: SignStatusGroup;
  slot?: SignSlot;
  qrModel?: 'DSNMUI' | 'TILAKA';
  search?: string;
  page: number;
  pageSize: number;
}

const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

export async function getTilakaMonitoring(q: MonitoringQuery) {
  const createdAt: Record<string, Date> = {};
  if (q.from) createdAt.gte = q.from;
  if (q.to) createdAt.lte = q.to;

  const rows = await prisma.tilakaSignRequest.findMany({
    where: Object.keys(createdAt).length ? { createdAt } : {},
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, requestId: true, documentId: true, userId: true, tilakaName: true, status: true,
      signedPdfUrl: true, coordinateX: true, coordinateY: true, width: true, height: true,
      pageNumber: true, errorMessage: true, createdAt: true, updatedAt: true,
    },
  });

  const [users, documents] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
      select: { id: true, fullName: true },
    }),
    prisma.document.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.documentId))] } },
      select: { id: true, title: true, documentNumber: true, status: true, documentType: true },
    }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const docById = new Map(documents.map((d) => [d.id, d]));

  const items = rows.map((r) => {
    const doc = docById.get(r.documentId);
    return {
      id: r.id,
      requestId: r.requestId,
      status: r.status,
      statusGroup: statusGroupOf(r),
      slot: slotOf(r),
      qrModel: qrModelFromRequestId(r.requestId),
      pageNumber: r.pageNumber,
      errorMessage: r.errorMessage,
      hasSignedPdf: !!r.signedPdfUrl,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      signer: { id: r.userId, fullName: userById.get(r.userId)?.fullName || null, tilakaName: r.tilakaName },
      document: doc
        ? { id: doc.id, title: doc.title, documentNumber: doc.documentNumber, status: doc.status, documentType: doc.documentType }
        : { id: r.documentId, title: null, documentNumber: null, status: 'DIHAPUS', documentType: null },
    };
  });

  // ── Ringkasan (mengikuti rentang tanggal, tidak terpengaruh filter lain) ──
  const byStatus: Record<SignStatusGroup, number> = { SELESAI: 0, MENUNGGU_OTENTIKASI: 0, DIPROSES: 0, GAGAL: 0 };
  const doneBySlot: Record<SignSlot, number> = { KIRI: 0, KANAN: 0, TANPA_SLOT: 0 };
  const doneByModel: Record<'DSNMUI' | 'TILAKA', number> = { DSNMUI: 0, TILAKA: 0 };
  const signedDocs = new Set<string>();
  const perSigner = new Map<string, { fullName: string | null; tilakaName: string; done: number; total: number }>();

  // 12 bulan terakhir (termasuk bulan berjalan)
  const months: string[] = [];
  const base = q.to ?? new Date();
  for (let i = 11; i >= 0; i--) months.push(monthKey(new Date(base.getFullYear(), base.getMonth() - i, 1)));
  const monthly = new Map(months.map((m) => [m, { month: m, kiri: 0, kanan: 0, tanpaSlot: 0, gagal: 0 }]));

  for (const it of items) {
    byStatus[it.statusGroup]++;
    const signer = perSigner.get(it.signer.id) || { fullName: it.signer.fullName, tilakaName: it.signer.tilakaName, done: 0, total: 0 };
    signer.total++;
    const m = monthly.get(monthKey(new Date(it.createdAt)));
    if (it.statusGroup === 'SELESAI') {
      doneBySlot[it.slot]++;
      doneByModel[it.qrModel]++;
      signedDocs.add(it.document.id);
      signer.done++;
      if (m) {
        if (it.slot === 'KIRI') m.kiri++;
        else if (it.slot === 'KANAN') m.kanan++;
        else m.tanpaSlot++;
      }
    } else if (it.statusGroup === 'GAGAL' && m) {
      m.gagal++;
    }
    perSigner.set(it.signer.id, signer);
  }

  const summary = {
    totalRequests: items.length,
    totalSigned: byStatus.SELESAI,
    signedDocuments: signedDocs.size,
    successRate: items.length ? Math.round((byStatus.SELESAI / items.length) * 1000) / 10 : 0,
    byStatus,
    doneBySlot,
    doneByModel,
    monthly: [...monthly.values()],
    signers: [...perSigner.values()].sort((a, b) => b.done - a.done || b.total - a.total).slice(0, 10),
  };

  // ── Daftar (dengan filter) ──
  const s = q.search?.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (q.status && it.statusGroup !== q.status) return false;
    if (q.slot && it.slot !== q.slot) return false;
    if (q.qrModel && it.qrModel !== q.qrModel) return false;
    if (s) {
      const hay = [it.document.title, it.document.documentNumber, it.signer.fullName, it.signer.tilakaName, it.requestId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(s)) return false;
    }
    return true;
  });
  const start = (q.page - 1) * q.pageSize;

  return {
    summary,
    items: filtered.slice(start, start + q.pageSize),
    pagination: {
      page: q.page,
      pageSize: q.pageSize,
      total: filtered.length,
      totalPages: Math.max(1, Math.ceil(filtered.length / q.pageSize)),
    },
  };
}
