// app.js
import { matchesQuery, matchStatus, matchDateGMT7, todayGMT7, addDaysToDateStr } from './lib/normalize.js';
import { resolveStreamFromPage, fetchLivingRoom, matchLivingRooms } from './lib/stream.js';
let ALL = [];
let onlyLive = false;
const qEl = document.getElementById('q');
const liveBtn = document.getElementById('liveBtn');
const leagueEl = document.getElementById('league');
const sourceEl = document.getElementById('source');
const listEl = document.getElementById('list');
const dateEl = document.getElementById('dateFilter');
let dateMode = 'today';
function escHtml(v){ return String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function kickoffKey(m){ const t=new Date(m.kickoffISO).getTime(); return isNaN(t)?Infinity:t+(m.timeKnown===false?12*3600*1000:0); }

const SRC_NAMES = { socolive: 'Socolive', gavang: 'GavangTV', xoilac: 'Xoilac', manual: 'Link tay' };
const srcName = (id) => SRC_NAMES[id] || id;

// Lọc theo web: trận nào có ít nhất 1 link thuộc web đó (kể cả trận gộp link nhiều nguồn).
function matchHasSource(m, src) {
  if ((m.source || '') === src) return true;
  return (m.links || []).some((l) => {
    try { return new URL(l.url).hostname.toLowerCase().includes(src); } catch { return false; }
  });
}

function favs() { return JSON.parse(localStorage.getItem('favTeams') || '[]'); }
function toggleFav(t) {
  let f = favs();
  f = f.includes(t) ? f.filter((x) => x !== t) : [...f, t];
  localStorage.setItem('favTeams', JSON.stringify(f));
  render();
}

function googleUrl(m) {
  return 'https://www.google.com/search?q=' + encodeURIComponent(`${m.home} vs ${m.away} trực tiếp socolive gavang`);
}

function fmtTime(m) {
  const iso = (m && typeof m === 'object') ? m.kickoffISO : m;
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const dateStr = d.toLocaleString('vi-VN', { day: '2-digit', month: '2-digit' });
  if (m && typeof m === 'object' && m.timeKnown === false) return dateStr + ' · giờ chưa rõ';
  return d.toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
}

// Lưu danh sách BLV của trận để player.html có thể chuyển BLV hoặc auto-fallback khi lỗi
function saveMatchContext(match, activeLink) {
  try {
    localStorage.setItem('ff_match_context', JSON.stringify({
      title: `${match.home} vs ${match.away}`,
      activeUrl: activeLink ? activeLink.url : '',
      links: (match.links || []).map((l) => ({ label: l.label, url: l.url, streamUrl: l.streamUrl || '' })),
      at: Date.now(),
    }));
  } catch {}
}

function buildPlayerHref(match, link) {
  const title = `${match.home} vs ${match.away} (${link.label})`;
  const params = new URLSearchParams();
  if (link.streamUrl) params.set('src', link.streamUrl);
  params.set('t', title);
  if (link.url) params.set('page', link.url);
  return 'player.html?' + params.toString();
}

// Giải mã link stream từ trình duyệt (module dùng chung lib/stream.js: cache livingRoom + probe ứng viên).
async function resolveStreamFromClient(pageUrl, matchLinks) {
  try {
    const r = await resolveStreamFromPage(pageUrl, { matchLinks: matchLinks || [] });
    return r ? r.streamUrl : null;
  } catch (e) {
    console.warn('Client resolve error:', e);
    return null;
  }
}

// Xử lý nút Lấy link m3u8
async function handleGetLink(btn, pageUrl, title, match) {
  btn.disabled = true;
  btn.classList.add('loading');
  btn.textContent = '⏳ Đang lấy...';

  try {
    // 1. Thử giải mã trực tiếp từ client (tránh Cloudflare chặn server Render)
    let streamUrl = await resolveStreamFromClient(pageUrl, match.links);

    // 2. Nếu client chưa giải được, fallback gọi qua API server
    if (!streamUrl) {
      const res = await fetch('/api/sniff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: pageUrl }),
      });
      const data = await res.json().catch(() => ({}));
      if (data && data.streamUrl) streamUrl = data.streamUrl;
    } else {
      // Báo server lưu lại cache cho các thiết bị khác
      fetch('/api/sniff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: pageUrl, streamUrl }),
      }).catch(() => {});
    }

    if (streamUrl) {
      let matchedLink = null;
      // Cập nhật lại trong danh sách ALL
      for (const m of ALL) {
        for (const l of (m.links || [])) {
          if (l.url === pageUrl) {
            l.streamUrl = streamUrl;
            l.streamCheckedAt = new Date().toISOString();
            if (m === match) matchedLink = l;
          }
        }
      }

      // Tạo nút Phát thay thế nút Get link
      const playA = document.createElement('a');
      playA.className = 'play-btn-link';
      playA.href = `player.html?src=${encodeURIComponent(streamUrl)}&t=${encodeURIComponent(title)}&page=${encodeURIComponent(pageUrl)}`;
      playA.target = '_blank';
      playA.rel = 'noopener';
      playA.title = 'Phát stream m3u8 trên Player';
      playA.textContent = '▶ Phát';
      playA.onclick = () => saveMatchContext(match, matchedLink || { url: pageUrl, streamUrl });
      btn.replaceWith(playA);
    } else {
      btn.classList.remove('loading');
      btn.classList.add('error');
      btn.disabled = false;
      btn.textContent = '❌ Thử lại';
      alert('Chưa dò được stream m3u8 cho BLV này (có thể BLV chưa lên sóng hoặc server chưa mở luồng). Bạn thử lại sau hoặc bấm tên BLV để mở trang web.');
    }
  } catch (err) {
    btn.classList.remove('loading');
    btn.classList.add('error');
    btn.disabled = false;
    btn.textContent = '❌ Thử lại';
    alert('Lỗi lấy stream: ' + err.message);
  }
}

