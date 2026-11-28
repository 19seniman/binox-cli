# binox.js — CLI BINOX CHAIN

BINOX CHAIN (`com.binox.chain`) tidak punya REST API sendiri: seluruh data ada di **Firestore**.
Script ini login lewat **Firebase Auth (email + password)**, lalu membaca/menulis dokumen user
lewat Firestore REST.

```
┌──────────────────────────────────────────────┐
│  B I N O X  chain · pts                      │
│  project  BINOX CHAIN · com.binox.chain      │
│  author   19Seniman                          │
│  build    v1.0.0                             │
└──────────────────────────────────────────────┘
```

## Instalasi

```bash
git clone https://github.com/19seniman/binox-cli.git
cd binox-cli
npm install
nano .env
```

## Login

```bash
node binox.js login
```

Email + password diminta interaktif (atau dari `.env`). Token disimpan di `.binox.json`
(mode 600) dan diperbarui otomatis lewat refresh token.

## Perintah

| Perintah | Fungsi |
|---|---|
| `login` | email + password Firebase |
| `me` | dokumen user (poin, sesi mining, check-in) |
| `discover` | cek path dokumen & koleksi mana yang bisa dibaca |
| `state` | ringkas: poin · sesi mining · check-in |
| `mine start\|stop --confirm` | atur sesi mining |
| `checkin [--confirm]` | check-in harian + streak |
| `tasks` | daftar task dari Firestore |
| `game [--probe]` | status mini-game |
| `auto` | loop: check-in + restart sesi + klaim tiap 6–7 jam |
| `debug` | tes Firebase, token, akses dokumen |

## Cara kerja `auto` (server-driven)

```
coba claimMining
 ├─ 200            → startMining → tidur 6 jam
 ├─ "… 20340s remaining" → tidur 20340s + 45s → ulang
 └─ "no active session"  → startMining → tidur 6 jam
```

Jadwalnya datang dari server, bukan tebakan. Tidak ada penulisan `balance` sama sekali.

## Cara kerja `auto` (lama)

1. Baca dokumen user, tampilkan poin / sesi / check-in
2. Kalau check-in hari ini belum → tulis `lastCheckIn` (+ `streak`)
3. Kalau sesi mining sudah berakhir → tulis `startAt` + `endAt` baru
4. Tidur 6–7 jam (acak) lalu ulangi

Semua penulisan memakai `updateMask` dan **hanya field yang sudah ada** di dokumen
(nama field dideteksi otomatis: `points|pts|balance`, `miningEndsAt|endAt|...`,
`lastCheckIn|checkInAt`, `streak|streakCount`).

## Multi akun

```bash
node binox.js login --account utama      # akun 1
node binox.js login --account kedua      # akun 2
node binox.js account list               # lihat semua
node binox.js account use kedua          # jadikan aktif
node binox.js auto --all                 # jalankan semua akun berurutan
```

Kredensial tersimpan di `accounts.json` (mode 600) — masuk `.gitignore`, tidak pernah ikut push.
`.binox.json` lama otomatis dimigrasi jadi akun `main`.

## Anti-bot

| Pengaman | Nilai |
|---|---|
| Jeda acak sebelum tiap request | `HUMAN_MIN_MS`–`HUMAN_MAX_MS` (default 900–2600 ms) |
| Jitter jadwal klaim | +45 s s/d 180 s, tidak pernah tepat 6 jam |
| Jarak antar akun di `auto --all` | 2× jeda normal (tidak beruntun) |
| Backoff saat gagal | 5–15 menit, bukan retry instan |
| User-Agent | `okhttp/4.12.0` (sama seperti klien Android) |
| Matikan pengaman | `NO_PACING=1` |

## Start & claim lewat Cloud Function

Dua fungsi aplikasi sudah diverifikasi ada (preflight `OPTIONS` → 204):

```
POST https://us-central1-binoxchain.cloudfunctions.net/startMining
POST https://us-central1-binoxchain.cloudfunctions.net/claimMining
Authorization: Bearer <idToken>      body: {"data":{}}
```

```bash
node binox.js mine start --confirm
node binox.js claim --confirm
node binox.js auto
```

Poin sepenuhnya dihitung server. Script **tidak** menulis `balance`/`totalEarned` ke Firestore —
tidak ada angka yang dibuat dari udara.

## Klaim otomatis — butuh satu pengukuran

Firestore rules mengizinkan klien menulis ke `users/{uid}` (dibuktikan `writecheck`), tapi
**script menolak menulis `lastClaimTime` tanpa rumus**. Menulis timestamp saja akan menghanguskan
jatah poin yang sudah terkumpul.

Ukur sekali:

```bash
node binox.js me          # catat balance + lastClaimTime
# klaim di aplikasi
node binox.js me          # catat balance + lastClaimTime baru
```

Isi `CLAIM_RATE` = selisih saldo ÷ selisih jam, lalu:

```bash
node binox.js claim --confirm
node binox.js auto
```

`claim` menghitung `elapsed × CLAIM_RATE`, dibatasi `CLAIM_MAX_HOURS`, lalu menulis
`lastClaimTime`, `balance`, dan `totalEarned` dalam satu PATCH.

## Batasan

- Kalau Firestore rules menolak tulis (mining/check-in dihitung Cloud Function), script
  melaporkan `ditolak Firestore rules` dan berhenti — tidak memaksa.
- Mini-game belum bisa dijalankan: aturan main (dadu, 3 lives) tidak ada di klien.
- Field yang tidak dikenali akan dilaporkan; kirim `node binox.js me --json` untuk menyesuaikan.
