#!/usr/bin/env node
/**
 * binox.js — CLI BINOX CHAIN (com.binox.chain)
 * author 19Seniman
 *
 * Login Firebase (email + password), lalu baca/tulis Firestore lewat REST.
 * Semua data aplikasi ini ada di Firestore — tidak ada REST API sendiri.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const VERSION = '3.0.0';
const QUIET = process.argv.includes('--quiet') || process.argv.includes('-q');
const JSON_OUT = process.argv.includes('--json');
const NO_COLOR = !!process.env.NO_COLOR || !process.stdout.isTTY;
const C = (c) => (s) => (NO_COLOR ? String(s) : `\u001b[${c}m${s}\u001b[0m`);
const dim = C('2'), bold = C('1'), cyan = C('36'), green = C('32'), yellow = C('33'), red = C('31');

// ───────────────────────────────────── banner ─────────────────────────────────────
function banner() {
  if (QUIET || !process.stdout.isTTY || JSON_OUT) return;
  const w = 46;
  const line = (l, r) => dim(l + '─'.repeat(w) + r);
  const row = (a, b) => dim('│') + ' ' + bold(a.padEnd(9)) + ' ' + String(b).padEnd(w - 11) + dim('│');
  console.log('');
  console.log(line('┌', '┐'));
  console.log(dim('│') + ' ' + cyan(bold('B I N O X')) + dim('  chain · pts'.padEnd(w - 14)) + dim('│'));
  console.log(row('project', 'BINOX CHAIN · com.binox.chain'));
  console.log(row('author', '19Seniman'));
  console.log(row('build', `v${VERSION}`));
  console.log(line('└', '┘'));
  console.log('');
}

// ───────────────────────────────────── config ─────────────────────────────────────
const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV = {
  API_KEY: process.env.FIREBASE_API_KEY || 'AIzaSyBmtrgahSEWkFmV92qmwoinECFHcVWsWFk',
  PROJECT: process.env.FIREBASE_PROJECT || 'binoxchain',
  FN_REGION: process.env.FN_REGION || 'us-central1',
  EMAIL: (process.env.EMAIL || '').trim(),
  PASSWORD: process.env.PASSWORD || '',
  UID: (process.env.UID || '').trim(),
  POLL_MIN: Number(process.env.CLAIM_EVERY_MIN || 0),
  CLAIM_SPP: Number(process.env.CLAIM_SECONDS_PER_POINT || 600),  // 1 poin / 10 menit (dari app)
  CLAIM_MAX_POINTS: Number(process.env.CLAIM_MAX_POINTS || 36),    // sesi 6 jam = 36 poin
  SESSION_HOURS: Number(process.env.SESSION_HOURS || 6),
  CLAIM_MAX_HOURS: Number(process.env.CLAIM_MAX_HOURS || 24),   // 0 = acak 6–7 jam
  MAX_ROUNDS: Number(process.env.MAX_ROUNDS || 0),
  STATE_FILE: process.env.STATE_FILE || '.binox.json',
};

const UA = 'okhttp/4.12.0';
const FS_ROOT = `https://firestore.googleapis.com/v1/projects/${ENV.PROJECT}/databases/(default)/documents`;

// ───────────────────────────────────── util ─────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log(`${green('✔')} ${m}`);
const warn = (m) => console.log(`${yellow('!')} ${m}`);
const fail = (m) => console.log(`${red('✖')} ${m}`);
const info = (m) => console.log(`${cyan('·')} ${m}`);
const num = (v) => Number(v ?? 0).toLocaleString('en-US', { maximumFractionDigits: 4 });

function table(headers, rows, align = []) {
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length)));
  console.log(headers.map((h, i) => bold(String(h).padEnd(widths[i]))).join('  '));
  console.log(dim(widths.map((w) => '─'.repeat(w)).join('  ')));
  for (const r of rows) {
    console.log(r.map((c, i) => {
      const s = String(c ?? '');
      return align[i] === 'r' ? s.padStart(widths[i]) : s.padEnd(widths[i]);
    }).join('  '));
  }
}

async function http(url, { method = 'GET', headers = {}, body, timeout = 25_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { accept: 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* bukan json */ }
  return { status: res.status, json, text };
}

// ───────────────────────────────────── state (multi akun) ─────────────────────────────────────
const accountsPath = path.join(BASE_DIR, 'accounts.json');

function loadDb() {
  let db = { active: 'main', accounts: {} };
  try { db = JSON.parse(fs.readFileSync(accountsPath, 'utf8')); } catch { /* belum ada */ }
  // migrasi dari .binox.json satu-akun
  if (!Object.keys(db.accounts || {}).length) {
    try {
      const old = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (old.idToken || old.refreshToken) {
        db.accounts = { main: { email: old.email, uid: old.uid, idToken: old.idToken, refreshToken: old.refreshToken, expiresAt: old.expiresAt } };
        db.active = 'main';
      }
    } catch { /* tidak ada */ }
  }
  return { active: db.active || 'main', accounts: db.accounts || {} };
}

function saveDb(db) {
  try { fs.writeFileSync(accountsPath, JSON.stringify(db, null, 2), { mode: 0o600 }); } catch (e) { warn(`accounts: ${e.message}`); }
}

let CURRENT_LABEL = '';
function accountLabel() {
  if (CURRENT_LABEL) return CURRENT_LABEL;
  const i = process.argv.indexOf('--account');
  if (i > -1 && process.argv[i + 1]) return process.argv[i + 1];
  return loadDb().active || 'main';
}

function getAccount(label = accountLabel()) {
  return loadDb().accounts[label] || null;
}

