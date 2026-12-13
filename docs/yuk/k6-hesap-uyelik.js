// OST-027 · Hesap, doğrulama ve üyelik uçları yük senaryosu (k6). Ayrıntı: docs/91-YUK-TESTI.md
// Taban URL ve anahtar YALNIZ ortam değişkenindendir; dosyada anahtar yoktur.
//   K6_BASE_URL   varsayılan http://127.0.0.1:55321 (yerel yığın, docs/80)
//   K6_API_KEY    yerel yığının yayımlanabilir (anon) anahtarı; zorunlu
//   K6_USER_PREFIX / K6_USER_DOMAIN / K6_PASSWORD  önceden hazırlanmış test hesapları
//   K6_VUS (1000) · K6_DURATION (5m) · K6_RAMP (1m)
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.K6_BASE_URL || 'http://127.0.0.1:55321';
const KEY = __ENV.K6_API_KEY;
const PREFIX = __ENV.K6_USER_PREFIX || 'k6-user-';
const DOMAIN = __ENV.K6_USER_DOMAIN || 'example.test';
const PASSWORD = __ENV.K6_PASSWORD;
const VUS = parseInt(__ENV.K6_VUS || '1000', 10);

export const options = {
  scenarios: {
    hesap_uyelik: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: __ENV.K6_RAMP || '1m', target: VUS },
        { duration: __ENV.K6_DURATION || '5m', target: VUS },
        { duration: '30s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{ep:giris}': ['p(95)<1500'],
    'http_req_duration{ep:uyelik}': ['p(95)<1000'],
    'http_req_duration{ep:veli_durum}': ['p(95)<800'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  if (!KEY || !PASSWORD) {
    throw new Error('K6_API_KEY ve K6_PASSWORD ortam değişkenleri zorunlu');
  }
}

function headers(token) {
  const h = { 'Content-Type': 'application/json', apikey: KEY };
  if (token) h.Authorization = `Bearer ${token}`;
  return { headers: h };
}

const APPS = ['ostinato', 'gravita', 'choreia', 'jablab', 'lissom'];

export default function () {
  // 1) Hesap: e-posta + parola girişi (Supabase Auth). Hesaplar önceden hazırdır.
  const email = `${PREFIX}${__VU}@${DOMAIN}`;
  const girisRes = http.post(
    `${BASE}/auth/v1/token?grant_type=password`,
    JSON.stringify({ email, password: PASSWORD }),
    { ...headers(), tags: { ep: 'giris' } },
  );
  const ok = check(girisRes, { 'giris 200': (r) => r.status === 200 });
  if (!ok) { sleep(5); return; }
  const token = girisRes.json('access_token');

  // 2) Üyelik: motion-check-membership (JWT'li; kullanıcı başına 90 çağrı/10 dk sınırı var).
  for (let i = 0; i < 3; i++) {
    const appId = APPS[(__VU + i) % APPS.length];
    const r = http.post(
      `${BASE}/functions/v1/motion-check-membership`,
      JSON.stringify({ appId }),
      { ...headers(token), tags: { ep: 'uyelik' } },
    );
    check(r, { 'uyelik 200': (x) => x.status === 200 });
    sleep(10);
  }

  // 3) Doğrulama: motion-parental-consent action=status (hesapsız cihaz yolu, JWT kapısı yok).
  const cihaz = `k6${__VU}x${__ITER}`.padEnd(32, '0');
  const s = http.post(
    `${BASE}/functions/v1/motion-parental-consent`,
    JSON.stringify({ action: 'status', deviceToken: cihaz }),
    { ...headers(), tags: { ep: 'veli_durum' } },
  );
  check(s, { 'veli_durum 200': (x) => x.status === 200 });
  sleep(10);
}
