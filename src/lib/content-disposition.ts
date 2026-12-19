/**
 * Header Content-Disposition yang aman untuk nama file apa pun.
 * Node menolak karakter non-ASCII di header (mis. "—", huruf Arab) dengan
 * "Invalid character in header content". filename= diisi versi ASCII sebagai cadangan,
 * filename*= (RFC 5987/6266) membawa nama asli UTF-8 untuk browser modern.
 */
export function contentDisposition(type: string, filename: string | null | undefined): string {
  const name = String(filename || 'dokumen');
  const ascii =
    name
      .normalize('NFKD')
      .replace(/[\u2012-\u2015]/g, '-')
      .replace(/[^\x20-\x7e]/g, '')
      .replace(/["\\]/g, '')
      .replace(/[\r\n]/g, ' ')
      .trim() || 'dokumen';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const kind = type === 'attachment' ? 'attachment' : 'inline';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
