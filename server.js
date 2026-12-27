// server.js — web server nhỏ: phục vụ file tĩnh + nút Refresh gọi crawl.
// Chạy: npm start -> mở http://localhost:3000
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { runCrawl, sniffStreamUrl, isStreamUrl, fastResolveStream, writeJsonAtomic } from './crawler.js';
import { canonicalUrl, matchStatus, matchDateGMT7, todayGMT7 } from './lib/normalize.js';
import { startTelegram } from './telegram.js';

const ROOT = process.cwd();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let crawling = false;
let lastCrawl = { startedAt: null, finishedAt: null, count: null, error: null, debug: null };
let crawlController = null;
// API_TOKEN tuỳ chọn: không đặt = mở như cũ (TV/web không cần cấu hình); đặt = mọi POST chặn đều cần header x-api-token.
function authorized(req) {
  const tok = process.env.API_TOKEN || '';
  if (!tok) return true;
  if (req.headers['x-api-token'] === tok) return true;
  try { return new URL(req.url, 'http://localhost').searchParams.get('token') === tok; } catch { return false; }
}
function requireAuth(req, res) {
  if (authorized(req)) return true;
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Thiếu API_TOKEN' }));
  return false;
}
function isPublicHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!/^https?:$/i.test(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h === 'example.com' || h.endsWith('.example.com')) return false;
    if (/^(10\.|127\.|192\.168\.|169\.254\.|0\.)/.test(h)) return false;
    const m172 = h.match(/^172\.(\d+)\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
    return true;
  } catch { return false; }
}

// Prefix route do Python FastAPI (yt-dlp-resolver) phục vụ.
const PY_PREFIXES = ['/resolve', '/play', '/dash', '/debug', '/health'];
const PY_PORT = Number(process.env.RESOLVER_PORT || 8000);