function setAccount(label, patch) {
  const db = loadDb();
  db.accounts[label] = { ...(db.accounts[label] || {}), ...patch, updatedAt: new Date().toISOString() };
  if (!db.active) db.active = label;
  saveDb(db);
  return db.accounts[label];
}

/** kompatibilitas: kode lama memakai loadState/saveState */
const loadState = () => ({ ...(getAccount() || {}), label: accountLabel() });
const saveState = (patch) => setAccount(accountLabel(), patch);

// ───────────────────────────────────── anti-bot ─────────────────────────────────────
const PACE = {
  min: Number(process.env.HUMAN_MIN_MS || 900),
  max: Number(process.env.HUMAN_MAX_MS || 2600),
  off: process.env.NO_PACING === '1',
};

const rand = (a, b) => a + Math.random() * (b - a);

/** jeda acak sebelum aksi — meniru ritme manusia */
async function humanPause(multiplier = 1) {
  if (PACE.off) return;
  await sleep(rand(PACE.min, PACE.max) * multiplier);
}

/** jitter untuk jadwal klaim: +45s s/d 3 menit, tidak pernah tepat di detik yang sama */
const claimJitterSec = () => Math.round(rand(45, 180));

// ───────────────────────────────────── auth ─────────────────────────────────────
const TOKENS = new Map(); // label -> idToken

async function signIn(email, password) {
  await humanPause();
  const r = await http(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${ENV.API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: { email, password, returnSecureToken: true },
  });
  if (r.status !== 200) throw new Error(r.json?.error?.message || `http_${r.status}`);
  return r.json;
}

async function refreshProper(refreshToken) {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${ENV.API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    signal: AbortSignal.timeout(25_000),
  });
  const json = await res.json().catch(() => null);
  if (res.status !== 200) throw new Error(json?.error?.message || `refresh http_${res.status}`);
  return json;
}

async function ensureToken(label = accountLabel()) {
  if (TOKENS.has(label)) return TOKENS.get(label);
  const acc = getAccount(label);
  if (!acc) throw new Error(`akun "${label}" belum login — jalankan: node binox.js login --account ${label}`);
  if (acc.idToken && acc.expiresAt && Date.now() < acc.expiresAt - 60_000) {
    TOKENS.set(label, acc.idToken);
    return acc.idToken;
  }
  if (!acc.refreshToken) throw new Error(`akun "${label}" tidak punya refresh token — login ulang`);
  const r = await refreshProper(acc.refreshToken);
  TOKENS.set(label, r.id_token);
  setAccount(label, { idToken: r.id_token, refreshToken: r.refresh_token, expiresAt: Date.now() + Number(r.expires_in || 3600) * 1000 });
  return r.id_token;
}

// ───────────────────────────────────── firestore ─────────────────────────────────────
const fsValue = (v) => {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fsValue) } };
  if (typeof v === 'object') return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fsValue(x)])) } };
  return { stringValue: String(v) };
};

const fromFsValue = (fv) => {
  if (!fv || typeof fv !== 'object') return undefined;
  if ('stringValue' in fv) return fv.stringValue;
  if ('integerValue' in fv) return Number(fv.integerValue);
  if ('doubleValue' in fv) return Number(fv.doubleValue);
  if ('booleanValue' in fv) return fv.booleanValue;
  if ('timestampValue' in fv) return fv.timestampValue;
  if ('nullValue' in fv) return null;
  if ('mapValue' in fv) return fsToObj(fv.mapValue);
  if ('arrayValue' in fv) return (fv.arrayValue.values || []).map(fromFsValue);
  return undefined;
};

const fsToObj = (doc) => {
  const fields = doc?.fields || {};
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromFsValue(v)]));
};

async function getDoc(pathStr) {
  const token = await ensureToken();
  const r = await http(`${FS_ROOT}/${pathStr}`, { headers: { authorization: `Bearer ${token}` } });
  if (r.status === 404) return { missing: true };
  if (r.status === 403) return { denied: true };
  if (r.status !== 200) return { error: r.json?.error?.message || `http_${r.status}` };
  return { doc: fsToObj(r.json), raw: r.json };
}

async function patchDoc(pathStr, obj, { merge = true } = {}) {
  const token = await ensureToken();
  const mask = Object.keys(obj).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const url = `${FS_ROOT}/${pathStr}${mask ? '?' + mask : ''}`;
  const r = await http(url, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: { fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fsValue(v)])) },
  });
  if (r.status === 403) return { denied: true };
  if (r.status >= 400) return { error: r.json?.error?.message || `http_${r.status}` };
  return { doc: fsToObj(r.json) };
}

// ───────────────────────────────────── cloud functions ─────────────────────────────────────
/**
 * Panggil callable Cloud Function milik aplikasi.
 * Endpoint: https://<region>-<project>.cloudfunctions.net/<nama>
 * Body: { data: ... } · Auth: Bearer <idToken>
 */
/** ambil sisa detik dari pesan server: "… not complete yet. 20340s remaining." */
function remainingSeconds(msg) {
  const m = String(msg || '').match(/(\d+)\s*s(?:ec(?:onds?)?)?\s*remaining/i);
  return m ? Number(m[1]) : null;
}

/** nama fungsi yang sudah diverifikasi ada (preflight OPTIONS → 204) */
const FN = { start: 'startMining', claim: 'claimMining' };

async function callFn(name, data = {}) {
  const token = await ensureToken();
  const url = `https://${ENV.FN_REGION}-${ENV.PROJECT}.cloudfunctions.net/${name}`;
  await humanPause();
  const r = await http(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': UA },
    body: { data },
  });
  return { status: r.status, json: r.json, text: r.text, url };
}