function render() {
  const q = qEl.value.trim();
  const lg = leagueEl.value;
  const sc = sourceEl.value;
  const f = favs();
  const today = todayGMT7();
  const tomorrow = addDaysToDateStr(today, 1);
  const rows = ALL.filter((m) => {
    const md = matchDateGMT7(m.kickoffISO);
    if (dateMode === 'today' && md !== today) return false;
    if (dateMode === 'tomorrow' && md !== tomorrow) return false;
    if (onlyLive && matchStatus(m) !== 'live') return false;
    if (lg !== 'all' && m.league !== lg) return false;
    if (sc !== 'all' && !matchHasSource(m, sc)) return false;
    if (q && !matchesQuery(m, q)) return false;
    return true;
  }).sort((a, b) => kickoffKey(a) - kickoffKey(b));

  if (!rows.length) {
    if (dateMode === 'today' && ALL.length) {
      const dates = [...new Set(ALL.map((m) => matchDateGMT7(m.kickoffISO)).filter(Boolean))].sort();
      const range = dates.length ? ` (dữ liệu hiện có: ${dates[0]}${dates.length > 1 ? ' → ' + dates[dates.length - 1] : ''})` : '';
      listEl.innerHTML = `<p id="emptyMsg">Chưa có trận nào cho hôm nay (${today})${escHtml(range)}. Bấm <b>↻ Refresh</b> để cập nhật lịch mới hoặc chọn <b>Mọi ngày</b> để xem.</p>`;
    } else {
      listEl.innerHTML = '<p id="emptyMsg">Không có trận. Thử xóa filter.</p>';
    }
  } else {
    listEl.innerHTML = '';
  }
  for (const m of rows) {
    const div = document.createElement('div');
    div.className = 'card';
    const star = f.includes(m.home) ? '★' : '☆';
    const liveBadge = matchStatus(m) === 'live' ? '<span class="live">🔴 LIVE</span> ' : '';
    const bestLink = (m.links || []).find((l) => l.streamUrl) || (m.links || [])[0];
    const watchNowHtml = bestLink
      ? `<a class="watch-now-btn${bestLink.streamUrl ? '' : ' probe-mode'}" href="${escHtml(buildPlayerHref(m, bestLink))}" target="_blank" rel="noopener" title="${bestLink.streamUrl ? 'Xem ngay stream đã sẵn sàng' : 'Mở Player và tự động dò BLV đang phát'}">▶ Xem ngay</a>`
      : '';
    div.innerHTML = '<span class="fav" data-t="' + escHtml(m.home) + '">' + star + '</span>' +
      '<div>' + liveBadge + '<b>' + escHtml(fmtTime(m)) + '</b> — ' + escHtml(m.home) + ' vs ' + escHtml(m.away) + ' <small>(' + escHtml(m.league || '') + ')</small>' + watchNowHtml + '</div>' +
      '<div class="links-row"></div>';

    const watchBtn = div.querySelector('.watch-now-btn');
    if (watchBtn && bestLink) {
      watchBtn.onclick = () => saveMatchContext(m, bestLink);
    }

    const linksRow = div.querySelector('.links-row');
    for (const l of (m.links || [])) {
      const title = m.home + ' vs ' + m.away + ' (' + l.label + ')';
      const tag = document.createElement('span');
      tag.className = 'play-tag';

      const webA = document.createElement('a');
      webA.className = 'web-link';
      webA.href = l.url;
      webA.target = '_blank';
      webA.rel = 'noopener';
      webA.title = 'Mở trang web';
      webA.textContent = l.label;
      tag.appendChild(webA);

      if (l.streamUrl) {
        const playA = document.createElement('a');
        playA.className = 'play-btn-link';
        playA.href = buildPlayerHref(m, l);
        playA.target = '_blank';
        playA.rel = 'noopener';
        playA.title = 'Phát stream m3u8 trên Player' + (l.streamCheckedAt ? ' (kiểm tra lúc ' + l.streamCheckedAt + ')' : '');
        playA.textContent = '▶ Phát';
        playA.onclick = () => saveMatchContext(m, l);
        tag.appendChild(playA);
      } else {
        const getBtn = document.createElement('button');
        getBtn.className = 'get-btn';
        getBtn.title = 'Lấy link m3u8 để phát';
        getBtn.textContent = '⚡ Lấy m3u8';
        getBtn.onclick = () => handleGetLink(getBtn, l.url, title, m);
        tag.appendChild(getBtn);
      }

      linksRow.appendChild(tag);
    }

    const gA = document.createElement('a');
    gA.className = 'google-link';
    gA.href = googleUrl(m);
    gA.target = '_blank';
    gA.rel = 'noopener';
    gA.textContent = '🔍 Google';
    linksRow.appendChild(gA);

    div.querySelector('.fav').onclick = (e) => toggleFav(e.currentTarget.dataset.t);
    listEl.appendChild(div);
  }
}

