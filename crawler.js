// crawler.js
import fs from 'node:fs';
import puppeteer from 'puppeteer';
import { SOURCES } from './sources.js';
import { dedupeMatches, groupMatches, buildBlvGroups, eventsFromJsonLd, parseMatchSlug, pickBlvName, stripLinkSuffix, normalizeTeam, normalizeLeague, canonicalUrl, matchStatus, isTimeKnown, groupKey, matchDateGMT7, todayGMT7, addDaysToDateStr } from './lib/normalize.js';
import { scrapeHtml, parseBlvCardsFromHtml, parseJsonLdFromHtml, parseGoogleHosts } from './lib/firecrawl.js';
import { isStreamUrl, resolveStreamFromPage, probeStream } from './lib/stream.js';

export { isStreamUrl };

export const IOS_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
export const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function abortError() { const e = new Error('Crawl bị huỷ'); e.name = 'AbortError'; return e; }
function throwIfAborted(signal) { if (signal && signal.aborted) throw abortError(); }
// Ghi nguyên tử: tmp + rename, tránh mất file khi tiến trình bị giết giữa chừng.
export function writeJsonAtomic(filePath, data) {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}


// Lấy nhanh stream qua livingRoom cache + probe playlist thật (lib/stream.js). Trả URL string hoặc null.
export async function fastResolveStream(pageUrl) {
  if (!/^https?:/i.test(String(pageUrl || ''))) return null;
  try {
    const r = await resolveStreamFromPage(pageUrl, { headers: { 'User-Agent': IOS_USER_AGENT, Referer: pageUrl } });
    return r ? r.streamUrl : null;
  } catch { return null; }
}

// Browser dùng chung cho sniff (trước đây mỗi link mở 1 browser mới).
let sharedBrowserPromise = null;
async function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = puppeteer.launch({
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      protocolTimeout: 60000,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    }).catch((e) => { sharedBrowserPromise = null; throw e; });
  }
  return sharedBrowserPromise;
}
export async function closeSharedBrowser() {
  if (sharedBrowserPromise) { try { const b = await sharedBrowserPromise; await b.close(); } catch {} sharedBrowserPromise = null; }
}
const AD_HOST_RE = /doubleclick|googlesyndication|adservice|adsystem|tracking|analytics|googletag/i;