// ───────────────────────────────────── domain helper ─────────────────────────────────────
/** cari field pertama yang ada di dokumen dari daftar kandidat */
function pickField(obj, names) {
  for (const n of names) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, n)) return n;
  }
  return null;
}

const F = {
  points: ['points', 'pts', 'balance', 'totalPoints', 'pointsBalance'],
  miningActive: ['miningActive', 'isMining', 'mining', 'miningStarted'],
  startAt: ['miningStartedAt', 'startAt', 'miningStart', 'miningStartedTime'],
  endAt: ['miningEndsAt', 'endAt', 'miningEnd', 'sessionEnd', 'miningEndsTime'],
  lastCheckIn: ['lastCheckIn', 'lastCheckin', 'checkInAt', 'lastDailyCheckIn'],
  lastClaimTime: ['lastClaimTime', 'lastClaimAt', 'lastClaim'],
  totalEarned: ['totalEarned', 'totalPoints', 'lifetimePoints'],
  streak: ['streak', 'streakCount', 'checkInStreak', 'dailyStreak'],
  uid: ['uid', 'userId'],
};

async function userDocPath() {
  const st = loadState();
  const uid = ENV.UID || st.uid;
  if (!uid) throw new Error('UID belum diketahui — jalankan: node binox.js login');
  const candidates = [`users/${uid}`, `user/${uid}`, `profiles/${uid}`, `accounts/${uid}`];
  for (const c of candidates) {
    const r = await getDoc(c);
    if (r.doc) return { path: c, doc: r.doc };
  }
  return { path: null, doc: null };
}

function renderState(pathStr, doc) {
  const ptsKey = pickField(doc, F.points);
  const endKey = pickField(doc, F.endAt);
  const startKey = pickField(doc, F.startAt);
  const streakKey = pickField(doc, F.streak);
  const checkinKey = pickField(doc, F.lastCheckIn);

  console.log(`  ${dim('dokumen  ')} ${pathStr}`);
  console.log(`  ${dim('poin     ')} ${bold(num(doc[ptsKey] ?? 0))} PTS ${dim(ptsKey ? '(' + ptsKey + ')' : '(field tidak dikenal)')}`);

  if (endKey) {
    const end = new Date(doc[endKey]);
    const active = end.getTime() > Date.now();
    const left = Math.max(0, end.getTime() - Date.now());
    const h = Math.floor(left / 3.6e6);
    const m = Math.floor((left % 3.6e6) / 6e4);
    console.log(`  ${dim('mining   ')} ${active ? green('aktif') : yellow('berhenti')} ${dim('· sisa ' + h + 'j ' + m + 'm')}`);
    if (startKey) console.log(`  ${dim('mulai    ')} ${new Date(doc[startKey]).toISOString().slice(0, 16).replace('T', ' ')}`);
    console.log(`  ${dim('berakhir ')} ${end.toISOString().slice(0, 16).replace('T', ' ')}`);
  } else {
    console.log(`  ${dim('mining   ')} ${dim('field sesi tidak ditemukan')}`);
  }
  const claimKey = pickField(doc, F.lastClaimTime);
  const earnedKey = pickField(doc, F.totalEarned);
  if (claimKey) {
    const last = doc[claimKey] ? new Date(doc[claimKey]) : null;
    const ok2 = last && !Number.isNaN(last.getTime());
    const elapsed = ok2 ? (Date.now() - last.getTime()) / 3.6e6 : null;
    const due = elapsed !== null && elapsed >= 6;
    if (elapsed !== null) {
      const accrued = Math.min(Math.floor((elapsed * 3600) / 600), 36);
      console.log(`  ${dim('sesi     ')} ${accrued}/36 PTS ${dim('(' + elapsed.toFixed(1) + ' jam' + (elapsed >= 6 ? ', penuh — siap klaim' : ')') )}`);
    }
    console.log(`  ${dim('klaim    ')} ${ok2 ? last.toISOString().slice(0, 16).replace('T', ' ') : '-'} ${elapsed !== null ? dim(`(${elapsed.toFixed(1)} jam lalu)`) : ''} ${due ? green('· bisa diklaim') : dim('· belum 6 jam')}`);
  }
  if (earnedKey) console.log(`  ${dim('total    ')} ${bold(num(doc[earnedKey]))} PTS ${dim('(seumur akun)')}`);

  if (streakKey || checkinKey) {
    const last = checkinKey ? new Date(doc[checkinKey]) : null;
    const today = new Date().toISOString().slice(0, 10);
    const done = last && !Number.isNaN(last.getTime()) && last.toISOString().slice(0, 10) === today;
    console.log(`  ${dim('check-in ')} ${done ? green('sudah hari ini') : yellow('belum hari ini')}${streakKey ? dim(' · streak ' + (doc[streakKey] ?? 0)) : ''}`);
  }
}