// Proxy 1-1 sang Python nội bộ, giữ nguyên method/query/headers/body (kể cả stream video).
function proxyPython(req, res) {
  const proxy = http.request(
    {
      host: '127.0.0.1',
      port: PY_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${PY_PORT}` },
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  proxy.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'resolver offline' }));
  });
  req.pipe(proxy);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // CORS cho TV app / client ngoài (TizenBrew module fetch cross-origin).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    let count = -1;
    try { count = JSON.parse(fs.readFileSync(path.join(ROOT, 'matches.json'), 'utf8')).length; } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, matches: count }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/crawl') {
    if (!requireAuth(req, res)) return;
    if (crawling && Date.now() - crawlStartedAt < CRAWL_LOCK_MS) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Đang crawl, thử lại sau ít phút' }));
      return;
    }
    // Chay nen, tra ngay de tranh Render timeout 502 (crawl mat 1-8p)
    doCrawl().then((r) => {
      console.log(`Crawl done: ${r.count} matches`);
    }).catch((e) => {
      console.error('Crawl failed:', e && e.message || e);
    });
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, started: true }));
    return;
  }

  // Trạng thái crawl (TV poll tiến trình thay vì treo đợi POST /api/crawl).
  if (req.method === 'GET' && url.pathname === '/api/crawl-status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ crawling, startedAt: crawlStartedAt || null, lastCrawl }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/crawl-cancel') {
    if (!requireAuth(req, res)) return;
    const cancelled = !!(crawlController && crawling);
    if (crawlController) crawlController.abort();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cancelled }));
    return;
  }

  // Chẩn đoán nhanh stream resolver
  if (req.method === 'GET' && url.pathname === '/api/debug-sniff') {
    const targetUrl = url.searchParams.get('url') || 'https://socolivenp.top/truc-tiep/chelsea-vs-manchester-united-31-10-2026/?blv=118206';
    const diag = { targetUrl };
    try {
      const u = new URL(targetUrl);
      const blvId = u.searchParams.get('blv') || u.searchParams.get('houseId');
      diag.blvId = blvId;
      const t0 = Date.now();
      const res = await fetch('https://biz.vnres.co/api/live/livingRoom', {
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(5000),
      });
      diag.bizTimeMs = Date.now() - t0;
      diag.bizStatus = res.status;
      const text = await res.text();
      diag.bizTextLength = text.length;
      try {
        const data = JSON.parse(text);
        const rows = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : []);
        diag.rowCount = rows.length;
        const found = rows.find((r) => String(r.id) === String(blvId));
        diag.found = found;
      } catch (e) {
        diag.jsonError = e.message;
        diag.bizSample = text.slice(0, 300);
      }
    } catch (e) {
      diag.error = e.message;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(diag, null, 2));
    return;
  }

  // Sniff stream 1 link trận theo yêu cầu: {url} -> {ok, streamUrl}.
  if (req.method === 'POST' && url.pathname === '/api/sniff') {
    if (!requireAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const pageUrl = String((body && body.url) || '').trim();
      const directStream = String((body && body.streamUrl) || '').trim();
      if (!/^https?:/i.test(pageUrl)) throw new Error('url không hợp lệ');

      if (directStream && !isPublicHttpUrl(directStream)) throw new Error('streamUrl không hợp lệ');
      if (directStream && isStreamUrl(directStream)) {
        saveStreamUrl(pageUrl, directStream);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, streamUrl: directStream, saved: true }));
        return;
      }

      const existing = findStreamUrl(pageUrl);
      if (existing) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, streamUrl: existing, cached: true }));
        return;
      }
      const streamUrl = await sniffStreamUrl(pageUrl).catch(() => null);
      if (streamUrl) saveStreamUrl(pageUrl, streamUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: !!streamUrl, streamUrl }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    }
    return;
  }

  // Route của yt-dlp-resolver (Python :8000) -> proxy qua Node (front-door $PORT).
  if (PY_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p + '/'))) {
    proxyPython(req, res);
    return;
  }

  // Android TV shortcut
  if (req.method === 'GET' && url.pathname === '/android') {
    res.writeHead(302, { Location: '/android.html' });
    res.end();
    return;
  }

  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p).replace(/^[/\\]+/, ''));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    if (ext === '.json') {
      let etag = '';
      try { const st = fs.statSync(file); etag = '"' + st.size + '-' + st.mtimeMs + '"'; } catch {}
      if (etag && req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/json', 'Cache-Control': 'no-cache', ETag: etag });
      res.end(data);
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

const PORT = Number(process.env.PORT || 3000);
// Render/fastly: bind 0.0.0.0 để nhận traffic ngoài, local vẫn dùng localhost.
const HOST = process.env.HOST || '0.0.0.0';
server.listen(PORT, HOST, () => console.log(`Web: http://${HOST}:${PORT}`));

// Bot Telegram dùng chung logic crawl (chống chạy chồng).
// Lock tự hết hạn sau 15 phút: crawl kẹt (treo) không khóa server vĩnh viễn.
let crawlStartedAt = 0;
const CRAWL_LOCK_MS = 15 * 60 * 1000;
async function doCrawl() {
  if (crawling) {
    if (Date.now() - crawlStartedAt < CRAWL_LOCK_MS) {
      const err = new Error('Đang crawl, thử lại sau ít phút');
      err.code = 409;
      throw err;
    }
    console.log('Crawl lock quá hạn, coi như run cũ đã chết, cho chạy lại.');
  }
  crawling = true;
  crawlStartedAt = Date.now();
  crawlController = new AbortController();
  lastCrawl = { startedAt: new Date(crawlStartedAt).toISOString(), finishedAt: null, count: null, error: null, debug: null };
  try {
    const r = await runCrawl({ signal: crawlController.signal });
    lastCrawl.count = r && r.count;
    lastCrawl.debug = r && r.debug;
    if (r && r.error) lastCrawl.error = r.error;
    return r;
  } catch (e) {
    lastCrawl.error = String((e && e.message) || e);
    throw e;
  } finally {
    crawling = false;
    lastCrawl.finishedAt = new Date().toISOString();
    crawlController = null;
  }
}

function readMatches() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'matches.json'), 'utf8')); }
  catch { return []; }
}

