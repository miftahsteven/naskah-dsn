import crypto from 'crypto';
import fs from 'fs';
import https from 'https';

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

let cachedToken: TokenCache | null = null;

// Host sandbox hanya dipakai sebagai default di luar production. Di production (TILAKA_ENV=production)
// setiap URL wajib diisi eksplisit di .env backend agar tanda tangan tidak terkirim ke sandbox.
const SANDBOX_DEFAULTS = {
  baseUrl: 'https://sb-api.tilaka.id',
  liteUrl: 'http://103.30.247.35:8088',
};

function requiredUrl(envName: 'TILAKA_BASE_URL' | 'TILAKA_LITE_URL', sandboxDefault: string): string {
  const value = (process.env[envName] || '').trim();
  if (value) return value.replace(/\/+$/, '');
  if (TILAKA_CONFIG.isProduction) {
    throw new Error(`${envName} wajib diisi di .env backend saat TILAKA_ENV=production`);
  }
  return sandboxDefault;
}

export const TILAKA_CONFIG = {
  get env() {
    return process.env.TILAKA_ENV || 'sandbox';
  },
  get isProduction() {
    return (process.env.TILAKA_ENV || '').toLowerCase() === 'production';
  },
  get baseUrl() {
    return requiredUrl('TILAKA_BASE_URL', SANDBOX_DEFAULTS.baseUrl);
  },
  get liteUrl() {
    return requiredUrl('TILAKA_LITE_URL', SANDBOX_DEFAULTS.liteUrl);
  },
  get clientId() {
    return process.env.TILAKA_CLIENT_ID || '';
  },
  get clientSecret() {
    return process.env.TILAKA_CLIENT_SECRET || '';
  },
  get mtlsCertPath() {
    return process.env.TILAKA_MTLS_CERT_PATH || '';
  },
  get mtlsKeyPath() {
    return process.env.TILAKA_MTLS_KEY_PATH || '';
  },
};

/**
 * Ringkasan konfigurasi untuk log saat server start (tanpa secret). Mengembalikan peringatan
 * bila konfigurasi production tidak lengkap atau masih mengarah ke host sandbox.
 */
export function describeTilakaConfig(): { summary: string; warnings: string[] } {
  const warnings: string[] = [];
  const host = (get: () => string) => {
    try {
      return new URL(get()).host;
    } catch (err: any) {
      warnings.push(err?.message || String(err));
      return '(belum diisi)';
    }
  };
  const base = host(() => TILAKA_CONFIG.baseUrl);
  const lite = host(() => TILAKA_CONFIG.liteUrl);
  if (!TILAKA_CONFIG.clientId || !TILAKA_CONFIG.clientSecret) {
    warnings.push('TILAKA_CLIENT_ID / TILAKA_CLIENT_SECRET belum diisi');
  }
  if (TILAKA_CONFIG.isProduction) {
    const sandboxHosts = Object.values(SANDBOX_DEFAULTS).map((u) => new URL(u).host);
    for (const [name, h] of [['TILAKA_BASE_URL', base], ['TILAKA_LITE_URL', lite]] as const) {
      if (sandboxHosts.includes(h)) warnings.push(`${name} masih mengarah ke host sandbox (${h})`);
    }
  }
  return {
    summary: `env=${TILAKA_CONFIG.env}, api=${base}, lite=${lite}, client_id=${TILAKA_CONFIG.clientId ? 'terisi' : 'kosong'}, mTLS=${TILAKA_CONFIG.mtlsCertPath ? 'aktif' : 'tidak'}`,
    warnings,
  };
}

function ensureConfigured() {
  if (!TILAKA_CONFIG.clientId || !TILAKA_CONFIG.clientSecret) {
    throw new Error('TILAKA_CLIENT_ID dan TILAKA_CLIENT_SECRET belum dikonfigurasi di .env');
  }
}

/**
 * Format timestamp as "YYYY-MM-DD HH:mm:ss" in WIB (Asia/Jakarta) as required by Tilaka API.
 */
export function formatTilakaTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const jakarta = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  return `${jakarta.getFullYear()}-${pad(jakarta.getMonth() + 1)}-${pad(jakarta.getDate())} ${pad(jakarta.getHours())}:${pad(jakarta.getMinutes())}:${pad(jakarta.getSeconds())}`;
}

/**
 * Compute HMAC-SHA256 hash_consent per PRD-10-002 / PRD-10-003:
 * hmac-sha-256(client_secret, channel_id + consent_text + version + consent_timestamp)
 */
export function computeConsentHash(
  consentText: string,
  version: string,
  consentTimestamp: string
): string {
  ensureConfigured();
  const message = `${TILAKA_CONFIG.clientId}${consentText}${version}${consentTimestamp}`;
  return crypto
    .createHmac('sha256', TILAKA_CONFIG.clientSecret)
    .update(message, 'utf8')
    .digest('hex');
}