// ───────────────────────────────────── multi-akun: auto ─────────────────────────────────────
async function runAutoAll() {
  const labels = Object.keys(loadDb().accounts);
  if (!labels.length) return warn('belum ada akun — jalankan: node binox.js login --account nama');
  console.log(dim(`mode auto multi-akun · ${labels.length} akun · jeda antar akun ${Math.round(PACE.min / 1000)}–${Math.round(PACE.max / 1000)}s`));

  let round = 0;
  for (;;) {
    round += 1;
    let waitSec = 6 * 3600;

    for (const label of labels) {
      CURRENT_LABEL = label;
      console.log('');
      console.log(`${bold('@' + label)}`);

      try {
        const { path: p, doc } = await userDocPath();
        if (p) {
          const balKey = pickField(doc, F.points);
          const claimKey = pickField(doc, F.lastClaimTime);
          console.log(`  ${dim('saldo ')} ${bold(num(doc[balKey] ?? 0))} PTS${claimKey ? dim(' · klaim ' + new Date(doc[claimKey]).toISOString().slice(5, 16).replace('T', ' ')) : ''}`);
        }

        const rc = await callFn(FN.claim, {});
        if (rc.status === 200) {
          ok(`klaim OK · ${JSON.stringify(rc.json?.result ?? rc.json).slice(0, 90)}`);
          const rs = await callFn(FN.start, {});
          if (rs.status === 200) ok('sesi baru dimulai');
          else if (rs.status === 409) info('sesi sudah aktif');
          else warn(`start gagal (${rs.status})`);
          waitSec = Math.min(waitSec, 6 * 3600);
        } else {
          const msg = String(rc.json?.error?.message || rc.text || '');
          const left = remainingSeconds(msg);
          if (left !== null) {
            info(`sisa ${Math.floor(left / 3600)}j ${Math.round((left % 3600) / 60)}m`);
            waitSec = Math.min(waitSec, left);
          } else if (/no (active )?session/i.test(msg)) {
            info('belum ada sesi — memulai');
            const rs = await callFn(FN.start, {});
            if (rs.status === 200) ok('sesi dimulai');
            else warn(`start gagal (${rs.status})`);
            waitSec = Math.min(waitSec, 6 * 3600);
          } else {
            warn(`klaim gagal (${rc.status}) · ${msg.slice(0, 100)}`);
            waitSec = Math.min(waitSec, 15 * 60);
          }
        }
      } catch (e) {
        warn(`${label}: ${e.message}`);
      }

      await humanPause(2); // jarak antar akun, bukan beruntun
    }

    CURRENT_LABEL = '';
    if (ENV.MAX_ROUNDS && round >= ENV.MAX_ROUNDS) break;

    const w = Math.min(waitSec, 6 * 3600) + claimJitterSec();
    console.log('');
    console.log(dim(`tidur ${Math.floor(w / 3600)}j ${Math.round((w % 3600) / 60)}m (jitter ${claimJitterSec()}s)…`));
    await sleep(w * 1000);
  }
}

