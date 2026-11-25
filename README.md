# Market Check — Indikator Kondisi Market DLMM Meteora

Mengukur berapa pool DLMM yang lolos filter discovery bot Meridian, lalu
mengklasifikasikan market: **sepi / normal / ramai** — beserta
**rekomendasi filter**. Berjalan **harian + mingguan**, laporan dikirim ke
Telegram (bot terpisah) dan disimpan ke repo sebagai riwayat.

## Dua mode

| Mode | Jadwal | Isi |
|---|---|---|
| **Harian** | Tiap hari 08:00 WIB | Snapshot hari ini: kondisi + hitungan + rekomendasi hari ini + perbandingan vs kemarin |
| **Mingguan** | Minggu 09:00 WIB | Tren 7 hari terakhir + **rekomendasi filter minggu ini** |

## Yang diukur — dan yang TIDAK

**Diukur (data live, Meteora Pool Discovery API — endpoint dan filter yang
sama dengan bot, `tools/screening.js` / `discoverPools`):**

| Level | Ambang | Arti |
|---|---|---|
| Ketat | vol ≥ 5000, rasio fee ≥ 0.3 | Ambang bot sekarang |
| Longgar | vol ≥ 2000, rasio fee ≥ 0.1 | Kalau mau dilonggarkan |
| Cuma longgar vol | vol ≥ 2000 | Tuas mana yang mengikat |
| Cuma longgar rasio | rasio ≥ 0.1 | Tuas mana yang mengikat |

**Klasifikasi kondisi** (berdasar jumlah pool yang lolos filter **ketat**):

- **Sepi** — 0–2 pool. Bot kelaparan kandidat.
- **Normal** — 3–7 pool. Cukup pilihan.
- **Ramai** — 8+ pool. Banyak pilihan.

**Rekomendasi filter:**

- **Harian:** berdasar hari ini saja. Ini snapshot — **bukan
  perintah ubah config**. Kalau hari ini sepi, teksnya bilang
  pertimbangkan longgarkan, tapi ingatkan untuk memakai rekomendasi
  mingguan sebagai keputusan.
- **Mingguan:** berdasar tren 7 hari terakhir. **LONGGARKAN** (ke minVolume
  2000 + rasio fee 0.1) hanya kalau mayoritas hari dalam seminggu terakhir
  sepi (≥ 4 dari 7 hari). Selain itu **PERTAHANKAN**. Keputusan tetap di
  tangan kamu — jangan longgarkan gerbang keamanan
  (wash/rugpull/top-10/bot-holder).

**TIDAK diukur / TIDAK dijanjikan:**

- Bukan sinyal profit. Ini indikator kondisi, bukan prediksi.
- Hitungannya level discovery — sebelum screening mendalam bot (GMGN,
  narasi Jupiter, smart wallet, gerbang kandidat tunggal). Jumlah akhir
  kandidat bot bisa lebih kecil.
- Tidak mengukur ranging vs trending (butuh riwayat harga — fitur terpisah).
- Tidak mengubah config bot dan tidak trading. Skrip ini cuma mengukur
  dan melapor.

**Alert:**

- **Kondisi berubah (harian):** kalau kondisi hari ini beda dari kemarin,
  laporan harian + pesan Telegram menandai `PERHATIAN: Kondisi berubah:
  normal -> sepi.` (atau sebaliknya). Kalau kondisinya sama, tidak ada
  alert.
- **Gagal (harian + mingguan):** kalau pengecekan sendiri gagal (misal API
  Meteora down), bot Telegram mengirim pesan singkat `Cek market GAGAL
  ...` supaya kegagalan tidak diam-diam. Kalau token belum diisi, tidak
  ada yang dikirim — kegagalan tetap terlihat dari workflow yang merah di
  tab Actions. (Kalau pengiriman laporan yang gagal, alert ini tidak
  dikirim — kanalnya sendiri yang bermasalah.)

## Cara kerja

1. GitHub Actions jalan terjadwal (harian 08:00 WIB + mingguan Minggu
   09:00 WIB) atau manual dari tab Actions → Run workflow.