/**
 * Verify Tilaka callback x-validation-token header:
 * hmac-sha-256(client_secret, client_id + x-request-timestamp + raw_json_payload)
 */
export function verifyCallbackValidationToken(
  validationToken: string | undefined,
  requestTimestamp: string | undefined,
  rawPayload: string
): boolean {
  if (!validationToken || !requestTimestamp || !TILAKA_CONFIG.clientSecret) {
    return false;
  }
  const message = `${TILAKA_CONFIG.clientId}${requestTimestamp}${rawPayload}`;
  const expected = crypto
    .createHmac('sha256', TILAKA_CONFIG.clientSecret)
    .update(message, 'utf8')
    .digest('hex');

  const a = Buffer.from(validationToken.toLowerCase(), 'utf8');
  const b = Buffer.from(expected.toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Optional mTLS HTTPS request helper when TILAKA_MTLS_CERT_PATH & TILAKA_MTLS_KEY_PATH are set.
 */
async function requestJson(url: string, options: RequestInit = {}): Promise<any> {
  if (
    url.startsWith('https://') &&
    TILAKA_CONFIG.mtlsCertPath &&
    TILAKA_CONFIG.mtlsKeyPath &&
    fs.existsSync(TILAKA_CONFIG.mtlsCertPath) &&
    fs.existsSync(TILAKA_CONFIG.mtlsKeyPath)
  ) {
    const cert = fs.readFileSync(TILAKA_CONFIG.mtlsCertPath);
    const key = fs.readFileSync(TILAKA_CONFIG.mtlsKeyPath);
    const parsed = new URL(url);
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: parsed.pathname + parsed.search,
          method: options.method || 'GET',
          headers: options.headers as Record<string, string>,
          cert,
          key,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try {
              resolve(JSON.parse(text));
            } catch {
              resolve({ success: false, message: text, statusCode: res.statusCode });
            }
          });
        }
      );
      req.on('error', reject);
      if (options.body) {
        req.write(options.body);
      }
      req.end();
    });
  }

  const res = await fetch(url, options);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return {
      success: res.ok,
      statusCode: res.status,
      message: text || res.statusText,
    };
  }
}

/**
 * Get OAuth2 Bearer token via client_credentials flow (cached with safety margin).
 */
export async function getTilakaAccessToken(forceRefresh = false): Promise<string> {
  ensureConfigured();
  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.expiresAt > now + 15_000) {
    return cachedToken.accessToken;
  }

  const body = new URLSearchParams({
    client_id: TILAKA_CONFIG.clientId,
    client_secret: TILAKA_CONFIG.clientSecret,
    grant_type: 'client_credentials',
    scope: 'ekyc-result', // Postman: Auth (x-www-form-urlencoded)
  });

  const data = await requestJson(`${TILAKA_CONFIG.baseUrl}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!data?.access_token) {
    throw new Error(`Gagal mendapatkan token Tilaka: ${JSON.stringify(data)}`);
  }

  const expiresInMs = (Number(data.expires_in) || 300) * 1000;
  cachedToken = {
    accessToken: data.access_token,
    expiresAt: now + expiresInMs,
  };
  return cachedToken.accessToken;
}

async function authedJsonPost(url: string, payload?: unknown): Promise<any> {
  let token = await getTilakaAccessToken();
  const doCall = (t: string) =>
    requestJson(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${t}`,
        'Content-Type': 'application/json',
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });

  let res = await doCall(token);
  if (res?.statusCode === 401 || res?.message === 'Unauthenticated') {
    token = await getTilakaAccessToken(true);
    res = await doCall(token);
  }
  return res;
}

// ── REGISTER, ACTIVATION, STATUS, REVOKE & RE-ENROLL ─────────────────────────
// Semua request di bawah mengikuti Postman collection "Sign" dari Tilaka.

/**
 * Postman: Register/generateUUID (query name & email) & Re-enroll/generateUUID re_enroll.
 * Channel Amanah bertipe korporasi, jadi registrasi WAJIB mengirim name & email
 * (PRD-10-002 §2.2; tanpa itu Tilaka membalas "name dan email harus dikirimkan").
 */
export async function generateUuid(params?: {
  requestType?: 're_enroll';
  userIdentifier?: string;
  name?: string;
  email?: string;
}): Promise<{ success: boolean; message: string; data: string[] | null }> {
  const qs = new URLSearchParams();
  if (params?.requestType) qs.set('request_type', params.requestType);
  if (params?.userIdentifier) qs.set('user_identifier', params.userIdentifier);
  if (params?.name) qs.set('name', params.name);
  if (params?.email) qs.set('email', params.email);
  const query = qs.toString();
  const url = `${TILAKA_CONFIG.baseUrl}/generateUUID${query ? `?${query}` : ''}`;
  return authedJsonPost(url);
}

