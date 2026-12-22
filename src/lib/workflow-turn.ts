/**
 * Alur SEQUENTIAL: langkah PENDING adalah giliran aktif bila tidak ada langkah bernomor lebih kecil
 * yang masih WAITING. Dipakai karena currentStep alur tidak dinaikkan saat langkah disetujui.
 */
export function isSequentialTurn(stepNumber: number, steps: Array<{ stepNumber: number; status: string }>): boolean {
  return !steps.some((st) => st.stepNumber < stepNumber && st.status === 'WAITING');
}