// Mở trang trận, gom ứng viên playlist, probe chọn link chạy được (.m3u8 trước .mpd, bỏ host quảng cáo).
export async function sniffStreamUrl(pageUrl, timeoutMs = 25000, opts = {}) {
  if (!/^https?:/i.test(String(pageUrl || ''))) return null;
  const signal = opts && opts.signal;
  throwIfAborted(signal);
  const fast = await fastResolveStream(pageUrl).catch(() => null);
  if (fast) return fast;
  let browser;
  try { browser = await getSharedBrowser(); } catch { return null; }
  let page = null;
  try {
    page = await browser.newPage();
    await page.setUserAgent(IOS_USER_AGENT).catch(() => {});
    await page.setViewport({ width: 1366, height: 768 }).catch(() => {});
    const candidates = [];
    const grab = (u) => {
      try {
        if (!isStreamUrl(u)) return;
        if (AD_HOST_RE.test(new URL(u).hostname)) return;
        if (!candidates.includes(u)) candidates.push(u);
      } catch {}
    };
    page.on('request', (req) => grab(req.url()));
    page.on('response', (res) => grab(res.url()));
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    const t0 = Date.now();
    let firstFoundAt = 0;
    while (Date.now() - t0 < timeoutMs) {
      throwIfAborted(signal);
      if (candidates.length && !firstFoundAt) firstFoundAt = Date.now();
      if (firstFoundAt && Date.now() - firstFoundAt > 3000) break;
      await page.evaluate(() => {
        document.querySelectorAll('video').forEach((v) => { v.muted = true; v.play().catch(() => {}); });
        document.querySelectorAll('.play-button,[class*="play" i]').forEach((el) => { try { el.click(); } catch {} });
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!candidates.length) return null;
    const ordered = [...candidates].sort((a, b) => {
      const am = /\.m3u8(\?|#|$)/i.test(a) ? 0 : 1;
      const bm = /\.m3u8(\?|#|$)/i.test(b) ? 0 : 1;
      return am - bm;
    });
    for (const c of ordered) {
      if (await probeStream(c, { headers: { Referer: pageUrl } }).catch(() => false)) return c;
    }
    return ordered[0];
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return null;
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// Log từng URL đã thử trong 1 lần crawl (để /api/crawl trả debug về client).
// tryParseUrl push vào đây, runCrawl đọc + xóa.
const attemptLog = [];
function logAttempt(source, url, strategy, rows, note = '') {
  const links = (rows || []).flatMap((m) => m.links || []).map((l) => l.url);
  attemptLog.push({
    source, url, strategy,
    count: (rows || []).length,
    sample: [...new Set(links)].slice(0, 3),
    note: String(note || '').slice(0, 600),
  });
}

async function crawlJsonLd(page, src) {
  const blobs = await page.$$eval('script[type="application/ld+json"]', (els) =>
    els.map((s) => s.textContent || '').filter(Boolean)
  );
  const found = [];
  for (const b of blobs) {
    try { found.push(...eventsFromJsonLd(JSON.parse(b))); } catch { /* skip block lỗi */ }
  }
  const pageUrl = page.url();
  return found.map((m) => ({ ...m, source: src.id, links: [{ label: 'Link 1', url: pageUrl }] }));
}

// Trang phù hợp = trang lịch có tên BLV (mỗi trận gán BLV cụ thể),
// chứ không phải trang SEO rỗng. Dùng làm tiêu chí chọn trang.
async function extractBlv(page) {
  const text = await page.evaluate(() => (document.body ? document.body.innerText : '').slice(0, 60000));
  const names = new Set();
  const re = /BLV\s+([A-ZÀ-Ỹa-zà-ỹ0-9.'-]{2,}(?:\s+[A-ZÀ-Ỹa-zà-ỹ0-9.'-]{1,20}){0,2})/g;
  let m;
  while ((m = re.exec(text)) && names.size < 30) {
    const n = m[1].trim().replace(/\s+/g, ' ');
    if (n.length >= 2 && n.length <= 30) names.add(n);
  }
  return [...names];
}

// Template kiểu socoliveo.tv: mỗi trận nhiều link, mỗi link gắn 1 BLV qua aria-label.
// Template xoilacd.tv tương tự; template mới: mọi <a href="/truc-tiep/...">, BLV trong text anchor, đội/giờ trong slug.
// leagueHints lấy từ heading/data-league quanh anchor (chỉ nhận giải đã biết ở bước normalizeLeague).
async function crawlBlvCards(page, src) {
  const items = await page.$$eval('a[href*="/truc-tiep/"]', (els) =>
    els.map((a) => {
      const hints = [];
      try {
        let el = a;
        for (let depth = 0; depth < 6 && el; depth++) {
          const dl = el.getAttribute && el.getAttribute('data-league');
          if (dl) hints.push(dl);
          el.querySelectorAll('h2,h3,h4,[data-league]').forEach((h) => {
            const t = (h.getAttribute('data-league') || h.textContent || '').trim().replace(/\s+/g, ' ');
            if (t && t.length <= 80) hints.push(t);
          });
          el = el.parentElement;
        }
      } catch {}
      return {
        label: a.getAttribute('aria-label') || '',
        text: (a.textContent || '').trim().replace(/\s+/g, ' '),
        texts: [...a.querySelectorAll('span')].map((sp) => (sp.textContent || '').trim()).filter(Boolean),
        imgs: [...a.querySelectorAll('img')].map((i) => (i.alt || '').trim()).filter(Boolean),
        leagueHints: hints.slice(0, 8),
        url: a.href
      };
    })
  );
  const withLeague = items.map((it) => ({ ...it, league: (it.leagueHints || []).map((h) => normalizeLeague(h)).find(Boolean) || '' }));
  const groups = buildBlvGroups(withLeague, src.id, src.name);
  const groupMap = new Map(groups.map((g) => [groupKey(g), g]));
  if (!groups.length) {
    // Fallback slug thuần: KHÔNG gán BLV vòng tròn (tên bịa là thông tin sai) — để "Link N" khi không đọc được.
    for (const it of items) {
      const s = parseMatchSlug(it.url);
      if (!s) continue;
      const blvName = pickBlvName([it.text, ...(it.texts || []), ...(it.imgs || [])]);
      const url = stripLinkSuffix(it.url);
      const key = groupKey({ home: s.home, away: s.away, kickoffISO: s.iso });
      if (!groupMap.has(key)) {
        const g = {
          home: s.home.trim(), away: s.away.trim(),
          league: normalizeLeague((it.leagueHints || []).join(' ')) || 'Tong hop',
          kickoffISO: s.iso, isLive: false, source: src.id, timeKnown: Boolean(s.timeKnown), links: []
        };
        groups.push(g);
        groupMap.set(key, g);
      }
      const g = groupMap.get(key);
      const ex = g.links.find((l) => canonicalUrl(l.url) === canonicalUrl(url));
      if (!ex) {
        g.links.push({ label: blvName ? 'BLV ' + blvName : 'Link ' + (g.links.length + 1), url });
        if (blvName && !g.blv) g.blv = blvName;
      } else if (blvName && !/^BLV /.test(ex.label)) {
        ex.label = 'BLV ' + blvName;
        if (!g.blv) g.blv = blvName;
      }
    }
  }
  return groups;
}

// Lọc host ứng viên từ kết quả tìm kiếm: giữ domain chứa từ khóa
// (socolive/gavang/xoilac...), loại big-tech/mạng xã hội, khử trùng.
// Chấm điểm trang lịch bằng HTML thô: nhiều link /truc-tiep/ + BLV = trang thật.
export function scoreScheduleHtml(html) {
  const t = String(html || '').toLowerCase();
  const links = (t.match(/\/truc-tiep\//g) || []).length;
  const blvs = (t.match(/blv/g) || []).length;
  return links * 2 + Math.min(blvs, 50);
}
// Probe rẻ song song mọi ứng viên (fetch timeout ngắn), sắp điểm giảm dần;
// lỗi mạng (DNS/chết hẳn) xếp cuối, score -1.
export async function probeCandidateDetails(urls, timeoutMs = 6000) {
  const list = [...new Set((urls || []).filter(Boolean))];
  const details = await Promise.all(list.map(async (url, idx) => {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': DESKTOP_USER_AGENT }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
      const html = await res.text().catch(() => '');
      return { url, idx, score: scoreScheduleHtml(html) + (res.ok ? 1 : 0), networkError: false, status: res.status };
    } catch {
      return { url, idx, score: -1, networkError: true, status: 0 };
    }
  }));
  details.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return details;
}
export async function probeCandidateUrls(urls, timeoutMs) {
  return (await probeCandidateDetails(urls, timeoutMs)).map((d) => d.url);
}
// Thống kê khoẻ/yếu từng domain (source|url) cho lần crawl sau.
export function recordDomainHealth(discovered, srcId, url, ok) {
  if (!discovered || !url) return;
  if (!discovered.__health || typeof discovered.__health !== 'object') discovered.__health = {};
  const key = srcId + '|' + url;
  const h = discovered.__health[key] || { ok: 0, fail: 0, lastOkAt: null, lastFailAt: null };
  if (ok) { h.ok++; h.lastOkAt = new Date().toISOString(); } else { h.fail++; h.lastFailAt = new Date().toISOString(); }
  discovered.__health[key] = h;
}

export function filterCandidateHosts(hosts, keyword) {
  const kw = String(keyword || '').toLowerCase();
  const blocked = /google|youtube|facebook|wikipedia|tiktok|twitter|instagram|reddit|bing\.com|duckduckgo|amazon|shopee|lazada/i;
  const seen = new Set();
  const out = [];
  for (let h of hosts) {
    h = String(h || '').toLowerCase().trim().replace(/^www\./, '');
    if (!h || seen.has(h)) continue;
    seen.add(h);
    if (!h.includes(kw)) continue;
    if (blocked.test(h)) continue;
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) continue;
    out.push(h);
    if (out.length >= 8) break;
  }
  return out;
}

function loadDiscovered() {
  try { return JSON.parse(fs.readFileSync('discovered.json', 'utf8')); }
  catch { return {}; }
}

function saveDiscovered(map) {
  try { writeJsonAtomic('discovered.json', map); } catch {}
}

// Lấy hostname từ 1 kết quả Bing: ưu tiên thẻ cite (domain hiển thị),
/// fallback giải mã tham số u= (base64url của URL thật trong link redirect /ck/a).
export function hostFromBingResult(href, cite) {
  const c = String(cite || '').replace(/^https?:\/\//i, '').split(/[\s›/]+/).filter(Boolean)[0] || '';
  const cleaned = c.replace(/^www\./i, '');
  if (cleaned.includes('.') && !cleaned.includes(' ')) return cleaned.toLowerCase();
  try {
    const u = new URL(href);
    const b64 = u.searchParams.get('u');
    if (b64) {
      const norm = b64.replace(/^a\d+/, '').replace(/-/g, '+').replace(/_/g, '/');
      return new URL(Buffer.from(norm, 'base64').toString('utf8')).hostname.toLowerCase();
    }
    return u.hostname.toLowerCase();
  } catch { return ''; }
}
// Google qua Firecrawl (vượt chặn bot): trả về URL theo đúng thứ tự Google xếp.
// Không cần browser. Trả [] nếu không có key Firecrawl hoặc lỗi.
async function discoverGoogle(src) {
  if (!src.discovery) return [];
  try {
    const html = await scrapeHtml(`https://www.google.com/search?q=${encodeURIComponent(src.discovery.query)}&num=10`);
    if (!html) return [];
    const g = parseGoogleHosts(html, src.discovery.keyword);
    console.log(`Discovery ${src.id} (google): ${g.join(', ') || 'khong co'}`);
    return g.map((h) => `https://${h}/`);
  } catch (e) {
    console.warn(`WARN discovery ${src.id} google loi: ${e.message}`);
    return [];
  }
}
// Bing trực tiếp (không cần key): dự phòng khi Google/Firecrawl lỗi.
async function discoverBing(browser, src) {
  if (!src.discovery) return [];
  const page = await browser.newPage();
  try {
    const q = encodeURIComponent(src.discovery.query);
    await page.goto(`https://www.bing.com/search?q=${q}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const rows = await page.$$eval('li.b_algo', (els) =>
      els.slice(0, 12).map((li) => ({
        href: (li.querySelector('h2 a') || {}).href || '',
        cite: (li.querySelector('cite') || {}).textContent?.trim() || ''
      }))
    );
    const hosts = rows.map((r) => hostFromBingResult(r.href, r.cite));
    const cands = filterCandidateHosts(hosts, src.discovery.keyword);
    console.log(`Discovery ${src.id} (bing): tim thay ${cands.length} domain (${cands.join(', ') || 'khong co'})`);
    return cands.map((h) => `https://${h}/`);
  } catch (e) {
    console.warn(`WARN discovery ${src.id} bing loi: ${e.message}`);
    return [];
  } finally {
    await page.close().catch(() => {});
  }
}

async function tryParseUrl(browser, src, url, signal) {
  throwIfAborted(signal);
  const page = await browser.newPage();
  try {
    // UA thật + viewport desktop: giảm tỉ lệ dính challenge Cloudflare.
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36').catch(() => {});
    await page.setViewport({ width: 1366, height: 768 }).catch(() => {});
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    // Site tự redirect bằng JS (vd socoliveo -> socoliven): đợi rồi bám theo URL cuối.
    await new Promise((r) => setTimeout(r, 2500));
    if (page.url() !== url) {
      await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }
    // Challenge Cloudflare ("Just a moment..."): đợi tối đa ~20s cho nó tự qua.
    for (let i = 0; i < 10; i++) {
      const t = await page.title().catch(() => '');
      if (!/just a moment|attention required|security challenge/i.test(t)) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throwIfAborted(signal);
    const finalUrl = page.url();
    // Chẩn đoán template ngay khi frame còn tươi (trước khi parse có thể redirect tiếp).
    const diag = await page.evaluate(() => {
      try {
        const tt = [...document.querySelectorAll('a[href*="truc-tiep"]')];
        const dd = document.querySelectorAll('a.dropdown-item').length;
        const aria = [...document.querySelectorAll('a[aria-label*="Tr"]')].slice(0, 2)
          .map((a) => (a.getAttribute('aria-label') || '').slice(0, 80));
        return JSON.stringify({
          title: document.title.slice(0, 60),
          finalUrl: location.href.slice(0, 100),
          trucTiep: tt.length,
          dropdownItem: dd,
          sample: tt.slice(0, 4).map((a) => a.href.slice(0, 120)),
          aria,
        });
      } catch (e) {
    if (e && e.name === 'AbortError') throw e; return 'diag-fail:' + e.message; }
    }).catch((e) => 'diag-fail:' + e.message);
    const blv = await extractBlv(page).catch(() => []);
    const tag = blv.length >= 3 ? `trang phù hợp (${blv.length} BLV)` : 'không thấy BLV (có thể là trang SEO)';
    // Thử lần lượt: card BLV (trang phù hợp) -> JSON-LD -> anchor chung.
    // Mỗi URL fallback có thể là template khác nhau nên thử hết.
    const viaBlv = await crawlBlvCards(page, src).catch(() => []);
    if (viaBlv.length) {
      console.log(`OK source ${src.id}: ${url} — trang phù hợp (${viaBlv.length} trận, có tên BLV)`);
      await page.close().catch(() => {});
      logAttempt(src.id, url, 'blv-cards', viaBlv);
      return viaBlv;
    }
    {
      const viaJson = await crawlJsonLd(page, src);
      if (viaJson.length) {
        console.log(`OK source ${src.id}: ${url} — ${tag}`);
        await page.close().catch(() => {});
        logAttempt(src.id, url, 'jsonld', viaJson, tag);
        return viaJson;
      }
    }
    // Đối với nguồn strategy blv, nếu không có BLV (trang SEO) thì không lấy fallback anchor bừa bãi
    if (src.strategy === 'blv' && blv.length < 3) {
      console.warn(`WARN source ${src.id}: ${url} khong thay tran (${tag}), thu tiep`);
      logAttempt(src.id, url, 'empty', [], tag + ' | final=' + finalUrl.slice(0, 100) + ' | ' + diag);
      await page.close().catch(() => {});
      const viaFire = await tryFirecrawl(src, url, finalUrl);
      if (viaFire.length) return viaFire;
      return [];
    }
    const items = await page.$$eval(src.linkSelector, (els) =>
      els.slice(0, 60).map((a) => ({
        text: (a.textContent || '').trim().replace(/\s+/g, ' '),
        url: a.href
      }))
    );
    const rows = items
      .filter((x) => /vs/i.test(x.text) && x.text.length < 120)
      .map((x) => {
        const parts = x.text.split(/vs|-/i).map((s) => s.trim());
        return {
          home: parts[0] || x.text,
          away: parts[1] || 'TBD',
          league: 'Tong hop',
          kickoffISO: new Date().toISOString(),
          isLive: /live|truc tiep/i.test(x.text),
          source: src.id,
          links: [{ label: 'Link 1', url: x.url }]
        };
      });
    await page.close().catch(() => {});
    if (rows.length) {
      console.log(`OK source ${src.id}: ${url} — ${tag}`);
      logAttempt(src.id, url, 'anchors', rows, tag);
      return rows;
    }
    console.warn(`WARN source ${src.id}: ${url} khong thay tran (${tag}), thu tiep`);
    logAttempt(src.id, url, 'empty', [], tag + ' | final=' + finalUrl.slice(0, 100) + ' | ' + diag);
    // Puppeteer trắng tay (challenge/timeout) -> thử Firecrawl Cloud nếu có key.
    const viaFire = await tryFirecrawl(src, url, finalUrl);
    if (viaFire.length) return viaFire;
    return [];
  } catch (e) {
    console.warn(`WARN source ${src.id} loi (${url}): ${e.message}`);
    await page.close().catch(() => {});
    logAttempt(src.id, url, 'error', [], e.message);
    // Lỗi navigation cũng thử Firecrawl.
    const viaFire = await tryFirecrawl(src, url, url);
    if (viaFire.length) return viaFire;
    return [];
  }
}

// Fallback cuối: lấy HTML qua Firecrawl Cloud API (vượt challenge),
// parse bằng cùng parser BLV/JSON-LD. Trả [] nếu không có key hoặc thất bại.
async function tryFirecrawl(src, url, pageUrl) {
  if (!process.env.FIRECRAWL_API_KEY) return [];
  try {
    const html = await scrapeHtml(url);
    if (!html) {
      logAttempt(src.id, url, 'firecrawl-error', [], 'API tra ve rong');
      return [];
    }
    const viaBlv = parseBlvCardsFromHtml(html, pageUrl, src);
    if (viaBlv.length) {
      console.log(`OK source ${src.id}: ${url} — firecrawl (${viaBlv.length} trận, có tên BLV)`);
      logAttempt(src.id, url, 'firecrawl', viaBlv);
      return viaBlv;
    }
    const viaJson = parseJsonLdFromHtml(html, pageUrl, src);
    if (viaJson.length) {
      console.log(`OK source ${src.id}: ${url} — firecrawl jsonld (${viaJson.length} trận)`);
      logAttempt(src.id, url, 'firecrawl-jsonld', viaJson);
      return viaJson;
    }
    logAttempt(src.id, url, 'firecrawl-empty', [], `html ${html.length} chars, khong parse duoc tran`);
    return [];
  } catch (e) {
    logAttempt(src.id, url, 'firecrawl-error', [], String((e && e.message) || e));
    return [];
  }
}

async function crawlSource(browser, src, discovered, signal) {
  throwIfAborted(signal);
  const googleUrls = await discoverGoogle(src);
  const hardUrls = [src.scheduleUrl, ...((discovered && discovered[src.id]) || []), ...(src.fallbacks || [])].filter(Boolean);
  const urls = [...googleUrls, ...hardUrls.filter((u) => !googleUrls.includes(u))];
  const attempted = new Set();
  const attemptList = async (list, skipNetworkError) => {
    const details = await probeCandidateDetails(list).catch(() => list.map((url, idx) => ({ url, idx, score: 0, networkError: false })));
    for (const d of details) {
      throwIfAborted(signal);
      if (attempted.has(d.url)) continue;
      if (skipNetworkError && d.networkError) { console.log('Probe ' + src.id + ': bỏ qua domain lỗi mạng ' + d.url); continue; }
      attempted.add(d.url);
      console.log('Probe ' + src.id + ': ' + d.url + ' score=' + d.score + (d.status ? ' http=' + d.status : ''));
      const rows = await tryParseUrl(browser, src, d.url, signal);
      recordDomainHealth(discovered, src.id, d.url, rows.length > 0);
      if (rows.length) {
        if (discovered) { discovered[src.id] = [d.url, ...((discovered[src.id] || [])).filter((u) => u !== d.url)].slice(0, 3); }
        return rows;
      }
    }
    return [];
  };
  let rows = await attemptList(urls, true);
  if (rows.length) return rows;
  rows = await attemptList(urls, false);
  if (rows.length) return rows;
  const cands = await discoverBing(browser, src);
  rows = await attemptList(cands, true);
  if (rows.length) return rows;
  rows = await attemptList(cands, false);
  return rows;
}

// Thay thế origin của các link Socolive bằng domain mới nhất
export function replaceMatchDomains(matches, newDomain, hostRe) {
  if (!newDomain || !Array.isArray(matches)) return matches;
  let targetOrigin = '';
  try {
    targetOrigin = new URL(newDomain).origin;
  } catch {
    return matches;
  }

  return matches.map((m) => {
    if (!Array.isArray(m.links)) return m;
    const links = m.links.map((l) => {
      try {
        const u = new URL(l.url);
        if ((hostRe || /(socolive|xoilac)/i).test(u.hostname)) {
          return {
            ...l,
            url: `${targetOrigin}${u.pathname}${u.search}${u.hash}`,
          };
        }
      } catch {}
      return l;
    });

    const seen = new Set();
    const uniqueLinks = [];
    for (const l of links) {
      const ck = canonicalUrl(l.url);
      if (!seen.has(ck)) {
        seen.add(ck);
        uniqueLinks.push(l);
      }
    }
    return { ...m, links: uniqueLinks };
  });
}

// Tự động cập nhật scheduleUrl trong sources.js
export function updateSourceScheduleUrl(filePath, sourceId, newUrl) {
  try {
    if (!fs.existsSync(filePath)) return;
    let fileContent = fs.readFileSync(filePath, 'utf8');
    const re = new RegExp(`(id:\\s*['"]${sourceId}['"][\\s\\S]*?scheduleUrl:\\s*['"])([^'"]+)(['"])`);
    if (re.test(fileContent)) {
      fileContent = fileContent.replace(re, `$1${newUrl}$3`);
      fs.writeFileSync(filePath, fileContent, 'utf8');
      console.log(`Auto-updated ${filePath} scheduleUrl -> ${newUrl}`);
    }
  } catch (e) {
    console.warn(`Could not update ${filePath}:`, e.message);
  }
}

// Trận mẫu/trỏ example.com, localhost, .local: không bao giờ vào matches.json production.
export function isPlaceholderMatch(m) {
  const links = (m && m.links) || [];
  if (!links.length) return false;
  return links.every((l) => {
    try {
      const h = new URL(l.url).hostname.toLowerCase();
      return h === 'example.com' || h.endsWith('.example.com') || h === 'localhost' || h.endsWith('.local');
    } catch { return true; }
  });
}
export function filterManualMatches(list) {
  return (list || []).filter((m) => m && normalizeTeam(m.home) && normalizeTeam(m.away) && !isPlaceholderMatch(m));
}
// Chỉ giữ trận cũ trong cửa sổ hôm nay..+3 ngày (GMT+7).
export function filterPrevMatches(list, nowMs = Date.now()) {
  const today = todayGMT7(nowMs);
  const last = addDaysToDateStr(today, 3);
  return (list || []).filter((m) => {
    if (!m || !normalizeTeam(m.home) || !normalizeTeam(m.away) || isPlaceholderMatch(m)) return false;
    const d = matchDateGMT7(m.kickoffISO);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today && d <= last;
  });
}
export function kickoffSortKey(m) {
  const t = new Date(m && m.kickoffISO).getTime();
  if (Number.isNaN(t)) return Infinity;
  return t + (isTimeKnown(m) ? 0 : 12 * 3600 * 1000);
}

// Gộp + gắn trạng thái cho danh sách trận (dùng cho cả kết quả crawl mới và dữ liệu cũ giữ lại).
export function prepareMatches(list, nowMs = Date.now()) {
  const merged = groupMatches(dedupeMatches(list || []));
  for (const m of merged) {
    m.timeKnown = isTimeKnown(m);
    m.status = matchStatus(m, nowMs);
    m.isLive = m.status === 'live';
  }
  merged.sort((a, b) => kickoffSortKey(a) - kickoffSortKey(b));
  return merged;
}

// Chạy toàn bộ quy trình crawl, trả về {count, debug}. opts.signal để Telegram /cancel huỷ thật.
export async function runCrawl(opts = {}) {
  const signal = opts && opts.signal;
  throwIfAborted(signal);
  attemptLog.length = 0;
  const discovered = loadDiscovered();
  let all = [];
  let crawlError = null;
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    for (const src of SOURCES) {
      throwIfAborted(signal);
      if (src.enabled === false) continue;
      const r = await crawlSource(browser, src, discovered, signal);
      console.log(src.id + ': ' + r.length + ' tran');
      all.push(...r);
    }
  } catch (e) {
    crawlError = e;
  } finally {
    await browser.close().catch(() => {});
  }
  saveDiscovered(discovered);
  if (crawlError) throw crawlError;
  throwIfAborted(signal);

  const winners = [];
  const debug = SOURCES.map((src) => {
    const tries = attemptLog.filter((a) => a.source === src.id);
    const won = tries.find((a) => a.count > 0);
    if (won && won.url) {
      try {
        const origin = new URL(won.url).origin;
        winners.push({ src, origin });
        if (src.scheduleUrl && new URL(src.scheduleUrl).origin !== origin) {
          updateSourceScheduleUrl('sources.js', src.id, origin + '/');
        }
      } catch {}
    }
    return { source: src.id, usedUrl: won ? won.url : null, strategy: won ? won.strategy : null, attempts: tries };
  });

  let manual = [];
  try { manual = JSON.parse(fs.readFileSync('manual-links.json', 'utf8')); } catch {}
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync('matches.json', 'utf8')); } catch {}
  const combined = [...all, ...filterManualMatches(manual), ...filterPrevMatches(prev)];
  let normalized = combined;
  for (const w of winners) {
    const re = new RegExp(w.src.id.replace(/[^a-z0-9]/gi, ''), 'i');
    normalized = replaceMatchDomains(normalized, w.origin, re);
  }
  const merged = prepareMatches(normalized);
  // Chốt chặn dữ liệu: crawl trượt (nguồn chết/đổi domain) không được ghi đè lịch bằng file rỗng.
  if (!merged.length && prev.length) {
    const fallback = prepareMatches(prev);
    if (fallback.length) {
      console.warn('Crawl không ra trận mới — giữ lại ' + fallback.length + ' trận cũ thay vì ghi file rỗng.');
      writeJsonAtomic('matches.json', fallback.slice(0, 100));
      return { count: Math.min(fallback.length, 100), debug, error: 'Crawl không ra trận mới — đã giữ dữ liệu cũ', keptPrev: true };
    }
  }
  if (!merged.length) {
    console.warn('Crawl không tìm thấy trận nào — không ghi đè matches.json.');
    return { count: 0, debug, error: 'Crawl không tìm thấy trận nào (nguồn có thể chết/đổi domain)' };
  }
  throwIfAborted(signal);

  for (const m of merged) {
    throwIfAborted(signal);
    if (m.status !== 'live' || !Array.isArray(m.links)) continue;
    for (const l of m.links) {
      if (!l.streamUrl && l.url) {
        try {
          const s = await fastResolveStream(l.url);
          if (s) {
            l.streamUrl = s;
            l.streamCheckedAt = new Date().toISOString();
            console.log('Auto-resolved stream: ' + m.home + ' vs ' + m.away + ' -> ' + s);
          }
        } catch {}
      }
    }
  }
  throwIfAborted(signal);
  const capped = merged.slice(0, 100);
  writeJsonAtomic('matches.json', capped);
  const count = capped.length;
  console.log('OK ghi ' + count + ' tran vao matches.json');
  await commitToGitHub('matches.json').catch((e) => console.log('GitHub push skip:', e.message));
  // Nhớ domain thắng qua các lần redeploy (đĩa Render là ephemeral, discovered.json cũng phải lên GitHub).
  await commitToGitHub('discovered.json').catch((e) => console.log('GitHub push discovered skip:', e.message));
  return { count, debug };
}

// Push file len GitHub (can GITHUB_TOKEN env var, scope repo)
export async function commitToGitHub(filePath) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return;
  const owner = 'thichcode', repo = 'find_football';
  const api = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`;
  const content = fs.readFileSync(filePath, 'utf8');
  const encoded = Buffer.from(content).toString('base64');
  let sha = '';
  try {
    const r = await fetch(api, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.v3+json' } });
    if (r.ok) { const d = await r.json(); sha = d.sha || ''; }
  } catch {}
  const body = { message: `sync: ${filePath} ${new Date().toISOString()}`, content: encoded };
  if (sha) body.sha = sha;
  const res = await fetch(api, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.v3+json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('GitHub ' + res.status);
}

// Chỉ chạy crawl khi gọi trực tiếp (node crawler.js), để test import được helper.
if ((process.argv[1] || '').replace(/\\/g, '/').endsWith('crawler.js')) {
  await runCrawl();
}