// ───────────────────────────────────── commands ─────────────────────────────────────
const cmds = {
  async login() {
    const rl = readline.createInterface({ input: process.stdin, terminal: !!process.stdin.isTTY });
    const it = rl[Symbol.asyncIterator]();
    const ask = async (q) => { process.stdout.write(q); const { value, done } = await it.next(); if (done) throw new Error('input berakhir'); return String(value || '').trim(); };
    try {
      const email = ENV.EMAIL || (await ask('email    : '));
      const password = ENV.PASSWORD || (await ask('password : '));
      if (!email || !password) return warn('email/password kosong');

      const label = accountLabel();
      info(`login ke Firebase · akun "${label}"`);
      const res = await signIn(email, password);
      setAccount(label, {
        email,
        uid: res.localId,
        idToken: res.idToken,
        refreshToken: res.refreshToken,
        expiresAt: Date.now() + Number(res.expiresIn || 3600) * 1000,
      });
      TOKENS.set(label, res.idToken);
      ok(`login berhasil · uid ${res.localId} · label "${label}"`);
      console.log('');
      const { path: p, doc } = await userDocPath();
      if (p) renderState(p, doc);
      else warn('dokumen user tidak ditemukan — jalankan: node binox.js discover');
      console.log('');
      printEnv();
    } finally { rl.close(); }
  },

  async me() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan — coba: node binox.js discover');
    if (JSON_OUT) return console.log(JSON.stringify(doc, null, 2));
    console.log('');
    renderState(p, doc);
    console.log('');
    const rows = Object.entries(doc).filter(([, v]) => typeof v !== 'object').slice(0, 24).map(([k, v]) => [k, String(v).slice(0, 40)]);
    if (rows.length) table(['FIELD', 'NILAI'], rows, ['l', 'l']);
  },

  async discover() {
    const st = loadState();
    const uid = ENV.UID || st.uid;
    console.log('');
    info(`uid ${uid || '(belum login)'}`);
    const candidates = [`users/${uid}`, `user/${uid}`, `profiles/${uid}`, `accounts/${uid}`, `mining/${uid}`, `points/${uid}`, `balances/${uid}`];
    for (const c of candidates) {
      const r = await getDoc(c);
      const status = r.doc ? green('ADA') : r.denied ? yellow('ditolak rules') : r.missing ? dim('kosong') : red(r.error || '?');
      console.log(`  ${status.padEnd(18)} ${c}`);
      if (r.doc) {
        const keys = Object.keys(r.doc);
        console.log(dim(`      ${keys.length} field: ${keys.join(', ')}`));
        // tampilkan juga tipe nilai untuk field yang mirip waktu/angka
        for (const k of keys) {
          const v = r.doc[k];
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            console.log(dim(`      ↳ ${k} (map): ${Object.keys(v).join(', ')}`));
          }
        }
      }
    }

    // subkoleksi: users/{uid}/<sub>
    const subs = ['mining', 'sessions', 'claims', 'rewards', 'streak', 'game', 'games', 'tasks', 'transactions', 'referrals'];
    console.log('');
    info('subkoleksi users/{uid}/…');
    for (const sub of subs) {
      const r = await getDoc(`users/${uid}/${sub}`).catch(() => null);
      const listed = await http(`${FS_ROOT}/users/${uid}/${sub}?pageSize=5`, {
        headers: { authorization: `Bearer ${await ensureToken()}` },
      });
      const n = listed.json?.documents?.length;
      const status = listed.status === 200 ? green(`ADA (${n ?? 0} dok)`) : listed.status === 403 ? dim('ditolak') : dim(String(listed.status));
      console.log(`  ${status.padEnd(18)} users/${uid}/${sub}`);
    }
  },

  async state() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');
    if (JSON_OUT) return console.log(JSON.stringify(doc, null, 2));
    console.log('');
    renderState(p, doc);
  },

  async mine() {
    const action = posArgs()[1] || 'status';

    // mulai sesi: tidak perlu field apa pun — server yang mengurus
    if (action === 'start') {
      if (!process.argv.includes('--confirm')) {
        console.log('');
        info(`akan memanggil Cloud Function ${FN.start}`);
        console.log(dim('  server memulai sesi 6 jam · script tidak menulis apa pun ke Firestore'));
        console.log(dim('  tambahkan --confirm untuk mengirim'));
        return;
      }
      const r = await callFn(FN.start, {});
      if (r.status === 200) {
        const res = r.json?.result ?? r.json;
        ok(`${FN.start} OK · ${JSON.stringify(res).slice(0, 140)}`);
        info('sesi berjalan 6 jam · maksimal 36 poin');
        return;
      }
      const msg = r.json?.error?.message || r.json?.error?.status || r.text.slice(0, 160);
      if (r.status === 409) {
        ok('sesi mining sudah aktif — tidak perlu start lagi');
        console.log(dim('  tunggu 6 jam, lalu: node binox.js claim --confirm'));
        return;
      }
      fail(`${FN.start} gagal (${r.status}) · ${msg}`);
      if (r.status === 403) console.log(dim('  403 → fungsi mewajibkan App Check / attestation perangkat'));
      return;
    }

    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');

    if (action === 'stop') {
      const endKey = pickField(doc, F.endAt);
      if (!endKey) {
        console.log('');
        warn('tidak ada field sesi yang bisa dihentikan dari klien');
        console.log(dim('  sesi 6 jam berjalan sampai habis; klaim lewat: node binox.js claim --confirm'));
        return;
      }
      if (!process.argv.includes('--confirm')) return warn('akan menghentikan sesi · tambahkan --confirm');
      const r = await patchDoc(p, { [endKey]: new Date() });
      if (r.denied) return fail('ditolak Firestore rules');
      if (r.error) return fail(`gagal: ${r.error}`);
      return ok('sesi dihentikan');
    }

    console.log('');
    renderState(p, doc);
  },

  async checkin() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');
    const checkinKey = pickField(doc, F.lastCheckIn);
    const streakKey = pickField(doc, F.streak);
    if (!checkinKey) return warn('field check-in tidak dikenali — kirim: node binox.js me --json');

    const last = doc[checkinKey] ? new Date(doc[checkinKey]) : null;
    const today = new Date().toISOString().slice(0, 10);
    if (last && !Number.isNaN(last.getTime()) && last.toISOString().slice(0, 10) === today && !process.argv.includes('--force')) {
      return ok(`check-in hari ini sudah · streak ${doc[streakKey] ?? '-'}`);
    }

    const patch = { [checkinKey]: new Date() };
    if (streakKey) patch[streakKey] = Number(doc[streakKey] || 0) + 1;

    if (!process.argv.includes('--confirm')) {
      console.log('');
      warn('akan menulis: ' + Object.keys(patch).join(', '));
      console.log(dim('  tambahkan --confirm untuk mengirim'));
      return;
    }
    const r = await patchDoc(p, patch);
    if (r.denied) return fail('ditolak Firestore rules — check-in mungkin dihitung server (Cloud Function)');
    if (r.error) return fail(`gagal: ${r.error}`);
    ok(`check-in terkirim · streak ${patch[streakKey] ?? '-'}`);
  },

  async claim() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');
    const claimKey = pickField(doc, F.lastClaimTime);
    const balKey = pickField(doc, F.points);
    const earnedKey = pickField(doc, F.totalEarned);
    if (!claimKey || !balKey) return warn('field klaim/saldo tidak dikenali');

    const last = doc[claimKey] ? new Date(doc[claimKey]) : null;
    const elapsedH = last && !Number.isNaN(last.getTime()) ? (Date.now() - last.getTime()) / 3.6e6 : 0;
    const balance = Number(doc[balKey] || 0);

    console.log('');
    console.log(`  ${dim('saldo    ')} ${bold(num(balance))} PTS`);
    console.log(`  ${dim('klaim    ')} ${last ? last.toISOString().slice(0, 16).replace('T', ' ') : '-'} ${dim('(' + elapsedH.toFixed(2) + ' jam lalu)')}`);

    const elapsedSec = elapsedH * 3600;
    const raw = Math.floor(elapsedSec / ENV.CLAIM_SPP);
    const gain = Math.min(raw, ENV.CLAIM_MAX_POINTS);
    const capH = (ENV.CLAIM_MAX_POINTS * ENV.CLAIM_SPP) / 3600;
    console.log(`  ${dim('rate     ')} 1 poin / ${ENV.CLAIM_SPP / 60} menit ${dim('· sesi ' + capH.toFixed(0) + ' jam · maks ' + ENV.CLAIM_MAX_POINTS + ' pts')}`);
    console.log(`  ${dim('perolehan')} ${bold('+' + num(gain))} PTS ${dim('(' + Math.round(elapsedSec / 60) + ' menit' + (raw > gain ? ', kena cap' : '') + ')')}`);

    if (elapsedH < capH) {
      console.log('');
      info(`perkiraan lokal ${gain}/${ENV.CLAIM_MAX_POINTS} PTS · ${(capH - elapsedH).toFixed(1)} jam lagi`);
      console.log(dim('  hanya perkiraan dari lastClaimTime — server yang menentukan'));
    }

    if (!process.argv.includes('--confirm')) {
      console.log('');
      info(`akan memanggil Cloud Function ${FN.claim}`);
      console.log(dim('  poin dihitung & ditambahkan server · script tidak menulis saldo'));
      console.log(dim('  tambahkan --confirm untuk mengirim'));
      return;
    }
    const r = await callFn(FN.claim, {});
    if (r.status === 200) {
      const res = r.json?.result ?? r.json;
      ok(`${FN.claim} OK · ${JSON.stringify(res).slice(0, 140)}`);
      console.log(dim('  cek saldo: node binox.js me'));
      return;
    }
    const msg = r.json?.error?.message || r.json?.error?.status || r.text.slice(0, 140);
    const left = remainingSeconds(msg);
    if (left !== null) {
      const h = Math.floor(left / 3600), m2 = Math.round((left % 3600) / 60);
      warn(`sesi belum penuh · sisa ${h}j ${m2}m (server: ${msg.trim()})`);
      console.log(dim('  klaim tersedia otomatis lewat: node binox.js auto'));
      return;
    }
    if (/no (active )?session|not (finished|complete)|nothing to claim|already claimed/i.test(String(msg))) {
      warn(`belum bisa klaim · ${msg}`);
      return;
    }
    fail(`${FN.claim} gagal (${r.status}) · ${msg}`);
  },

  async watch() {
    const everyMin = Number(process.env.WATCH_MIN || 10);
    console.log(dim(`mode pantau · cek tiap ${everyMin} menit · Ctrl+C untuk berhenti`));
    for (;;) {
      const { path: p, doc } = await userDocPath().catch(() => ({ path: null }));
      if (!p) { warn('dokumen user tidak ditemukan'); return; }
      const claimKey = pickField(doc, F.lastClaimTime);
      const balKey = pickField(doc, F.points);
      const last = claimKey && doc[claimKey] ? new Date(doc[claimKey]) : null;
      const elapsedH = last ? (Date.now() - last.getTime()) / 3.6e6 : 0;
      const accrued = Math.min(Math.floor((elapsedH * 3600) / ENV.CLAIM_SPP), ENV.CLAIM_MAX_POINTS);
      const capH = (ENV.CLAIM_MAX_POINTS * ENV.CLAIM_SPP) / 3600;
      const left = Math.max(0, capH - elapsedH);
      const ts = new Date().toISOString().slice(11, 19);

      const bar = '█'.repeat(Math.round((accrued / ENV.CLAIM_MAX_POINTS) * 20)).padEnd(20, dim('░'));
      console.log(`${dim(ts)} ${bar} ${bold(accrued + '/' + ENV.CLAIM_MAX_POINTS)} PTS ${dim('· saldo ' + num(doc[balKey] ?? 0))}`);
      if (left <= 0) ok('sesi penuh — buka app untuk klaim, lalu START MINING lagi');
      else console.log(dim(`  penuh dalam ${Math.floor(left)}j ${Math.round((left % 1) * 60)}m`));
      await sleep(everyMin * 60_000);
    }
  },

  async writecheck() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');
    const claimKey = pickField(doc, F.lastClaimTime);
    if (!claimKey) return warn('butuh field klaim untuk uji tulis');
    const current = doc[claimKey];
    console.log('');
    info(`uji tulis ke ${p} (nilai sama, tidak mengubah data)`);
    console.log(dim(`  ${claimKey} = ${current}`));
    const r = await patchDoc(p, { [claimKey]: current });
    if (r.denied) {
      fail('rules MENOLAK tulis dari klien');
      console.log(dim('  artinya klaim/check-in hanya bisa lewat aplikasi (server-side)'));
    } else if (r.error) {
      fail(`gagal: ${r.error}`);
    } else {
      ok('rules MENGIZINKAN tulis ke dokumen ini');
      console.log(dim('  hati-hati: jangan pernah menulis balance/totalEarned — itu memalsukan poin'));
    }
  },

  async fn() {
    const name = posArgs()[1];
    if (!name) {
      console.log('');
      console.log(`${bold('fn')} <nama> [--data '<json>']`);
      console.log(dim('  contoh: node binox.js fn claimReward --data \'{}\''));
      console.log(dim('  terverifikasi ada: startMining, claimMining'));
      process.exitCode = 1;
      return;
    }
    const di = process.argv.indexOf('--data');
    let data = {};
    if (di > -1) {
      try { data = JSON.parse(process.argv[di + 1] || '{}'); } catch { return warn('--data bukan JSON valid'); }
    }
    info(`POST ${ENV.FN_REGION}-${ENV.PROJECT}/${name}`);
    const r = await callFn(name, data);
    if (JSON_OUT) return console.log(JSON.stringify(r, null, 2));
    if (r.status === 200) {
      ok(`respons 200`);
      console.log(JSON.stringify(r.json, null, 2).slice(0, 900));
    } else {
      const msg = r.json?.error?.message || r.json?.error?.status || r.text.slice(0, 200);
      warn(`status ${r.status} · ${msg}`);
      if (r.status === 404) console.log(dim('  nama fungsi atau region salah — kandidat: startMining, claimReward, setMining'));
      if (r.status === 401) console.log(dim('  token kedaluwarsa — jalankan login ulang'));
      if (/not found/i.test(String(msg))) console.log(dim('  fungsi tidak ada di region ini (coba FN_REGION=europe-west1 / asia-southeast1)'));
    }
  },

  async account() {
    const action = posArgs()[1] || 'list';
    const db = loadDb();
    const labels = Object.keys(db.accounts);

    if (action === 'list' || !action) {
      if (!labels.length) return warn('belum ada akun — jalankan: node binox.js login --account nama');
      console.log('');
      table(['LABEL', 'EMAIL', 'UID', 'TOKEN', 'AKTIF'], labels.map((l) => {
        const a = db.accounts[l];
        const left = a.expiresAt ? Math.max(0, Math.round((a.expiresAt - Date.now()) / 60000)) : 0;
        return [
          l,
          a.email || '-',
          String(a.uid || '-').slice(0, 10),
          a.refreshToken ? ('ok ' + left + 'm') : 'kosong',
          l === db.active ? green('ya') : dim('-'),
        ];
      }), ['l', 'l', 'l', 'l', 'l']);
      return;
    }

    if (action === 'use') {
      const label = posArgs()[2];
      if (!label || !db.accounts[label]) return warn(`akun "${label}" tidak ada`);
      saveDb({ ...db, active: label });
      return ok(`akun aktif → ${label}`);
    }

    if (action === 'remove') {
      const label = posArgs()[2];
      if (!label || !db.accounts[label]) return warn(`akun "${label}" tidak ada`);
      delete db.accounts[label];
      if (db.active === label) db.active = Object.keys(db.accounts)[0] || 'main';
      saveDb(db);
      TOKENS.delete(label);
      return ok(`akun "${label}" dihapus`);
    }

    if (action === 'add') {
      const label = posArgs()[2];
      if (!label) return warn('contoh: node binox.js account add akun2');
      process.argv.push('--account', label);
      CURRENT_LABEL = label;
      return cmds.login();
    }

    warn('perintah: account list | add <label> | use <label> | remove <label>');
  },

  async snapshot() {
    const { path: p, doc } = await userDocPath();
    if (!p) return warn('dokumen user tidak ditemukan');
    const snapPath = path.join(BASE_DIR, '.binox-snap.json');
    const diff = process.argv.includes('--diff');

    if (!diff) {
      fs.writeFileSync(snapPath, JSON.stringify(doc, null, 2), { mode: 0o600 });
      return ok(`snapshot disimpan (${Object.keys(doc).length} field)`);
    }

    let old = {};
    try { old = JSON.parse(fs.readFileSync(snapPath, 'utf8')); } catch {
      return warn('belum ada snapshot — jalankan: node binox.js snapshot');
    }
    const added = Object.keys(doc).filter((k) => !(k in old));
    const removed = Object.keys(old).filter((k) => !(k in doc));
    const changed = Object.keys(doc).filter((k) => k in old && JSON.stringify(doc[k]) !== JSON.stringify(old[k]));

    console.log('');
    if (added.length) {
      ok(`${added.length} field BARU:`);
      for (const k of added) console.log(`   + ${k} = ${JSON.stringify(doc[k]).slice(0, 60)}`);
    }
    if (removed.length) console.log(yellow(`  - ${removed.length} field hilang: ${removed.join(', ')}`));
    if (changed.length) {
      info(`${changed.length} field berubah:`);
      for (const k of changed) console.log(`   ~ ${k}: ${JSON.stringify(old[k]).slice(0, 30)} → ${JSON.stringify(doc[k]).slice(0, 30)}`);
    }
    if (!added.length && !removed.length && !changed.length) info('tidak ada perubahan');
  },

  async tasks() {
    const token = await ensureToken();
    const r = await http(`${FS_ROOT}/tasks?pageSize=30`, { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 403) return fail('koleksi tasks ditolak rules');
    if (r.status !== 200) return fail(`gagal: ${r.json?.error?.message || r.status}`);
    const docs = (r.json?.documents || []).map((d) => ({ id: d.name.split('/').pop(), ...fsToObj(d) }));
    if (!docs.length) return info('tidak ada task');
    if (JSON_OUT) return console.log(JSON.stringify(docs, null, 2));
    table(['ID', 'JUDUL', 'REWARD', 'STATUS'], docs.slice(0, 20).map((t) => [
      String(t.id).slice(0, 10),
      String(t.title || t.name || '-').slice(0, 28),
      String(t.reward ?? t.points ?? '-'),
      String(t.status || (t.active === false ? 'nonaktif' : 'aktif')).slice(0, 10),
    ]), ['l', 'l', 'r', 'l']);
  },

  async game() {
    console.log('');
    warn('mini-game belum bisa dijalankan dari script');
    console.log(dim('  Di bundle ada elemen dadu + "3 lives", tapi aturan mainnya'));
    console.log(dim('  kemungkinan dihitung server (Cloud Function), bukan ditulis klien.'));
    console.log(dim('  Kirim: node binox.js game --probe'));
    if (process.argv.includes('--probe')) {
      const token = await ensureToken();
      for (const c of ['game', 'games', 'minigame', 'dice', 'spins']) {
        const r = await http(`${FS_ROOT}/${c}?pageSize=5`, { headers: { authorization: `Bearer ${token}` } });
        const status = r.status === 200 ? green('ADA') : r.status === 403 ? yellow('ditolak') : dim(String(r.status));
        console.log(`  ${status.padEnd(16)} ${c}`);
      }
    }
  },

  async auto() {
    if (process.argv.includes('--all')) return runAutoAll();
    console.log(dim('mode auto · jadwal mengikuti server (klaim → start → tunggu sisa sesi)'));
    let round = 0;
    for (;;) {
      round += 1;
      try {
        const { path: p, doc } = await userDocPath();
        if (p) {
          const balKey = pickField(doc, F.points);
          const claimKey = pickField(doc, F.lastClaimTime);
          console.log('');
          console.log(`  ${dim('saldo ')} ${bold(num(doc[balKey] ?? 0))} PTS ${claimKey ? dim('· klaim terakhir ' + new Date(doc[claimKey]).toISOString().slice(0, 16).replace('T', ' ')) : ''}`);
        }

        // 1) coba klaim
        const rc = await callFn(FN.claim, {});
        let waitSec = null;

        if (rc.status === 200) {
          const res = rc.json?.result ?? rc.json;
          ok(`klaim OK · ${JSON.stringify(res).slice(0, 120)}`);

          // 2) langsung mulai sesi berikutnya
          const rs = await callFn(FN.start, {});
          if (rs.status === 200) ok('sesi baru dimulai');
          else if (rs.status === 409) info('sesi sudah aktif');
          else warn(`start gagal (${rs.status})`);

          waitSec = 6 * 3600 + 60;
        } else {
          const msg = String(rc.json?.error?.message || rc.text || '');
          const left = remainingSeconds(msg);

          if (left !== null) {
            const h = Math.floor(left / 3600), m2 = Math.round((left % 3600) / 60);
            info(`sesi berjalan · sisa ${h}j ${m2}m → klaim otomatis saat penuh`);
            waitSec = left + 45;
          } else if (/no (active )?session|no session/i.test(msg)) {
            info('tidak ada sesi aktif — memulai sesi baru');
            const rs = await callFn(FN.start, {});
            if (rs.status === 200) ok('sesi dimulai');
            else warn(`start gagal (${rs.status}) · ${JSON.stringify(rs.json?.error || rs.text).slice(0, 100)}`);
            waitSec = 6 * 3600 + 60;
          } else {
            warn(`klaim gagal (${rc.status}) · ${msg.slice(0, 120)}`);
            waitSec = 15 * 60;
          }
        }

        if (ENV.MAX_ROUNDS && round >= ENV.MAX_ROUNDS) break;
        const w = Math.min(waitSec, 6 * 3600 + 120);
        console.log(dim(`tidur ${Math.floor(w / 3600)}j ${Math.round((w % 3600) / 60)}m…`));
        await sleep(w * 1000);
      } catch (e) {
        warn(`putaran ${round}: ${e.message}`);
        if (/belum login|401|refresh/i.test(e.message)) break;
        await sleep(5 * 60_000);
      }
    }
  },

  async debug() {
    const st = loadState();
    console.log(`${dim('project  ')} ${ENV.PROJECT}`);
    console.log(`${dim('api key  ')} ${ENV.API_KEY.slice(0, 12)}…`);
    console.log(`${dim('email    ')} ${st.email || ENV.EMAIL || dim('belum')}`);
    console.log(`${dim('uid      ')} ${st.uid || ENV.UID || red('belum login')}`);
    console.log(`${dim('token    ')} ${st.idToken ? dim('ada · ' + Math.max(0, Math.round((st.expiresAt - Date.now()) / 60000)) + ' menit') : red('kosong')}`);
    try {
      const r = await http(`https://identitytoolkit.googleapis.com/v1/projects?key=${ENV.API_KEY}`);
      ok(`endpoint Firebase terjangkau (http ${r.status})`);
    } catch (e) {
      fail(`tidak bisa menjangkau Firebase: ${e.message}`);
    }
    if (st.idToken) {
      try {
        const { path: p } = await userDocPath();
        if (p) ok(`dokumen user terbaca: ${p}`);
        else warn('dokumen user tidak ketemu — jalankan discover');
      } catch (e) { warn(e.message); }
    }
  },
};

