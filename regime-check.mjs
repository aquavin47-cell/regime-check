// regime-check.mjs v2 — Indikator rezim market DLMM Meteora (sepi / normal / ramai).
//
// Dua mode (env REGIME_MODE):
//   daily  — snapshot hari ini: rezim + hitungan + rekomendasi hari ini.
//            Jalan tiap hari 08:00 WIB. Rekomendasi harian BUKAN perintah
//            ubah config — keputusan config memakai rekomendasi mingguan.
//   weekly — rangkuman minggu: tren 7 hari terakhir (dari histori run
//            harian) + rekomendasi filter minggu ini.
//            Jalan tiap Minggu 09:00 WIB.
//
// Mengukur berapa pool yang lolos filter discovery bot Meridian, lalu
// merekomendasikan ambang filter. Dijalankan terjadwal lewat GitHub
// Actions (lihat .github/workflows/regime-check-daily.yml dan
// regime-check-weekly.yml).
//
// BUKAN sinyal profit dan BUKAN perintah trading. Yang diukur hanya:
// "berapa banyak kandidat yang ditawarkan market pada ambang tertentu".
// Bot tetap yang memutuskan deploy/skip lewat LLM + gerbang keamanannya.
//
// Data: Meteora Pool Discovery API (publik, tanpa key) — endpoint dan
// filter yang SAMA dengan yang dipakai bot (tools/screening.js,
// discoverPools, branch experimental):
//   GET https://pool-discovery-api.datapi.meteora.ag/pools
//   ?page_size=5&filter_by=<filter>&timeframe=30m&category=all
// `total` pada respons adalah jumlah pool yang cocok (bukan isi halaman),
// jadi satu panggilan kecil per level ambang sudah cukup untuk menghitung.
//
// Ambang di bawah ini MENIRU user-config.json bot (screenshot 25 Nov 2026).
// Kalau config bot berubah, ubah juga angka di sini supaya laporannya
// tetap mengukur apa yang dilihat bot.
//
// Telegram: dibaca dari env REGIME_BOT_TOKEN + REGIME_CHAT_ID (di GitHub
// Actions diisi dari Secrets). Kalau tidak ada, laporan hanya dicetak
// ke stdout dan file — skrip tetap sukses (exit 0), supaya bisa dites
// tanpa Telegram dan workflow tetap jalan sebelum Secrets diisi.
//
// Node 18+ (fetch global). Tanpa dependensi.
//
// Penggunaan lokal:
//   node regime-check.mjs                      (mode daily)
//   REGIME_MODE=weekly node regime-check.mjs
//   REGIME_BOT_TOKEN=... REGIME_CHAT_ID=... node regime-check.mjs

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Bisa di-override lewat env (untuk tes / kalau endpoint pindah).
const DISCOVERY_BASE = process.env.REGIME_DISCOVERY_BASE || "https://pool-discovery-api.datapi.meteora.ag/pools";
const TIMEFRAME = "30m";
const CATEGORY = "all";
const PAGE_SIZE = 5; // cukup — yang dipakai hanya `total`, bukan isi halaman
const FETCH_TIMEOUT_MS = 20_000;
const HISTORY_MAX = 30; // jumlah entri histori yang disimpan di state

// --- Ambang bot (cermin user-config.json) ---
// Filter dasar yang selalu dipakai bot di discoverPools:
const BASE_FILTERS = [
  "base_token_has_critical_warnings=false",
  "quote_token_has_critical_warnings=false",
  "base_token_has_high_single_ownership=false",
  "pool_type=dlmm",
  "base_token_market_cap>=200000",
  "base_token_market_cap<=10000000",
  "base_token_holders>=500",
  "tvl>=2000",
  "tvl<=150000",
  "dlmm_bin_step>=80",
  "dlmm_bin_step<=125",
  "base_token_organic_score>=60",
  "quote_token_organic_score>=60",
];
// Dua tuas yang diukur (vol dan rasio fee). minTokenFeesSol 30 TIDAK masuk
// discovery — itu gerbang sesudahnya di bot — jadi tidak diukur di sini.
const STRICT = { minVolume: 5000, minFeeActiveTvlRatio: 0.3 };
const LOOSE = { minVolume: 2000, minFeeActiveTvlRatio: 0.1 };