// Tự động đối chiếu 1 lần với livingRoom để bật sẵn nút ▶ Phát cho mọi BLV đang live.
async function autoMatchLiveStreams() {
  try {
    const rows = await fetchLivingRoom({ timeoutMs: 6000 });
    const count = matchLivingRooms(ALL, rows);
    if (count > 0) render();
  } catch (e) {
    console.warn('autoMatchLiveStreams skip:', e && e.message);
  }
}

// Nếu hôm nay chưa có trận nào và server đang crawl nền -> thông báo + tự reload khi xong.
let bgPollTimer = null;
async function watchBackgroundCrawlIfEmpty() {
  if (bgPollTimer) return;
  const today = todayGMT7();
  const hasToday = ALL.some((m) => matchDateGMT7(m.kickoffISO) === today);
  if (hasToday) return;
  try {
    const st = await fetch('/api/crawl-status').then((r) => r.json()).catch(() => null);
    if (!st || !st.crawling) return;
    const msg = document.getElementById('emptyMsg');
    if (msg) msg.innerHTML = '⏳ Server đang tự động crawl lịch đấu mới... Trang sẽ tự cập nhật khi xong.';
    bgPollTimer = setInterval(async () => {
      const cur = await fetch('/api/crawl-status').then((r) => r.json()).catch(() => null);
      if (!cur || !cur.crawling) {
        clearInterval(bgPollTimer);
        bgPollTimer = null;
        await load();
      }
    }, 5000);
  } catch {}
}

async function load() {
  const res = await fetch('matches.json?_=' + Date.now());
  ALL = await res.json();
  const leagues = [...new Set(ALL.map((m) => m.league))];
  leagueEl.innerHTML = '<option value="all">Mọi giải</option>' + leagues.map((l) => `<option>${l}</option>`).join('');
  const srcIds = [...new Set(ALL.map((m) => m.source).filter(Boolean))];
  sourceEl.innerHTML = '<option value="all">Mọi web</option>' + srcIds.map((s) => `<option value="${s}">${srcName(s)}</option>`).join('');
  render();
  autoMatchLiveStreams();
  watchBackgroundCrawlIfEmpty();
}

qEl.oninput = render;
if (dateEl) dateEl.onchange = () => { dateMode = dateEl.value || 'today'; render(); };
leagueEl.onchange = render;
sourceEl.onchange = render;
liveBtn.onclick = () => { onlyLive = !onlyLive; liveBtn.style.borderColor = onlyLive ? '#e53e3e' : '#333'; render(); };
document.getElementById('refresh').onclick = async (e) => {
  const btn = e.target;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Đang crawl...';
  try {
    const res = await fetch('/api/crawl', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.status !== 409 && !res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    let stillCrawling = false;
    if (data.started || res.status === 409) {
      let tries = 0;
      while (tries < 150) {
        await new Promise((r) => setTimeout(r, 3000));
        tries++;
        btn.textContent = `⏳ Đang crawl... ${tries * 3}s`;
        const st = await fetch('/api/crawl-status').then((r) => r.json()).catch(() => ({ crawling: false }));
        stillCrawling = !!st.crawling;
        if (!stillCrawling) {
          await load();
          const errMsg = st.lastCrawl && st.lastCrawl.error ? `\nLưu ý: ${st.lastCrawl.error}` : '';
          alert(`Crawl xong: ${ALL.length} trận${errMsg}`);
          return;
        }
      }
    }
    await load();
    if (stillCrawling) {
      alert('Server vẫn đang crawl nền (hơi lâu). Hãy đợi thêm rồi bấm F5 tải lại trang.');
    } else {
      alert(`Crawl xong: ${ALL.length} trận`);
    }
  } catch (err) {
    alert('Crawl lỗi — bạn đang mở web bằng node server.js (npm start) chưa? ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};
load();