/** Postman: Register/registerForKycCheck */
export interface RegisterKycPayload {
  registration_id: string;
  email: string;
  name: string;
  /** "YYYY-MM-DD HH:mm" */
  date_expire: string;
  nik: string;
  hash_consent: string;
  consent_text: string;
  is_approved: boolean;
  version: string;
  /** "YYYY-MM-DD HH:mm:ss" */
  consent_timestamp: string;
  /** base64 dengan header, mis. data:image/png;base64,... */
  photo_ktp: string;
}

/** Postman: Re-enroll/registerForKycCheck re-enroll */
export interface ReenrollKycPayload {
  registration_id: string;
  consent_text: string;
  is_approved: boolean;
  version: string;
  hash_consent: string;
  consent_timestamp: string;
}

/** Format "YYYY-MM-DD HH:mm" (WIB) untuk date_expire registerForKycCheck. */
export function formatTilakaDateExpire(date: Date): string {
  return formatTilakaTimestamp(date).slice(0, 16);
}

export async function registerForKycCheck(
  payload: RegisterKycPayload | ReenrollKycPayload
): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.baseUrl}/registerForKycCheck`, payload);
}

export async function getUserRegStatus(registerId: string): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.baseUrl}/userregstatus`, { register_id: registerId });
}

export async function getUserReenrollStatus(registrationId: string): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.baseUrl}/userreenrollstatus`, {
    registration_id: registrationId,
  });
}

export async function checkCertStatus(userIdentifier: string): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.baseUrl}/checkcertstatus`, {
    user_identifier: userIdentifier,
  });
}

export async function requestRevokeCertificate(
  userIdentifier: string,
  reason: string
): Promise<any> {
  // Postman: Register/Revoke Certificate — JSON body { user_identifier, reason }
  return authedJsonPost(`${TILAKA_CONFIG.baseUrl}/requestRevokeCertificate`, {
    user_identifier: userIdentifier,
    reason,
  });
}

// ── TILAKA LITE HASH SIGNING (103.30.247.35:8088) ────────────────────────────

export async function uploadPdfToTilakaLite(
  pdfBuffer: Buffer,
  filename: string
): Promise<{ success: boolean; message: string; filename?: string }> {
  const token = await getTilakaAccessToken();
  const form = new FormData();
  const blob = new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' });
  form.append('file', blob, filename.endsWith('.pdf') ? filename : `${filename}.pdf`);

  const res = await fetch(`${TILAKA_CONFIG.liteUrl}/api/v1/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });

  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { success: false, message: text || res.statusText };
  }
}

/** Postman: Signing/requestsign */
export interface TilakaRequestSignPayload {
  request_id: string;
  signatures: Array<{
    user_identifier: string;
    email: string;
    /** Base64 dengan header `data:image/png;base64,` (konfirmasi Tilaka) */
    signature_image: string;
  }>;
  list_pdf: Array<{
    filename: string;
    signatures: Array<{
      user_identifier: string;
      email: string;
      reason: string;
      location: string;
      width: number;
      height: number;
      coordinate_x: number;
      coordinate_y: number;
      page_number: number;
      /** Dikonfirmasi Tilaka (di luar Postman): QRONLY = hanya gambar signature_image */
      qr_option?: 'QRONLY' | 'QRCOMBINE';
    }>;
  }>;
}

export async function requestSignTilakaLite(payload: TilakaRequestSignPayload): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.liteUrl}/api/v1/requestsign`, payload);
}

/**
 * Postman: Signing/executesign — body { request_id, user_identifier }.
 * Catatan: di Postman URL-nya tertulis /api/v1/requestsign (salah ketik). Diuji ke sandbox
 * 17-12-2026: /api/v1/executesign membalas "Request not found" (endpoint valid), sedangkan
 * /api/v1/requestsign dengan body ini membalas HTTP 500. Jadi tetap pakai /executesign.
 */
export async function executeSignTilakaLite(
  requestId: string,
  userIdentifier: string
): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.liteUrl}/api/v1/executesign`, {
    request_id: requestId,
    user_identifier: userIdentifier,
  });
}

export async function checkSignStatusTilakaLite(requestId: string): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.liteUrl}/api/v1/checksignstatus`, {
    request_id: requestId,
  });
}

