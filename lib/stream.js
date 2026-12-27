// lib/stream.js — resolve .m3u8 dùng chung Node + browser (không import fs/puppeteer).
// Chiến lược: livingRoom API (cache 60s) -> ứng viên CDN -> probe playlist thật -> chọn link chạy được.

export const LIVING_ROOM_URL = 'https://biz.vnres.co/api/live/livingRoom';

const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;
export function isStreamUrl(u) { return STREAM_RE.test(String(u || '')); }

// houseId dạng 02456966 vs id livingRoom dạng 2456966: chuẩn hoá bỏ số 0 đầu khi so khớp.
export function normalizeRoomId(id) {
  return String(id ?? '').trim().replace(/^0+(?=\d)/, '');
}

export function extractBlvId(pageUrl, matchLinks) {
  const fromUrl = (raw) => {
    try {
      const u = new URL(String(raw || ''));
      return u.searchParams.get('blv') || u.searchParams.get('houseId') || '';
    } catch { return ''; }
  };
  const direct = fromUrl(pageUrl);
  if (direct) return direct;
  for (const l of matchLinks || []) { const v = fromUrl(l && l.url); if (v) return v; }
  return '';
}

// window.streamData = { anchors: [{ uid }, ...] } trong HTML trang trận (template mới).
export function parseStreamDataUids(html) {
  const out = [];
  const idx = String(html || '').indexOf('streamData = ');
  if (idx === -1) return out;
  const slice = String(html).slice(idx, idx + 4000);
  for (const m of slice.matchAll(/uid\s*:\s*["']?([0-9A-Za-z_-]+)["']?/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// Ứng viên CDN theo thứ tự ưu tiên: rewrite pull*.scstream.net -> pull.niues.live + .flv->.m3u8,
// bản .m3u8 trên domain gốc, rồi nguyên bản. Trả [] nếu không phải stream.
export function streamCandidates(raw) {
  const s = String(raw || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return [];
  const toM3u8 = (u) => u.replace(/\.flv(?=([?#]|$))/i, '.m3u8');
  const rewritten = toM3u8(s).replace(/^https:\/\/pull[0-9]*\.scstream\.net\//i, 'https://pull.niues.live/');
  const out = [];
  for (const c of [rewritten, toM3u8(s), s]) if (isStreamUrl(c) && !out.includes(c)) out.push(c);
  return out;
}
export function cleanStreamUrl(raw) { return streamCandidates(raw)[0] || null; }

// Probe: tải tối đa ~4KB đầu, đúng playlist (.m3u8 có #EXTM3U / .mpd có <MPD) mới tính là chạy được.
export async function probeStream(url, { timeoutMs = 4000, fetchImpl = fetch, headers = {} } = {}) {
  if (!isStreamUrl(url)) return false;
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res || res.ok === false) return false;
    let head = '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const { value } = await reader.read();
      try { await reader.cancel(); } catch {}
      head = value ? new TextDecoder().decode(value.slice(0, 4096)) : '';
    } else {
      head = String(await res.text()).slice(0, 4096);
    }
    return /#EXTM3U/.test(head) || /<MPD[\s>]/.test(head);
  } catch { return false; }
}

// ── livingRoom: tải 1 lần, cache 60s cho mọi BLV/trận (trước đây mỗi click tải lại toàn bộ) ──
let lrCache = { at: 0, rows: null };
export function clearLivingRoomCache() { lrCache = { at: 0, rows: null }; }
export async function fetchLivingRoom({ fetchImpl = fetch, headers = {}, timeoutMs = 6000, cacheTtlMs = 60000, force = false } = {}) {
  if (!force && lrCache.rows && Date.now() - lrCache.at < cacheTtlMs) return lrCache.rows;
  const res = await fetchImpl(LIVING_ROOM_URL, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res || res.ok === false) throw new Error('livingRoom HTTP ' + (res && res.status));
  const data = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
  const rows = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : []);
  lrCache = { at: Date.now(), rows };
  return rows;
}

async function fetchPageHtml(pageUrl, { fetchImpl = fetch, headers = {}, timeoutMs = 5000 } = {}) {
  const res = await fetchImpl(pageUrl, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res || res.ok === false) return '';
  return typeof res.text === 'function' ? await res.text() : '';
}

// Template cũ: var list_stream = [[channelUrl,...]]; mỗi channel có var urlStream = "..."
export async function resolveLegacyListStream(pageUrl, html, { fetchImpl = fetch, headers = {}, timeoutMs = 4000 } = {}) {
  let pageHtml = html || '';
  if (!pageHtml) pageHtml = await fetchPageHtml(pageUrl, { fetchImpl, headers }).catch(() => '');
  const match = pageHtml.match(/var\s+list_stream\s*=\s*(\[[\s\S]*?\]);/);
  if (!match) return null;
  let listStream;
  try { listStream = JSON.parse(match[1]); }
  catch { try { listStream = JSON.parse(match[1].replace(/\\/g, '')); } catch { return null; } }
  const channels = (Array.isArray(listStream) ? listStream.flat() : []).filter(Boolean);
  for (const ch of channels) {
    const chUrl = String(ch).replace(/\\\//g, '/');
    const chRes = await fetchImpl(chUrl, { headers: { Referer: pageUrl, ...headers }, signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
    if (!chRes) continue;
    const chHtml = typeof chRes.text === 'function' ? await chRes.text().catch(() => '') : '';
    const m = chHtml.match(/var\s+urlStream\s*=\s*"([^"]+)"/);
    if (m && m[1] && isStreamUrl(m[1])) return m[1];
  }
  return null;
}

// Resolve chính: blv id (từ URL/link cùng trận/streamData trong HTML) -> livingRoom -> ứng viên -> probe.
// Trả { streamUrl, probed } hoặc null. probed=false nghĩa là không ứng viên nào xác nhận được
// (vẫn trả ứng viên đầu để tương thích hành vi cũ, caller tự quyết lưu cache bằng cờ này).
export async function resolveStreamFromPage(pageUrl, { matchLinks = [], fetchImpl = fetch, headers = {}, timeoutMs = 6000, probe = true, probeTimeoutMs = 4000 } = {}) {
  if (!/^https?:/i.test(String(pageUrl || ''))) return null;
  try {
    let blvIds = [];
    const direct = extractBlvId(pageUrl, matchLinks);
    if (direct) blvIds = [direct];
    let html = '';
    if (!blvIds.length) {
      html = await fetchPageHtml(pageUrl, { fetchImpl, headers }).catch(() => '');
      blvIds = parseStreamDataUids(html);
    }
    if (blvIds.length) {
      const rows = await fetchLivingRoom({ fetchImpl, headers: { ...headers, Referer: pageUrl }, timeoutMs }).catch(() => []);
      let firstCandidate = null;
      for (const id of blvIds) {
        const found = (rows || []).find((r) => normalizeRoomId(r && r.id) === normalizeRoomId(id));
        if (!found || !found.stream) continue;
        for (const cand of streamCandidates(found.stream)) {
          if (!firstCandidate) firstCandidate = cand;
          if (probe && await probeStream(cand, { fetchImpl, headers: { Referer: pageUrl }, timeoutMs: probeTimeoutMs }).catch(() => false)) {
            return { streamUrl: cand, probed: true };
          }
        }
      }
      if (firstCandidate) return { streamUrl: firstCandidate, probed: false };
    }
    const legacy = await resolveLegacyListStream(pageUrl, html, { fetchImpl, headers }).catch(() => null);
    if (legacy) return { streamUrl: legacy, probed: true };
  } catch {}
  return null;
}

// Khớp hàng loạt danh sách trận với dữ liệu livingRoom (1 lần fetch cho tất cả BLV).
// Trả về số lượng link được cập nhật streamUrl.
export function matchLivingRooms(matches, rows, { forceUpdate = false } = {}) {
  const roomMap = new Map();
  for (const r of rows || []) {
    if (!r || !r.id || !r.stream) continue;
    const cand = cleanStreamUrl(r.stream);
    if (cand) roomMap.set(normalizeRoomId(r.id), cand);
  }
  if (!roomMap.size) return 0;

  let matched = 0;
  const nowIso = new Date().toISOString();
  for (const m of matches || []) {
    for (const l of (m && m.links) || []) {
      if (!l || !l.url) continue;
      if (l.streamUrl && !forceUpdate) continue;
      const bid = extractBlvId(l.url);
      if (!bid) continue;
      const stream = roomMap.get(normalizeRoomId(bid));
      if (stream && l.streamUrl !== stream) {
        l.streamUrl = stream;
        l.streamCheckedAt = nowIso;
        matched++;
      }
    }
  }
  return matched;
}