2. `regime-check.mjs` memanggil Meteora Pool Discovery API (publik, tanpa
   key) 4 kali — satu per level ambang — dan membaca `total` dari respons.
3. Laporan ditulis ke `regime-report.md` + `regime-state.json` (histori
   30 run terakhir, untuk tren mingguan) dan di-commit ke repo.
4. Kalau `REGIME_BOT_TOKEN` + `REGIME_CHAT_ID` diisi (Secrets), laporan
   ringkas dikirim ke Telegram. Kalau belum diisi, Telegram dilewati dan
   workflow tetap sukses — jadi bisa dites dulu tanpa Telegram.

## Setup (sekali saja)

### 1. Buat repo GitHub

- Buat repo baru (publik atau privat — kodenya tidak berisi rahasia).
- Upload file-file ini (jaga struktur folder `.github`):
  `regime-check.mjs`, `README.md`,
  `.github/workflows/regime-check-daily.yml`,
  `.github/workflows/regime-check-weekly.yml`.
- Kalau kamu pasang v1 sebelumnya (satu file `regime-check.yml`), hapus
  file lama itu — diganti dua file di atas.

### 2. Buat bot Telegram terpisah (opsional — kalau mau laporan ke Telegram)

- Di Telegram, chat `@BotFather` → `/newbot` → beri nama + username →
  simpan token yang diberikan.
- Chat bot barumu sekali (kirim pesan apa saja, misal `halo`).
- Ambil chat ID: buka di browser (ganti `<TOKEN>` dengan tokenmu):
  `https://api.telegram.org/bot<TOKEN>/getUpdates`
  Cari `"chat":{"id": ...}` pada pesan yang kamu kirim — itulah chat ID.
- **Jangan bagikan token ke siapa pun, termasuk ke asisten AI.** Token
  hanya dimasukkan ke GitHub Secrets di langkah 3.

### 3. Isi Secrets di repo

Repo → Settings → Secrets and variables → Actions → New repository secret:

- `REGIME_BOT_TOKEN` — token bot dari BotFather.
- `REGIME_CHAT_ID` — chat ID dari langkah 2.

### 4. Tes

Repo → Actions → Market check — daily (atau weekly) → Run workflow →
Run workflow. Tunggu selesai, lalu cek: laporan muncul di
`regime-report.md`, dan (kalau Secrets diisi) pesan masuk ke Telegram.

## Ubah frekuensi

Edit file workflow di `.github/workflows/`:

- Harian 08:00 WIB (default): `0 0 * * *` di `regime-check-daily.yml`
- Mingguan Minggu 09:00 WIB (default): `0 1 * * 0` di
  `regime-check-weekly.yml`

(Cron GitHub memakai UTC; WIB = UTC+8. Jadwal bisa telat beberapa menit.)

## Tes lokal (tanpa Telegram)

```sh
node regime-check.mjs                  # mode daily
REGIME_MODE=weekly node regime-check.mjs
```

Cetak laporan ke terminal + tulis `regime-report.md` + `regime-state.json`.
Dengan Telegram:

```sh
REGIME_BOT_TOKEN=... REGIME_CHAT_ID=... node regime-check.mjs
```

Butuh Node 18+ (fetch global). Tanpa dependensi.

Endpoint discovery bisa di-override lewat env (untuk tes / kalau endpoint
pindah): `REGIME_DISCOVERY_BASE=https://... node regime-check.mjs`.

## File

- `regime-check.mjs` — skrip utama (ukur, klasifikasi, rekomendasi harian
  + mingguan, kirim Telegram, tulis laporan + state histori).
- `.github/workflows/regime-check-daily.yml` — jadwal harian.
- `.github/workflows/regime-check-weekly.yml` — jadwal mingguan.
- `regime-report.md` — laporan run terakhir (dibuat otomatis).
- `regime-state.json` — histori 30 run terakhir (dibuat otomatis).

## Kalau ambang bot berubah

Angka di `regime-check.mjs` (bagian `STRICT`, `LOOSE`, `BASE_FILTERS`)
meniru `user-config.json` bot. Kalau config bot diubah, ubah juga angka
di sini supaya laporan tetap mengukur apa yang dilihat bot.
