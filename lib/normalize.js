// lib/normalize.js — chuẩn hoá tên đội/giờ/link dùng chung web + server + telegram.

// Bỏ dấu tiếng Việt + ký tự đặc biệt: "Vålerenga" == "valerenga", "Việt Nam" == "viet nam",
// "Đà Nẵng" == "da nang" (đ không tách bằng NFD nên xử lý riêng).
export function foldText(s) {
  return String(s ?? '')
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function normalizeTeam(s) {
  // trim CUỐI cùng sau khi thay punctuation bằng space (fix "Samanod (EG)" -> "samanod eg ").
  return foldText(s).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function hourBucket(kickoffISO) {
  const s = String(kickoffISO ?? '');
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2})/);
  if (m) return `${m[1]}T${m[2]}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}`;
  }
  return s.slice(0, 13);
}

// Ngày theo GMT+7 dạng YYYY-MM-DD từ bất kỳ ISO nào (kể cả ...Z của JSON-LD).
export function matchDateGMT7(kickoffISO) {
  const d = new Date(kickoffISO);
  if (Number.isNaN(d.getTime())) return String(kickoffISO ?? '').slice(0, 10);
  const g = new Date(d.getTime() + 7 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${g.getUTCFullYear()}-${pad(g.getUTCMonth() + 1)}-${pad(g.getUTCDate())}`;
}
export function todayGMT7(nowMs = Date.now()) { return matchDateGMT7(new Date(nowMs).toISOString()); }
export function addDaysToDateStr(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}
export function tomorrowGMT7(nowMs = Date.now()) { return addDaysToDateStr(todayGMT7(nowMs), 1); }

export function matchKey(m) {
  return `${normalizeTeam(m.home)}|${normalizeTeam(m.away)}|${hourBucket(m.kickoffISO)}`;
}

// Gộp theo trận (đội + ngày GMT+7, bỏ qua giờ): cùng cặp đấu trong ngày dù khác nguồn/giờ
// cũng thành 1 dòng, gom hết link. Ưu tiên giữ giờ đá cụ thể (khác 00:00).
export function groupKey(m) {
  return `${normalizeTeam(m.home)}|${normalizeTeam(m.away)}|${matchDateGMT7(m.kickoffISO)}`;
}

export function hasRealTime(iso) {
  return /T(?!00:00:00)[0-9]{2}:[0-9]{2}/.test(String(iso ?? ''));
}
// timeKnown=false: giờ chưa rõ (slug không có -luc-HHMM và không có aria/JSON-LD bổ sung).
export function isTimeKnown(m) {
  if (!m) return false;
  if (m.timeKnown === false) return false;
  if (m.timeKnown === true) return true;
  // Dữ liệu cũ trước khi có field timeKnown: 00:00 coi như chưa rõ giờ.
  return hasRealTime(m.kickoffISO);
}

export const LIVE_WINDOW_MS = 115 * 60 * 1000; // ~90p đá + bù giờ + nghỉ giữa hiệp
// Trạng thái tính tại thời điểm nhìn (không tin cờ isLive ghi trong file lúc crawl).
export function matchStatus(m, nowMs = Date.now()) {
  const t = new Date(m?.kickoffISO).getTime();
  if (Number.isNaN(t) || !isTimeKnown(m)) return 'unknown';
  if (t > nowMs) return 'upcoming';
  if (nowMs - t < LIVE_WINDOW_MS) return 'live';
  return 'finished';
}
export function isLiveMatch(m, nowMs = Date.now()) { return matchStatus(m, nowMs) === 'live'; }

// URL chuẩn để dedupe link: bỏ www, /link/N, tracking param, sort query, bỏ trailing slash.
export function canonicalUrl(url) {
  try {
    const u = new URL(stripLinkSuffix(String(url || '')));
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '') + '/';
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !/^utm_/i.test(k) && k !== 'fbclid' && k !== 'gclid')
      .sort((a, b) => a[0].localeCompare(b[0]));
    u.search = params.length ? '?' + new URLSearchParams(params).toString() : '';
    return u.toString();
  } catch { return String(url || ''); }
}

// Tên hiển thị "đẹp" hơn: bản có dấu/hoa/thường lẫn lộn được ưu tiên hơn slug toàn chữ thường.
function displayScore(s) {
  const t = String(s || '');
  let sc = 0;
  if (/[A-ZÀ-Ỹ]/.test(t)) sc += 2;
  if (/[^\x00-\x7F]/.test(t)) sc += 2;
  if (t !== t.toLowerCase()) sc += 1;
  return sc;
}
function pickDisplay(cur, next) {
  if (!cur) return next;
  if (!next) return cur;
  return displayScore(next) > displayScore(cur) ? next : cur;
}

const GENERIC_LEAGUES = new Set(['', 'tong hop', 'tổng hợp']);
export function isGenericLeague(league) { return GENERIC_LEAGUES.has(foldText(league).trim()); }

// Nhận diện giải từ heading/text xung quanh card (chỉ nhận giải có tên trong danh sách
// để tránh gán nhầm chữ trang trí làm tên giải).
const LEAGUE_PATTERNS = [
  [/premier league|ngoai hang anh/i, 'Ngoai Hang Anh'],
  [/la liga/i, 'La Liga'],
  [/serie a/i, 'Serie A'],
  [/bundesliga/i, 'Bundesliga'],
  [/ligue 1/i, 'Ligue 1'],
  [/champions league|cup c1/i, 'Champions League'],
  [/europa league|cup c2/i, 'Europa League'],
  [/v\.league|vleague/i, 'V.League'],
  [/aff cup/i, 'AFF Cup'],
  [/world cup/i, 'World Cup'],
  [/fa cup/i, 'FA Cup'],
  [/eredivisie/i, 'Eredivisie'],
  [/primeira liga/i, 'Primeira Liga'],
  [/saudi pro league/i, 'Saudi Pro League'],
  [/\bmls\b|nha nghe nghiep my/i, 'MLS'],
  [/seagames|sea games/i, 'SEA Games'],
  [/euro\b|championship chau au/i, 'Euro'],
  [/copa america/i, 'Copa America'],
];
export function normalizeLeague(text) {
  const t = foldText(text || '');
  if (!t.trim()) return '';
  for (const [re, name] of LEAGUE_PATTERNS) if (re.test(t)) return name;
  return '';
}

function mergeLinkInto(cur, incoming) {
  const seen = new Map();
  const push = (l) => {
    const key = canonicalUrl(l.url);
    if (!seen.has(key)) seen.set(key, { ...l, url: l.url });
    else {
      const ex = seen.get(key);
      if (!ex.streamUrl && l.streamUrl) { ex.streamUrl = l.streamUrl; ex.streamCheckedAt = l.streamCheckedAt || ex.streamCheckedAt; }
      if (/^BLV /.test(l.label || '') && !/^BLV /.test(ex.label || '')) ex.label = l.label;
    }
  };
  (cur || []).forEach(push); (incoming || []).forEach(push);
  return [...seen.values()];
}

function mergeInto(cur, m) {
  if (hasRealTime(m.kickoffISO) && !hasRealTime(cur.kickoffISO)) {
    cur.kickoffISO = m.kickoffISO;
    cur.timeKnown = true;
  }
  if (m.timeKnown !== undefined) cur.timeKnown = isTimeKnown(cur) || hasRealTime(cur.kickoffISO);
  cur.home = pickDisplay(cur.home, m.home);
  cur.away = pickDisplay(cur.away, m.away);
  if (isGenericLeague(cur.league) && m.league && !isGenericLeague(m.league)) cur.league = m.league;
  else if (!isGenericLeague(m.league) && normalizeLeague(m.league) && isGenericLeague(cur.league)) cur.league = m.league;
  cur.isLive = cur.isLive || m.isLive;
  if (!cur.blv && m.blv) cur.blv = m.blv;
  const sources = new Set([...(cur.sources || (cur.source ? [cur.source] : [])), ...(m.sources || (m.source ? [m.source] : []))].filter(Boolean));
  if (sources.size) cur.sources = [...sources];
  cur.links = mergeLinkInto(cur.links, m.links);
  return cur;
}

export function groupMatches(matches) {
  const map = new Map();
  for (const m of matches || []) {
    if (!m || !normalizeTeam(m.home) || !normalizeTeam(m.away)) continue;
    const key = groupKey(m);
    if (!map.has(key)) { map.set(key, { ...m, links: mergeLinkInto([], m.links), timeKnown: isTimeKnown(m) }); continue; }
    mergeInto(map.get(key), m);
  }
  return [...map.values()];
}

export function dedupeMatches(matches) {
  const map = new Map();
  for (const m of matches || []) {
    if (!m || !normalizeTeam(m.home) || !normalizeTeam(m.away)) continue;
    const key = matchKey(m);
    if (!map.has(key)) map.set(key, { ...m, links: mergeLinkInto([], m.links), timeKnown: isTimeKnown(m) });
    else mergeInto(map.get(key), m);
  }
  return [...map.values()];
}

// ── Tìm kiếm: bỏ dấu + alias đội + mờ nhẹ (sửa sai 1-2 ký tự) ──
const TEAM_ALIASES = {
  mu: ['manchester united', 'man united', 'manchester utd'],
  'manchester united': ['mu', 'man united'],
  'man united': ['mu', 'manchester united'],
  mc: ['manchester city', 'man city'],
  'man city': ['manchester city', 'mc'],
  liv: ['liverpool'],
  che: ['chelsea'],
  ars: ['arsenal'],
  barca: ['barcelona'],
  real: ['real madrid'],
  vn: ['viet nam'],
  'viet nam': ['vn', 'vietnam'],
};
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[m][n];
}
function tokenOk(token, hay, hayWords) {
  if (!token) return true;
  if (hay.includes(token)) return true;
  for (const alt of TEAM_ALIASES[token] || []) if (hay.includes(alt)) return true;
  // alias ngược: query "manchester united" (2 token) đã khớp trực tiếp; query token đơn
  // là tên đầy đủ của đội thì các alias phía trên xử lý.
  const max = token.length >= 7 ? 2 : token.length >= 5 ? 1 : 0;
  if (!max) return false;
  return hayWords.some((w) => w.length >= 4 && editDistance(token, w) <= max);
}
export function matchesQuery(m, q) {
  const toks = foldText(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!toks.length) return true;
  const hay = foldText(`${m.home || ''} ${m.away || ''} ${m.league || ''} ${m.blv || ''} ${(m.links || []).map((l) => l.label || '').join(' ')}`);
  const words = hay.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return toks.every((t) => tokenOk(t, hay, words));
}

export function filterMatches(list, { q = '', onlyLive = false, league = 'all', source = 'all', date = '', now } = {}) {
  const nowMs = now === undefined ? Date.now() : now;
  return (list || []).filter((m) => {
    if (onlyLive && matchStatus(m, nowMs) !== 'live') return false;
    if (league !== 'all' && m.league !== league) return false;
    if (source !== 'all' && m.source !== source && !(m.sources || []).includes(source)) return false;
    if (date && matchDateGMT7(m.kickoffISO) !== date) return false;
    if (q && !matchesQuery(m, q)) return false;
    return true;
  });
}

// ── BLV parsers ──

// "BLV Link Trực Tiếp A vs B vào lúc HH:MM DD/MM[/YYYY]" -> {home, away, iso}
export function parseBlvAria(label) {
  const m = String(label || '').match(/Trực Tiếp\s+(.+?)\s+vs\s+(.+?)\s+vào lúc\s+(\d{1,2}:\d{2})\s+(\d{1,2}\/\d{1,2}(?:\/\d{4})?)/i);
  if (!m) return null;
  const tp = m[4].split('/');
  const iso = `${tp[2] || new Date().getFullYear()}-${String(tp[1]).padStart(2, '0')}-${String(tp[0]).padStart(2, '0')}T${m[3]}:00+07:00`;
  return { home: m[1].trim(), away: m[2].trim(), iso };
}

export const BLV_JUNK = /trực tiếp|truc tiep|^xem|live|chất|chat|đông|dong|hd|full|miễn phí|mien phi|bóng đá|bong da|tốc độ|toc do|socolive|xoilac|gavang|bình luận|binh luan|việt|viet/i;
export function pickBlvName(cands) {
  for (let c of cands || []) {
    c = String(c || '').replace(/^BLV\s+/i, '').trim().replace(/\s+/g, ' ');
    if (c.length < 2 || c.length > 24) continue;
    if (BLV_JUNK.test(c)) continue;
    if ((c.match(/\d/g) || []).length > 4) continue;
    return c;
  }
  return '';
}

// Slug trận (fallback khi site bỏ aria-label):
//   socolivezm : /truc-tiep/<home>-vs-<away>-luc-<HHMM>-ngay-DD-MM-YYYY[/link/N][?...]
//   socolive-1 : /truc-tiep/<home>-vs-<away>-DD-MM-YYYY/?blv=<id>  (slug không có giờ -> timeKnown=false)
//   xoilac-net : ...-luc-HHMM-ngay-DD-MM-YYYY-<randomId>?houseId=... (đuôi random sau ngày; tiền tố 'cau-lac-bo-bong-da-' bị cắt)
export function parseMatchSlug(url) {
  const m = String(url || '').match(/\/truc-tiep\/(.+?)-vs-(.+?)(?:-luc-(\d{3,4}))?(?:-ngay)?-(\d{2})-(\d{2})-(\d{4})(?:-[a-z0-9]+)*\/?(?:link\/\d+\/?)?(?:[?#]|$)/i);
  if (!m) return null;
  let hh = '00', mm = '00';
  if (m[3]) {
    const t = m[3].padStart(4, '0');
    hh = t.slice(0, 2); mm = t.slice(2);
  }
  const cleanTeam = (t) => t.replace(/-/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(cau lac bo bong da|cau lac bo|clb)\s+/i, '');
  return {
    home: cleanTeam(m[1]),
    away: cleanTeam(m[2]),
    iso: `${m[6]}-${m[5]}-${m[4]}T${hh}:${mm}:00+07:00`,
    timeKnown: Boolean(m[3]),
  };
}

// Bỏ hậu tố /link/N (trang player riêng từng BLV hay làm TV thoát):
// gom về URL trận gốc, giữ tên BLV từ anchor.
export function stripLinkSuffix(url) {
  return String(url || '').replace(/\/link\/\d+\/?(?:[?#].*)?$/i, '/');
}

// Gom items {label(aria), texts[], imgs[], url, league?} thành matches.
export function buildBlvGroups(items, srcId, srcName) {
  const groups = new Map();
  const keyOf = (home, away, iso) => `${normalizeTeam(home)}|${normalizeTeam(away)}|${matchDateGMT7(iso)}`;
  const addLink = (home, away, iso, url, blvName, league = '', timeKnown = true) => {
    url = stripLinkSuffix(url);
    const key = keyOf(home, away, iso);
    if (!groups.has(key)) {
      groups.set(key, {
        home: home.trim(), away: away.trim(), league: normalizeLeague(league) || String(league || '').trim() || 'Tong hop',
        kickoffISO: iso, isLive: false, source: srcId, sources: [srcId].filter(Boolean),
        timeKnown: Boolean(timeKnown), links: []
      });
    }
    const g = groups.get(key);
    g.home = pickDisplay(g.home, home.trim());
    g.away = pickDisplay(g.away, away.trim());
    if (hasRealTime(iso) && !hasRealTime(g.kickoffISO)) { g.kickoffISO = iso; g.timeKnown = true; }
    if (isGenericLeague(g.league)) { const nl = normalizeLeague(league) || String(league || '').trim(); if (nl && !isGenericLeague(nl)) g.league = nl; }
    const ex = g.links.find((l) => canonicalUrl(l.url) === canonicalUrl(url));
    if (!ex) {
      g.links.push({ label: blvName ? `BLV ${blvName}` : `Link ${g.links.length + 1}`, url });
      if (blvName && !g.blv) g.blv = blvName;
    } else if (blvName && !/^BLV /.test(ex.label)) {
      ex.label = `BLV ${blvName}`;
      if (!g.blv) g.blv = blvName;
    }
  };
  for (const it of items || []) {
    const p = parseBlvAria(it.label);
    if (p) {
      addLink(p.home, p.away, p.iso, it.url, pickBlvName([...(it.texts || []), ...(it.imgs || [])]), it.league || '', true);
      continue;
    }
    const s = parseMatchSlug(it.url);
    if (!s) continue;
    const cands = [...(it.texts || []), ...(it.imgs || [])];
    if (it.text) cands.unshift(it.text);
    addLink(s.home, s.away, s.iso, it.url, pickBlvName(cands), it.league || '', s.timeKnown);
  }
  return [...groups.values()];
}

// JSON-LD BroadcastEvent/SportsEvent -> matches.
export function eventsFromJsonLd(json) {
  const out = [];
  const push = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) { obj.forEach(push); return; }
    if (obj['@graph']) { push(obj['@graph']); return; }
    const type = String(obj['@type'] || '');
    const teams = obj.performer || obj.competitor || [];
    const names = (Array.isArray(teams) ? teams : [teams])
      .map((t) => t && t.name).filter(Boolean);
    if ((type === 'BroadcastEvent' || type === 'SportsEvent') && names.length >= 2 && obj.startDate) {
      const rawLeague = (obj.partOfSeries && obj.partOfSeries.name) || 'Tong hop';
      out.push({
        home: String(names[0]).trim(),
        away: String(names[1]).trim(),
        league: normalizeLeague(rawLeague) || rawLeague,
        kickoffISO: obj.startDate,
        timeKnown: true,
        isLive: obj.isLiveBroadcast === true || /live/i.test(obj.eventStatus || ''),
      });
    }
  };
  push(json);
  return out;
}