function printEnv() {
  const st = loadState();
  console.log(bold('siap tempel ke .env'));
  console.log(dim('─'.repeat(46)));
  if (st.email) console.log(`EMAIL=${st.email}`);
  if (st.uid) console.log(`UID=${st.uid}`);
  console.log('PASSWORD=          # simpan sendiri, atau isi supaya auto-login');
  console.log(dim('─'.repeat(46)));
}

function posArgs() { return process.argv.slice(2).filter((a) => !a.startsWith('-')); }

// ───────────────────────────────────── main ─────────────────────────────────────
async function main() {
  const argv = posArgs();
  const cmd = argv[0] || 'state';
  banner();
  const fn = cmds[cmd];
  if (!fn) {
    console.log(`${bold('binox.js')} ${dim('v' + VERSION)}`);
    console.log('');
    table(['PERINTAH', 'KETERANGAN'], [
      ['login [--account X]', 'email + password Firebase (per akun)'],
      ['account list|add|use|remove', 'kelola banyak akun'],
      ['me', 'dokumen user (poin, mining, check-in)'],
      ['discover', 'cari path dokumen & koleksi yang bisa dibaca'],
      ['state', 'ringkas: poin · sesi mining · check-in'],
      ['mine start|stop --confirm', 'atur sesi mining'],
      ['claim [--confirm]', 'klaim lewat Cloud Function (server yang menghitung)'],
      ['watch', 'pantau progres sesi + pengingat klaim'],
      ['writecheck', 'uji apakah rules mengizinkan tulis (nilai sama)'],
      ['checkin [--confirm]', 'check-in harian + streak'],
      ['snapshot [--diff]', 'rekam dokumen, lalu bandingkan untuk melihat field baru'],
      ['tasks', 'daftar task dari Firestore'],
      ['fn <nama> [--data]', 'panggil callable Cloud Function'],
      ['game [--probe]', 'status mini-game'],
      ['auto [--all]', 'klaim+start otomatis; --all untuk semua akun'],
      ['debug', 'tes Firebase, token, dan akses dokumen'],
    ], ['l', 'l']);
    console.log(`\n${dim('contoh:')} node binox.js login`);
    process.exitCode = 1;
    return;
  }
  await fn();
}

main().catch((e) => {
  fail(e.message);
  if (/EMAIL_NOT_FOUND|INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD/i.test(e.message)) {
    console.log(dim('  email atau password salah — periksa .env'));
  }
  if (/belum login|refresh/i.test(e.message)) console.log(dim('  jalankan: node binox.js login'));
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