function writeMatches(matches) {
  const sorted = [...(matches || [])].sort((a, b) => {
    const ta = new Date(a && a.kickoffISO).getTime();
    const tb = new Date(b && b.kickoffISO).getTime();
    const ka = Number.isNaN(ta) ? Infinity : ta + (a && a.timeKnown === false ? 12 * 3600 * 1000 : 0);
    const kb = Number.isNaN(tb) ? Infinity : tb + (b && b.timeKnown === false ? 12 * 3600 * 1000 : 0);
    return ka - kb;
  });
  writeJsonAtomic(path.join(ROOT, 'matches.json'), sorted.slice(0, 100));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function findStreamUrl(pageUrl) {
  const target = canonicalUrl(pageUrl);
  const matches = readMatches();
  for (const m of matches) {
    for (const l of (m.links || [])) {
      if (canonicalUrl(l.url) === target && l.streamUrl) return l.streamUrl;
    }
  }
  return null;
}

// Lưu streamUrl vào đúng link (khớp theo URL chuẩn hoá, kể cả khác domain/?query thứ tự) + mốc kiểm tra.
function saveStreamUrl(pageUrl, streamUrl) {
  const target = canonicalUrl(pageUrl);
  const matches = readMatches();
  let hit = false;
  for (const m of matches) {
    for (const l of (m.links || [])) {
      if (canonicalUrl(l.url) === target) { l.streamUrl = streamUrl; l.streamCheckedAt = new Date().toISOString(); hit = true; }
    }
  }
  if (hit) writeMatches(matches);
  return hit;
}

// Scheduler: mỗi 5 phút sniff các trận sắp đá (15p tới) hoặc đang đá (90p),
// mỗi link chưa có streamUrl. Tối đa 2 link/lượt. Báo Telegram khi có link mới.
let sniffing = false;
async function sniffDue(notify) {
  if (sniffing || crawling) return;
  sniffing = true;
  try {
    const matches = readMatches();
    const now = Date.now();
    const due = [];
    for (const m of matches) {
      const status = matchStatus(m, now);
      if (status !== 'live' && status !== 'upcoming') continue;
      const t = new Date(m.kickoffISO).getTime();
      if (status === 'upcoming' && t - now > 15 * 60 * 1000) continue;
      for (const l of (m.links || [])) {
        if (!l.streamUrl && /^https?:/i.test(l.url || '')) due.push({ m, l, status, t });
      }
    }
    // LIVE trước, rồi đá sớm hơn trước — không còn cảnh trận hay bị đói lượt vì ở cuối file.
    due.sort((a, b) => ((a.status === 'live' ? 0 : 1) - (b.status === 'live' ? 0 : 1)) || (a.t - b.t));
    let changed = false;
    const applyStream = (item, stream) => {
      item.l.streamUrl = stream;
      item.l.streamCheckedAt = new Date().toISOString();
      changed = true;
      console.log('Sniff OK: ' + item.m.home + ' vs ' + item.m.away + ' (' + item.l.label + ')');
      if (notify) notify('🔴 Có link xem <b>' + item.m.home + ' vs ' + item.m.away + '</b> (' + item.l.label + ') — mở player để xem.');
    };
    // Lượt nhanh (livingRoom cache): tối đa 6 link.
    let fastTried = 0;
    for (const item of due) {
      if (fastTried >= 6) break;
      if (item.l.streamUrl) continue;
      fastTried++;
      const stream = await fastResolveStream(item.l.url).catch(() => null);
      if (stream) applyStream(item, stream);
    }
    // Lượt sâu (Puppeteer): tối đa 2 link còn thiếu, ưu tiên cao nhất.
    let puppTried = 0;
    for (const item of due) {
      if (puppTried >= 2) break;
      if (item.l.streamUrl) continue;
      puppTried++;
      console.log('Sniff sâu: ' + item.m.home + ' vs ' + item.m.away + ' (' + item.l.label + ')');
      const stream = await sniffStreamUrl(item.l.url).catch(() => null);
      if (stream) applyStream(item, stream);
    }
    if (changed) writeMatches(matches);
  } finally {
    sniffing = false;
  }
}

const tg = startTelegram({
  token: process.env.TELEGRAM_BOT_TOKEN || '',
  allowedChats: (process.env.ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  readMatches,
  onCrawl: doCrawl,
  onCancel: () => { if (crawlController && crawling) { crawlController.abort(); return true; } return false; },
  onSniff: async (pageUrl) => {
    const streamUrl = await sniffStreamUrl(pageUrl).catch(() => null);
    if (streamUrl) saveStreamUrl(pageUrl, streamUrl);
    return streamUrl;
  },
});

// Chạy sniff nền: sau 60s đầu rồi mỗi 5 phút.
const notifyChats = (text) => { if (tg) tg.notify(text); };
setTimeout(() => sniffDue(notifyChats).catch(() => {}), 60 * 1000);
setInterval(() => sniffDue(notifyChats).catch(() => {}), 5 * 60 * 1000);

// Startup: fetch matches.json từ GitHub raw (public repo, khong can token).
// Fire-and-forget + timeout 15s: KHONG duoc chan server.listen (Render health check 5s).
const REPO_RAW = 'https://raw.githubusercontent.com/thichcode/find_football/main/matches.json';
async function syncFromGitHub() {
  try {
    const res = await fetch(REPO_RAW, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return console.log('GitHub sync skip:', res.status);
    const text = await res.text();
    const data = JSON.parse(text);
    if (!Array.isArray(data) || !data.length) return;
    writeMatches(data);
    console.log('GitHub sync OK:', data.length, 'matches');
  } catch (e) {
    console.log('GitHub sync fail:', e.message);
  }
}
let lastAutoCrawlAt = 0;
function hasTodayMatches(matches) {
  const today = todayGMT7();
  return (matches || []).some((m) => matchDateGMT7(m && m.kickoffISO) === today);
}
async function ensureTodayMatches() {
  if (crawling) return;
  if (Date.now() - lastAutoCrawlAt < 30 * 60 * 1000) return;
  if (hasTodayMatches(readMatches())) return;
  lastAutoCrawlAt = Date.now();
  console.log('Auto-crawl: chưa có trận hôm nay (' + todayGMT7() + '), chạy crawl nền...');
  try {
    const r = await doCrawl();
    console.log('Auto-crawl xong:', r && r.count, 'trận');
  } catch (e) {
    console.log('Auto-crawl lỗi:', e && e.message);
  }
}
syncFromGitHub().finally(() => setTimeout(() => ensureTodayMatches().catch(() => {}), 10 * 1000));
setInterval(() => ensureTodayMatches().catch(() => {}), 30 * 60 * 1000);