// --- Klasifikasi rezim (berdasar jumlah pool yang lolos filter KETAT) ---
// <3  = sepi  (bot kelaparan kandidat -> pertimbangkan longgarkan)
// 3-7 = normal (cukup pilihan -> pertahankan)
// >=8 = ramai (banyak pilihan -> pertahankan, bot bisa pilih-pilih)
const COLD_MAX = 2;
const HOT_MIN = 8;
// Rekomendasi mingguan memakai tren: longgarkan kalau mayoritas hari
// dalam seminggu terakhir sepi.
const WEEK_COLD_DAYS_MIN = 4;

const STATE_PATH = "regime-state.json";
const REPORT_PATH = "regime-report.md";

function log(msg) {
  console.log(`[regime-check ${new Date().toISOString()}] ${msg}`);
}

function buildFilters(minVolume, minFeeActiveTvlRatio) {
  return [...BASE_FILTERS, `volume>=${minVolume}`, `fee_active_tvl_ratio>=${minFeeActiveTvlRatio}`].join("&&");
}

async function fetchDiscoveryPage(minVolume, minFeeActiveTvlRatio) {
  const url =
    `${DISCOVERY_BASE}?page_size=${PAGE_SIZE}` +
    `&filter_by=${encodeURIComponent(buildFilters(minVolume, minFeeActiveTvlRatio))}` +
    `&timeframe=${TIMEFRAME}&category=${CATEGORY}`;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "regime-check/2.0" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Discovery API ${res.status} ${res.statusText}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      if (attempt === 1) {
        log(`Discovery gagal (percobaan 1): ${error.message} — coba sekali lagi`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastError;
}

// Jumlah pool yang cocok. `total` adalah hitungan penuh dari server;
// kalau tidak ada, jatuh ke isi halaman.
function countFrom(data) {
  const total = Number(data?.total);
  if (Number.isFinite(total)) return total;
  return Array.isArray(data?.data) ? data.data.length : 0;
}

export function classifyRegime(strictCount) {
  if (strictCount <= COLD_MAX) return "sepi";
  if (strictCount >= HOT_MIN) return "ramai";
  return "normal";
}

// Teks alert kalau rezim berubah vs run harian sebelumnya.
// null kalau tidak ada pembanding atau rezimnya sama.
export function regimeChangeText(prevRegime, regime) {
  if (!prevRegime || !regime || prevRegime === regime) return null;
  return `PERHATIAN: Rezim berubah: ${prevRegime} -> ${regime}.`;
}

// Rekomendasi HARIAN — berdasar rezim hari ini saja. Ini snapshot, bukan
// perintah ubah config. Keputusan config memakai rekomendasi mingguan.
export function dailyRecommendation(regime, looseCount) {
  if (regime === "sepi") {
    return {
      action: "longgarkan",
      minVolume: LOOSE.minVolume,
      minFeeActiveTvlRatio: LOOSE.minFeeActiveTvlRatio,
      text:
        `Hari ini SEPI: cuma sedikit pool yang lolos filter ketat. ` +
        `Kalau mau dilonggarkan, levelnya minVolume ${LOOSE.minVolume} + rasio fee ${LOOSE.minFeeActiveTvlRatio} ` +
        `(di level itu ${looseCount} pool lolos). Tapi JANGAN ubah config tiap hari — ` +
        `pakai rekomendasi mingguan untuk keputusan. Jangan longgarkan gerbang keamanan ` +
        `(wash/rugpull/top-10/bot-holder).`,
    };
  }
  if (regime === "ramai") {
    return {
      action: "pertahankan",
      minVolume: STRICT.minVolume,
      minFeeActiveTvlRatio: STRICT.minFeeActiveTvlRatio,
      text: `Hari ini RAMAI: banyak pool lolos filter ketat. Pertahankan ambang sekarang — bot bisa pilih-pilih.`,
    };
  }
  return {
    action: "pertahankan",
    minVolume: STRICT.minVolume,
    minFeeActiveTvlRatio: STRICT.minFeeActiveTvlRatio,
    text: `Hari ini NORMAL: cukup pilihan pada ambang sekarang. Pertahankan minVolume ${STRICT.minVolume} + rasio fee ${STRICT.minFeeActiveTvlRatio}.`,
  };
}

// Ringkasan tren dari entri harian terakhir (maks 7 hari).
export function summarizeWeek(dailyEntries) {
  const days = (dailyEntries || []).filter((e) => e && Number.isFinite(Number(e.strictCount))).slice(-7);
  const strictCounts = days.map((e) => Number(e.strictCount));
  const coldDays = days.filter((e) => e.regime === "sepi").length;
  const normalDays = days.filter((e) => e.regime === "normal").length;
  const hotDays = days.filter((e) => e.regime === "ramai").length;
  const sorted = [...strictCounts].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  const avg = strictCounts.length ? strictCounts.reduce((a, b) => a + b, 0) / strictCounts.length : null;
  return {
    days: days.length,
    coldDays,
    normalDays,
    hotDays,
    medianStrict: median,
    avgStrict: avg == null ? null : Math.round(avg * 10) / 10,
    minStrict: sorted.length ? sorted[0] : null,
    maxStrict: sorted.length ? sorted[sorted.length - 1] : null,
    entries: days,
  };
}

// Rekomendasi MINGGUAN — berdasar tren seminggu, bukan satu hari.
// Longgarkan hanya kalau mayoritas hari dalam seminggu terakhir sepi.
export function weeklyRecommendation(week, todayRegime, looseCount) {
  if (week.days >= 3 && week.coldDays >= WEEK_COLD_DAYS_MIN) {
    return {
      action: "longgarkan",
      minVolume: LOOSE.minVolume,
      minFeeActiveTvlRatio: LOOSE.minFeeActiveTvlRatio,
      text:
        `REKOMENDASI FILTER MINGGU INI: LONGGARKAN ke minVolume ${LOOSE.minVolume} + rasio fee ${LOOSE.minFeeActiveTvlRatio}. ` +
        `Alasan: ${week.coldDays} dari ${week.days} hari terakhir rezim SEPI (median ketat ${week.medianStrict} pool). ` +
        `Di level longgar, ${looseCount} pool lolos hari ini. Keputusan tetap di tangan kamu — ` +
        `jangan longgarkan gerbang keamanan (wash/rugpull/top-10/bot-holder).`,
    };
  }
  if (todayRegime === "sepi") {
    return {
      action: "pertahankan",
      minVolume: STRICT.minVolume,
      minFeeActiveTvlRatio: STRICT.minFeeActiveTvlRatio,
      text:
        `REKOMENDASI FILTER MINGGU INI: PERTAHANKAN minVolume ${STRICT.minVolume} + rasio fee ${STRICT.minFeeActiveTvlRatio}. ` +
        `Hari ini sepi, tapi minggu ini mayoritas tidak sepi (${week.coldDays} dari ${week.days} hari sepi) — ` +
        `jadi belum cukup alasan untuk melonggarkan. Pantau minggu depan.`,
    };
  }
  return {
    action: "pertahankan",
    minVolume: STRICT.minVolume,
    minFeeActiveTvlRatio: STRICT.minFeeActiveTvlRatio,
    text:
      `REKOMENDASI FILTER MINGGU INI: PERTAHANKAN minVolume ${STRICT.minVolume} + rasio fee ${STRICT.minFeeActiveTvlRatio}. ` +
      `Minggu ini ${week.coldDays} dari ${week.days} hari sepi (median ketat ${week.medianStrict} pool) — tidak cukup alasan untuk melonggarkan.`,
  };
}

function fmtDate(date) {
  return date.toLocaleString("id-ID", {
    timeZone: "Asia/Singapore",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDay(date) {
  return date.toLocaleDateString("id-ID", { timeZone: "Asia/Singapore", weekday: "short", day: "numeric", month: "short" });
}

// State: { history: [entri], lastRun: entri }.
// Menerima juga format lama v1 (objek datar) dan mengubahnya jadi satu entri histori.
function readState() {
  try {
    if (!existsSync(STATE_PATH)) return { history: [], lastRun: null };
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object") return { history: [], lastRun: null };
    if (Array.isArray(parsed.history)) {
      return { history: parsed.history, lastRun: parsed.lastRun || null };
    }
    if (Number.isFinite(Number(parsed.strictCount))) {
      const entry = {
        runAt: parsed.runAt || null,
        mode: "daily",
        strictCount: Number(parsed.strictCount),
        looseCount: Number(parsed.looseCount),
        volLooseCount: Number(parsed.volLooseCount),
        ratioLooseCount: Number(parsed.ratioLooseCount),
        regime: parsed.regime || null,
        recommended: parsed.recommended || null,
        topPools: Array.isArray(parsed.topPools) ? parsed.topPools : [],
      };
      return { history: [entry], lastRun: entry };
    }
    return { history: [], lastRun: null };
  } catch {
    return { history: [], lastRun: null };
  }
}

async function sendTelegram(token, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Telegram ${res.status}: ${body?.description || res.statusText}`);
  }
  return body;
}

async function main() {
  const mode = (process.env.REGIME_MODE || "daily").toLowerCase() === "weekly" ? "weekly" : "daily";
  const now = new Date();
  log(`mulai (mode=${mode}, timeframe=${TIMEFRAME}, category=${CATEGORY})`);

  // 4 level ambang: ketat, longgar, dan masing-masing tuas sendiri —
  // supaya kelihatan tuas mana yang mengikat.
  const strictPage = await fetchDiscoveryPage(STRICT.minVolume, STRICT.minFeeActiveTvlRatio);
  const strictCount = countFrom(strictPage);
  const loosePage = await fetchDiscoveryPage(LOOSE.minVolume, LOOSE.minFeeActiveTvlRatio);
  const looseCount = countFrom(loosePage);
  const volLoosePage = await fetchDiscoveryPage(LOOSE.minVolume, STRICT.minFeeActiveTvlRatio);
  const volLooseCount = countFrom(volLoosePage);
  const ratioLoosePage = await fetchDiscoveryPage(STRICT.minVolume, LOOSE.minFeeActiveTvlRatio);
  const ratioLooseCount = countFrom(ratioLoosePage);

  const topPools = (strictPage.data || []).slice(0, 5).map((p) => ({
    name: p.name || p.pool_address,
    volume: Math.round(Number(p.volume) || 0),
    feeRatio: Number(p.fee_active_tvl_ratio) || 0,
  }));

  const regime = classifyRegime(strictCount);
  const state = readState();
  const dailyEntries = state.history.filter((e) => e && e.mode === "daily");
  const prevDaily = dailyEntries.length ? dailyEntries[dailyEntries.length - 1] : null;

  let reportLines = [];
  let telegramLines = [];
  let rec;

  if (mode === "weekly") {
    const week = summarizeWeek(dailyEntries);
    rec = weeklyRecommendation(week, regime, looseCount);
    reportLines.push(`Rezim market DLMM — MINGGUAN — ${fmtDate(now)} (WIB)`);
    reportLines.push(`Rezim hari ini: ${regime.toUpperCase()} (timeframe ${TIMEFRAME})`);
    reportLines.push(``);
    reportLines.push(`Tren 7 hari terakhir (${week.days} hari tercatat):`);
    reportLines.push(`- Hari sepi: ${week.coldDays} | normal: ${week.normalDays} | ramai: ${week.hotDays}`);
    if (week.days > 0) {
      reportLines.push(`- Pool ketat per hari: min ${week.minStrict}, median ${week.medianStrict}, rata-rata ${week.avgStrict}, max ${week.maxStrict}`);
      for (const e of week.entries) {
        reportLines.push(`  - ${e.runAt ? fmtDay(new Date(e.runAt)) : "?"}: ketat ${e.strictCount} (${e.regime})`);
      }
    } else {
      reportLines.push(`- Belum ada histori harian (run harian belum jalan). Rekomendasi minggu ini berdasar hari ini saja.`);
    }
    reportLines.push(``);
    reportLines.push(`Hari ini:`);
    reportLines.push(`- Ketat (vol >= ${STRICT.minVolume}, rasio fee >= ${STRICT.minFeeActiveTvlRatio}): ${strictCount}`);
    reportLines.push(`- Longgar (vol >= ${LOOSE.minVolume}, rasio fee >= ${LOOSE.minFeeActiveTvlRatio}): ${looseCount}`);
    reportLines.push(`- Cuma longgar vol (vol >= ${LOOSE.minVolume}): ${volLooseCount}`);
    reportLines.push(`- Cuma longgar rasio (rasio >= ${LOOSE.minFeeActiveTvlRatio}): ${ratioLooseCount}`);
    if (topPools.length > 0) {
      reportLines.push(``);
      reportLines.push(`Pool teratas yang lolos filter ketat:`);
      for (const p of topPools) {
        reportLines.push(`- ${p.name} (vol $${p.volume.toLocaleString("id-ID")}, rasio fee ${p.feeRatio.toFixed(3)})`);
      }
    }
    reportLines.push(``);
    reportLines.push(rec.text);

    telegramLines.push(`Rezim market DLMM — MINGGUAN — ${fmtDate(now)}`);
    telegramLines.push(`Hari ini: ${regime.toUpperCase()} | Ketat: ${strictCount} pool | Longgar: ${looseCount} pool`);
    if (week.days > 0) {
      telegramLines.push(`Minggu ini: ${week.coldDays} hari sepi / ${week.days} hari (median ketat ${week.medianStrict})`);
    }
    if (topPools.length > 0) {
      telegramLines.push(`Teratas: ${topPools.map((p) => p.name).join(", ")}`);
    }
    telegramLines.push(``);
    telegramLines.push(rec.text);
  } else {
    rec = dailyRecommendation(regime, looseCount);
    const changeText = regimeChangeText(prevDaily?.regime, regime);
    reportLines.push(`Rezim market DLMM — HARIAN — ${fmtDate(now)} (WIB)`);
    reportLines.push(`Rezim: ${regime.toUpperCase()} (timeframe ${TIMEFRAME})`);
    if (changeText) reportLines.push(changeText);
    reportLines.push(``);
    reportLines.push(`Pool lolos filter:`);
    reportLines.push(`- Ketat (vol >= ${STRICT.minVolume}, rasio fee >= ${STRICT.minFeeActiveTvlRatio}): ${strictCount}`);
    reportLines.push(`- Longgar (vol >= ${LOOSE.minVolume}, rasio fee >= ${LOOSE.minFeeActiveTvlRatio}): ${looseCount}`);
    reportLines.push(`- Cuma longgar vol (vol >= ${LOOSE.minVolume}): ${volLooseCount}`);
    reportLines.push(`- Cuma longgar rasio (rasio >= ${LOOSE.minFeeActiveTvlRatio}): ${ratioLooseCount}`);
    if (topPools.length > 0) {
      reportLines.push(``);
      reportLines.push(`Pool teratas yang lolos filter ketat:`);
      for (const p of topPools) {
        reportLines.push(`- ${p.name} (vol $${p.volume.toLocaleString("id-ID")}, rasio fee ${p.feeRatio.toFixed(3)})`);
      }
    }
    if (prevDaily && Number.isFinite(Number(prevDaily.strictCount))) {
      const delta = strictCount - Number(prevDaily.strictCount);
      const sign = delta > 0 ? "+" : "";
      reportLines.push(``);
      reportLines.push(
        `Dibanding kemarin (${prevDaily.runAt ? fmtDay(new Date(prevDaily.runAt)) : "?"}): ` +
          `ketat ${prevDaily.strictCount} -> ${strictCount} (${sign}${delta}), rezim ${prevDaily.regime || "?"} -> ${regime}.`
      );
    } else {
      reportLines.push(``);
      reportLines.push(`(Run harian pertama — belum ada pembanding kemarin.)`);
    }
    reportLines.push(``);
    reportLines.push(`Rekomendasi hari ini: ${rec.text}`);

    telegramLines.push(`Rezim market DLMM — HARIAN — ${fmtDate(now)}`);
    telegramLines.push(`Rezim: ${regime.toUpperCase()} | Ketat: ${strictCount} pool | Longgar: ${looseCount} pool`);
    if (changeText) telegramLines.push(changeText);
    telegramLines.push(`(vol>=${LOOSE.minVolume} saja: ${volLooseCount} | rasio>=${LOOSE.minFeeActiveTvlRatio} saja: ${ratioLooseCount})`);
    if (topPools.length > 0) {
      telegramLines.push(`Teratas: ${topPools.map((p) => p.name).join(", ")}`);
    }
    telegramLines.push(``);
    telegramLines.push(rec.text);
  }

  reportLines.push(``);
  reportLines.push(`Catatan: ini indikator rezim, bukan sinyal profit. Hitungan di atas adalah level discovery (sebelum screening mendalam bot: GMGN, narasi, smart wallet, dan gerbang kandidat tunggal).`);

  const report = reportLines.join("\n");
  const telegramText = telegramLines.join("\n");

  // Simpan laporan + state (workflow akan commit keduanya ke repo).
  const entry = {
    runAt: now.toISOString(),
    mode,
    strictCount,
    looseCount,
    volLooseCount,
    ratioLooseCount,
    regime,
    recommended: { action: rec.action, minVolume: rec.minVolume, minFeeActiveTvlRatio: rec.minFeeActiveTvlRatio },
    topPools: topPools.map((p) => p.name),
  };
  const history = [...state.history, entry].slice(-HISTORY_MAX);
  const newState = { history, lastRun: entry };
  writeFileSync(STATE_PATH, JSON.stringify(newState, null, 2) + "\n");
  const md = `# Rezim market DLMM — ${mode === "weekly" ? "MINGGUAN" : "HARIAN"} — ${fmtDate(now)} (WIB)\n\n\`\`\`\n${report}\n\`\`\`\n\n_Diperbarui otomatis oleh GitHub Actions (regime-check)._\n`;
  writeFileSync(REPORT_PATH, md);
  log(`laporan ditulis ke ${REPORT_PATH} + ${STATE_PATH}`);

  console.log(report);

  const token = process.env.REGIME_BOT_TOKEN || "";
  const chatId = process.env.REGIME_CHAT_ID || "";
  if (!token || !chatId) {
    log("REGIME_BOT_TOKEN / REGIME_CHAT_ID tidak diisi — lewati Telegram (laporan hanya di file + stdout).");
    return;
  }
  try {
    await sendTelegram(token, chatId, telegramText);
    log("laporan terkirim ke Telegram.");
  } catch (error) {
    // Laporan sudah tersimpan di file; gagal kirim Telegram tidak boleh
    // menghapus hasil run — tapi beri kode keluar gagal supaya terlihat.
    console.error(`[regime-check] GAGAL kirim Telegram: ${error.message}`);
    process.exitCode = 1;
  }
}

// Alert gagal: kalau pengecekan sendiri gagal (misal API Meteora down),
// kirim pesan singkat ke Telegram supaya kegagalan tidak diam-diam.
// Dipanggil dari catch terluar; gagal kirim alert tidak menutupi error asli.
// (Kalau pengiriman laporan yang gagal, alert ini TIDAK dikirim —
// kanalnya sendiri yang bermasalah, jadi alert kedua kemungkinan besar
// ikut gagal.)
async function sendFailureAlert(error) {
  const token = process.env.REGIME_BOT_TOKEN || "";
  const chatId = process.env.REGIME_CHAT_ID || "";
  if (!token || !chatId) return false;
  const mode = (process.env.REGIME_MODE || "daily").toLowerCase() === "weekly" ? "weekly" : "daily";
  const text = `Regime check GAGAL (${mode}) — ${fmtDate(new Date())}: ${error.message}. Laporan tidak terkirim.`;
  try {
    await sendTelegram(token, chatId, text);
    log("alert gagal terkirim ke Telegram.");
    return true;
  } catch (alertError) {
    console.error(`[regime-check] GAGAL kirim alert: ${alertError.message}`);
    return false;
  }
}

// Hanya jalan otomatis kalau file ini dieksekusi langsung
// (node regime-check.mjs). Kalau di-import (untuk tes), tidak jalan.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(async (error) => {
    console.error(`[regime-check] GAGAL: ${error.message}`);
    await sendFailureAlert(error);
    process.exit(1);
  });
}