export async function downloadSignedPdfBuffer(presignedUrl: string): Promise<Buffer> {
  const res = await fetch(presignedUrl);
  if (!res.ok) {
    throw new Error(`Gagal mengunduh PDF bertandatangan dari Tilaka Lite (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('File dari presigned URL Tilaka bukan PDF yang valid');
  }
  return buf;
}

// ── E-METERAI (PRD-10-002 e-Meterai Lite v1.0) ───────────────────────────────
// Token & upload sama dengan e-sign. Meterai hanya bisa dibubuhkan pada PDF yang BELUM
// bertanda tangan tersertifikasi (urutan wajib: meterai dulu, baru tanda tangan).
// Koordinat vis* dalam point PDF, titik nol kiri-atas (konfirmasi Tilaka 21-12-2026).

export interface TilakaStampingPayload {
  request_id: string;
  file_name: string;
  /** Kode jenis dokumen dari /emeterai-jenisdoc (konfirmasi Tilaka: kirim kodenya saja). */
  nama_doc: string;
  /** YYYY-MM-DD */
  tgl_doc: string;
  location: string;
  visLLX: number;
  visLLY: number;
  visURX: number;
  visURY: number;
  signature_page: number;
  reason: string;
}

export async function getEmeteraiJenisDoc(): Promise<any> {
  const token = await getTilakaAccessToken();
  return requestJson(`${TILAKA_CONFIG.baseUrl}/emeterai-jenisdoc`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
}

export async function requestEmeteraiStamping(payload: TilakaStampingPayload): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.liteUrl}/api/v1/e-meterai/stamping`, payload);
}

export async function checkEmeteraiStampingStatus(requestId: string): Promise<any> {
  return authedJsonPost(`${TILAKA_CONFIG.liteUrl}/api/v1/e-meterai/stamping/status`, {
    request_id: requestId,
  });
}

/**
 * Sisa kuota (info Tilaka 21-12-2026): login dashboard channel lalu GET quota-all.
 * Kredensial dashboard diisi admin di .env (TILAKA_DASHBOARD_EMAIL / TILAKA_DASHBOARD_PASSWORD).
 * Format respons belum didokumentasikan; data mentah dikembalikan apa adanya.
 */
export async function getTilakaQuota(): Promise<{ configured: boolean; data?: any; message?: string }> {
  const email = process.env.TILAKA_DASHBOARD_EMAIL || '';
  const password = process.env.TILAKA_DASHBOARD_PASSWORD || '';
  if (!email || !password) {
    return { configured: false, message: 'TILAKA_DASHBOARD_EMAIL / TILAKA_DASHBOARD_PASSWORD belum diisi di .env backend' };
  }
  const login = await requestJson(`${TILAKA_CONFIG.baseUrl}/channel/dashboard/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const token =
    login?.data?.access_token || login?.data?.token || login?.access_token || login?.token || login?.data?.accessToken;
  if (!token) {
    return { configured: true, message: `Login dashboard Tilaka gagal: ${login?.message || 'token tidak ditemukan'}` };
  }
  const data = await requestJson(`${TILAKA_CONFIG.baseUrl}/channel/dashboard/quota-all`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return { configured: true, data };
}

// ── WEBVIEW URL BUILDERS ─────────────────────────────────────────────────────

export function buildRegisterWebviewUrl(requestId: string, redirectUrl: string): string {
  const qs = new URLSearchParams({
    request_id: requestId,
    redirect_url: redirectUrl,
  });
  return `${TILAKA_CONFIG.baseUrl}/personal-webview/guide?${qs.toString()}`;
}

export function buildActivationWebviewUrl(
  id: string,
  redirectUrl: string,
  isReenroll = false
): string {
  const qs = new URLSearchParams({
    setting: '1',
    channel_id: TILAKA_CONFIG.clientId,
    redirect_url: redirectUrl,
  });
  if (isReenroll) {
    qs.set('issue_id', id);
  } else {
    qs.set('request_id', id);
  }
  return `${TILAKA_CONFIG.baseUrl}/personal-webview/link-account?${qs.toString()}`;
}

export function buildReenrollWebviewUrl(issueId: string, redirectUrl: string): string {
  const qs = new URLSearchParams({
    issue_id: issueId,
    redirect_url: redirectUrl,
  });
  return `${TILAKA_CONFIG.baseUrl}/personal-webview/kyc/re-enroll?${qs.toString()}`;
}

export function buildChangeMfaWebviewUrl(tilakaName: string, redirectUrl: string): string {
  const qs = new URLSearchParams({
    setting: '2',
    tilaka_name: tilakaName,
    channel_id: TILAKA_CONFIG.clientId,
    redirect_url: redirectUrl,
  });
  return `${TILAKA_CONFIG.baseUrl}/personal-webview/login?${qs.toString()}`;
}

export function buildChangeSignatureWebviewUrl(tilakaName: string, redirectUrl: string): string {
  const qs = new URLSearchParams({
    setting: '3',
    tilaka_name: tilakaName,
    channel_id: TILAKA_CONFIG.clientId,
    redirect_url: redirectUrl,
  });
  return `${TILAKA_CONFIG.baseUrl}/personal-webview/login?${qs.toString()}`;
}
