// OST-027 · Hesap, doğrulama ve üyelik uçları yük senaryosu (k6). Ayrıntı: docs/91-YUK-TESTI.md
// Taban URL ve anahtar YALNIZ ortam değişkenindendir; dosyada anahtar yoktur.
//   K6_BASE_URL   varsayılan http://127.0.0.1:55321 (yerel yığın, docs/80)
//   K6_API_KEY    yerel yığının yayımlanabilir (anon) anahtarı; zorunlu
//   K6_USER_PREFIX / K6_USER_DOMAIN / K6_PASSWORD  önceden hazırlanmış test hesapları
//   K6_VUS (1000) · K6_DURATION (5m) · K6_RAMP (1m)
//   K6_TOKEN_MAX (30) setup()'ta giriş yapılacak en çok hesap sayısı (yerel Auth sınırı, docs/91)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Counter } from 'k6/metrics';

// 429 (hız sınırı) oranı ve sayısı: rapordaki "Notlar (429 oranı)" alanı bunlardan doldurulur.
const oran429 = new Rate('yanit_429');
const say429 = new Counter('yanit_429_say');

const BASE = __ENV.K6_BASE_URL || 'http://127.0.0.1:55321';
const KEY = __ENV.K6_API_KEY;
const PREFIX = __ENV.K6_USER_PREFIX || 'k6-user-';
const DOMAIN = __ENV.K6_USER_DOMAIN || 'example.test';
const PASSWORD = __ENV.K6_PASSWORD;
const VUS = parseInt(__ENV.K6_VUS || '1000', 10);
// Yerel Auth: sign_in_sign_ups = 30 / 5 dk / IP. Giriş yalnız setup()'ta, bu sayıyı aşmadan yapılır.
const TOKEN_MAX = parseInt(__ENV.K6_TOKEN_MAX || '30', 10);

export const options = {
  setupTimeout: '120s',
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
  // Parola girişi bir kez, burada: her hesap için tek istek (döngüde giriş YOK).
  const n = Math.min(VUS, TOKEN_MAX);
  const tokens = [];
  for (let u = 1; u <= n; u++) {
    const res = http.post(
      `${BASE}/auth/v1/token?grant_type=password`,
      JSON.stringify({ email: `${PREFIX}${u}@${DOMAIN}`, password: PASSWORD }),
      { ...headers(), tags: { ep: 'giris' } },
    );
    oran429.add(res.status === 429);
    if (res.status === 429) say429.add(1);
    if (res.status === 200) tokens.push(res.json('access_token'));
  }
  if (tokens.length === 0) {
    throw new Error('setup(): hiçbir hesapla giriş yapılamadı (hesaplar hazır mı, 429 mı?)');
  }
  return { tokens };
}

function headers(token) {
  const h = { 'Content-Type': 'application/json', apikey: KEY };
  if (token) h.Authorization = `Bearer ${token}`;
  return { headers: h };
}

const APPS = ['ostinato', 'gravita', 'choreia', 'jablab', 'lissom'];

export default function (data) {
  // 1) Hesap: setup()'ta alınan belirteç paylaşılır (VU sayısı belirteçten çoksa dönüşümlü).
  const token = data.tokens[(__VU - 1) % data.tokens.length];

  // 2) Üyelik: motion-check-membership (JWT'li; kullanıcı başına 90 çağrı/10 dk sınırı var).
  for (let i = 0; i < 3; i++) {
    const appId = APPS[(__VU + i) % APPS.length];
    const r = http.post(
      `${BASE}/functions/v1/motion-check-membership`,
      JSON.stringify({ appId }),
      { ...headers(token), tags: { ep: 'uyelik' } },
    );
    oran429.add(r.status === 429);
    if (r.status === 429) say429.add(1);
    check(r, { 'uyelik 200': (x) => x.status === 200 });
    sleep(10);
  }

  // 3) Doğrulama: motion-parental-consent action=status (hesapsız cihaz yolu, JWT kapısı yok).
  // Uç nokta kuralı: /^[A-Za-z0-9_-]{43,128}$/ (motion-parental-consent/index.ts:42). Sabit önek + VU/iter, 48 karaktere dolgu.
  const cihaz = `yukcihaz_vu${__VU}_it${__ITER}_`.padEnd(48, '0');
  const s = http.post(
    `${BASE}/functions/v1/motion-parental-consent`,
    JSON.stringify({ action: 'status', deviceToken: cihaz }),
    { ...headers(), tags: { ep: 'veli_durum' } },
  );
  oran429.add(s.status === 429);
  if (s.status === 429) say429.add(1);
  check(s, { 'veli_durum 200': (x) => x.status === 200 });
  sleep(10);
}
