import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTeam, groupMatches, buildBlvGroups, matchesQuery, matchStatus, filterMatches, matchDateGMT7, canonicalUrl, parseMatchSlug } from '../lib/normalize.js';
import { parseBlvCardsFromHtml } from '../lib/firecrawl.js';
import { streamCandidates, probeStream, resolveStreamFromPage, clearLivingRoomCache, isStreamUrl, normalizeRoomId } from '../lib/stream.js';
import { isPlaceholderMatch, filterManualMatches, filterPrevMatches, kickoffSortKey, scoreScheduleHtml, prepareMatches } from '../crawler.js';
import { isTomorrowMatch } from '../telegram.js';
import { SOURCES } from '../sources.js';

test('normalizeTeam: bỏ dấu + trim cuối (bug Samanod (EG) và Vålerenga)', () => {
  assert.equal(normalizeTeam('Samanod (EG)'), 'samanod eg');
  assert.equal(normalizeTeam('Vålerenga Fotball Elite'), normalizeTeam('valerenga fotball elite'));
  assert.equal(normalizeTeam('1. FC Köln'), '1 fc koln');
  assert.equal(normalizeTeam('FC Köln'), normalizeTeam('fc koln'));
  assert.equal(normalizeTeam('Việt Nam'), 'viet nam');
  assert.equal(normalizeTeam('Đà Nẵng'), 'da nang');
});

test('groupMatches gộp trận trùng từ slug và aria dù khác hoa/thường/dấu', () => {
  const slug = { home: 'zed fc', away: 'samanod eg', kickoffISO: '2026-11-09T00:00:00+07:00', timeKnown: false, links: [{ label: 'Link 1', url: 'https://x.tv/truc-tiep/zed-vs-samanod/' }] };
  const aria = { home: 'ZED FC', away: 'Samanod (EG)', kickoffISO: '2026-11-09T22:00:00+07:00', timeKnown: true, links: [{ label: 'BLV RAMBO', url: 'https://x.tv/truc-tiep/zed-vs-samanod/?blv=1' }] };
  const out = groupMatches([slug, aria]);
  assert.equal(out.length, 1);
  assert.equal(out[0].kickoffISO, '2026-11-09T22:00:00+07:00');
  assert.equal(out[0].timeKnown, true);
  assert.equal(out[0].links.length, 2);
  assert.equal(out[0].away, 'Samanod (EG)');
});

test('groupMatches gộp Vålerenga (có dấu) với valerenga (slug)', () => {
  const a = { home: 'kristiansund bk', away: 'valerenga fotball elite', kickoffISO: '2026-11-10T00:00:00+07:00', timeKnown: false, links: [] };
  const b = { home: 'Kristiansund BK', away: 'Vålerenga Fotball Elite', kickoffISO: '2026-11-10T01:00:00+07:00', timeKnown: true, links: [] };
  const out = groupMatches([a, b]);
  assert.equal(out.length, 1);
  assert.equal(out[0].away, 'Vålerenga Fotball Elite');
});

test('buildBlvGroups gộp slug không giờ với aria có giờ thành 1 trận', () => {
  const rows = buildBlvGroups([
    { label: '', text: 'Link 1', texts: [], imgs: [], url: 'https://x.tv/truc-tiep/everton-vs-man-united-06-09-2026/' },
    { label: 'BLV Link Trực Tiếp Everton vs Man United vào lúc 20:00 06/09/2026', text: '', texts: ['LION'], imgs: [], url: 'https://x.tv/truc-tiep/everton-vs-man-united-06-09-2026/?blv=9' },
  ], 'socolive', 'Socolive');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kickoffISO, '2026-09-06T20:00:00+07:00');
  assert.equal(rows[0].links.length, 2);
});

test('matchesQuery: alias MU, bỏ dấu, sửa sai nhẹ', () => {
  assert.equal(matchesQuery({ home: 'Manchester United', away: 'Arsenal', league: 'Ngoai Hang Anh' }, 'MU'), true);
  assert.equal(matchesQuery({ home: 'Kristiansund', away: 'Vålerenga' }, 'valerenga'), true);
  assert.equal(matchesQuery({ home: 'Việt Nam', away: 'Thái Lan' }, 'viet nam'), true);
  assert.equal(matchesQuery({ home: 'MU', away: 'Arsenal' }, 'arsenl'), true);
  assert.equal(matchesQuery({ home: 'MU', away: 'Arsenal' }, 'chelsea'), false);
});

test('matchStatus tính tại thời điểm nhìn, giờ chưa rõ là unknown', () => {
  const m = { kickoffISO: '2026-09-06T21:00:00+07:00', timeKnown: true };
  assert.equal(matchStatus(m, new Date('2026-09-06T20:00:00+07:00').getTime()), 'upcoming');
  assert.equal(matchStatus(m, new Date('2026-09-06T21:30:00+07:00').getTime()), 'live');
  assert.equal(matchStatus(m, new Date('2026-09-07T01:00:00+07:00').getTime()), 'finished');
  assert.equal(matchStatus({ kickoffISO: '2026-09-06T00:00:00+07:00', timeKnown: false }, new Date('2026-09-06T00:30:00+07:00').getTime()), 'unknown');
  const out = filterMatches([{ ...m, home: 'A', away: 'B', league: 'L' }], { onlyLive: true, now: new Date('2026-09-07T01:00:00+07:00').getTime() });
  assert.equal(out.length, 0);
});

test('matchDateGMT7 đổi đúng ngày khi ISO là UTC', () => {
  assert.equal(matchDateGMT7('2026-01-31T18:30:00Z'), '2026-02-01');
  assert.equal(matchDateGMT7('2026-02-01T16:59:00Z'), '2026-02-01');
});

test('canonicalUrl chuẩn hoá www/tracking/thứ tự query/trailing slash', () => {
  assert.equal(
    canonicalUrl('https://www.X.tv/a/b/?b=2&utm_source=z&a=1'),
    canonicalUrl('https://x.tv/a/b?a=1&b=2'),
  );
});

test('parseBlvCardsFromHtml nhận giải từ heading phía trên và giải mã &amp;', () => {
  const html = '<h2>Ngoại hạng Anh</h2>' +
    '<a href="https://x.tv/truc-tiep/mu-vs-arsenal-luc-2100-ngay-16-09-2026/?blv=1&amp;z=2">BLV A</a>';
  const rows = parseBlvCardsFromHtml(html, 'https://x.tv/', { id: 'socolive', name: 'Socolive' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].league, 'Ngoai Hang Anh');
  assert.match(rows[0].links[0].url, /blv=1/);
});

test('streamCandidates ưu tiên rewrite CDN + m3u8, giữ bản gốc làm dự phòng', () => {
  assert.deepEqual(streamCandidates('https://pull12.scstream.net/live/a.flv?x=1'), [
    'https://pull.niues.live/live/a.m3u8?x=1',
    'https://pull12.scstream.net/live/a.m3u8?x=1',
  ]);
  assert.equal(isStreamUrl('https://x/a.m3u8?tok=1'), true);
});

test('resolveStreamFromPage probe ứng viên và cache livingRoom 60s', async () => {
  clearLivingRoomCache();
  let livingRoomCalls = 0;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('livingRoom')) {
      livingRoomCalls++;
      return { ok: true, status: 200, json: async () => [{ id: '111', stream: 'https://pull9.scstream.net/live/a.flv?x=1' }] };
    }
    if (u.includes('pull.niues.live')) return { ok: false, status: 403, text: async () => 'forbidden' };
    if (u.includes('pull9.scstream.net')) return { ok: true, status: 200, text: async () => '#EXTM3U\n#EXTINF:6,\nseg.ts\n' };
    throw new Error('unexpected url ' + u);
  };
  const page = 'https://x.tv/truc-tiep/mu-vs-arsenal-09-11-2026/?blv=111';
  const r1 = await resolveStreamFromPage(page, { fetchImpl: fakeFetch });
  assert.equal(r1.probed, true);
  assert.equal(r1.streamUrl, 'https://pull9.scstream.net/live/a.m3u8?x=1');
  const r2 = await resolveStreamFromPage(page, { fetchImpl: fakeFetch });
  assert.equal(r2.streamUrl, r1.streamUrl);
  assert.equal(livingRoomCalls, 1);
  assert.equal(await probeStream('https://x.tv/not-a-playlist.m3u8', { fetchImpl: async () => ({ ok: true, text: async () => 'hello' }) }), false);
});

test('filterPrevMatches giữ hôm nay..+3 ngày, loại trận mẫu', () => {
  const now = new Date('2026-11-09T10:00:00+07:00').getTime();
  const list = [
    { home: 'Old', away: 'Team', kickoffISO: '2026-11-07T20:00:00+07:00', links: [{ url: 'https://x.tv/a' }] },
    { home: 'Today', away: 'Team', kickoffISO: '2026-11-09T22:00:00+07:00', links: [{ url: 'https://x.tv/a' }] },
    { home: 'Future', away: 'Team', kickoffISO: '2026-11-11T22:00:00+07:00', links: [{ url: 'https://x.tv/a' }] },
    { home: 'Viet Nam', away: 'Thai Lan', kickoffISO: '2026-11-09T19:30:00+07:00', links: [{ url: 'https://example.com/vn' }] },
  ];
  const out = filterPrevMatches(list, now);
  assert.deepEqual(out.map((m) => m.home), ['Today', 'Future']);
  assert.equal(isPlaceholderMatch(list[3]), true);
  assert.equal(filterManualMatches(list).some((m) => m.home === 'Viet Nam'), false);
});

test('kickoffSortKey đẩy trận chưa rõ giờ xuống giữa ngày', () => {
  const known = { kickoffISO: '2026-11-09T08:00:00+07:00', timeKnown: true };
  const unknown = { kickoffISO: '2026-11-09T00:00:00+07:00', timeKnown: false };
  assert.ok(kickoffSortKey(unknown) > kickoffSortKey(known));
});

test('scoreScheduleHtml chấm trang lịch thật cao hơn trang SEO', () => {
  const real = '<a href="/truc-tiep/a-vs-b/">BLV X</a>'.repeat(10);
  assert.ok(scoreScheduleHtml(real) > scoreScheduleHtml('<html>tin tuc</html>'));
});

test('isTomorrowMatch đúng qua ranh giới tháng/năm', () => {
  const jan31 = new Date('2026-01-31T20:00:00+07:00').getTime();
  assert.equal(isTomorrowMatch({ kickoffISO: '2026-02-01T19:00:00+07:00' }, jan31), true);
  assert.equal(isTomorrowMatch({ kickoffISO: '2026-01-31T19:00:00+07:00' }, jan31), false);
  const dec31 = new Date('2026-12-31T20:00:00+07:00').getTime();
  assert.equal(isTomorrowMatch({ kickoffISO: '2027-01-01T19:00:00+07:00' }, dec31), true);
});

test('parseMatchSlug chịu slug xoilac-net đuôi random + houseId + tiền tố cau-lac-bo-bong-da', () => {
  const url = 'https://xoilac-net.live/truc-tiep/arsenal-vs-cau-lac-bo-bong-da-bournemouth-luc-2100-ngay-13-12-2026-m2q15izx39xhe76?houseId=02456966';
  assert.deepEqual(parseMatchSlug(url), { home: 'arsenal', away: 'bournemouth', iso: '2026-12-13T21:00:00+07:00', timeKnown: true });
  const rows = buildBlvGroups([{ label: '', text: 'BLV TEST', texts: ['BLV TEST'], imgs: [], url }], 'xoilac', 'Xoilac');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].away, 'bournemouth');
});

test('normalizeRoomId bỏ số 0 đầu để houseId khớp id livingRoom dạng số', async () => {
  assert.equal(normalizeRoomId('02456966'), '2456966');
  assert.equal(normalizeRoomId(2456966), '2456966');
  clearLivingRoomCache();
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('livingRoom')) return { ok: true, status: 200, json: async () => [{ id: 2456966, stream: 'https://pull9.scstream.net/live/a.m3u8' }] };
    if (u.includes('pull9.scstream.net')) return { ok: true, status: 200, text: async () => '#EXTM3U\n' };
    throw new Error('unexpected ' + u);
  };
  const r = await resolveStreamFromPage('https://xoilac-net.live/truc-tiep/x-vs-y-luc2100-ngay-13-12-2026-abc123?houseId=02456966', { fetchImpl: fakeFetch });
  assert.equal(r.probed, true);
  assert.equal(r.streamUrl, 'https://pull9.scstream.net/live/a.m3u8');
});
test('prepareMatches (fallback giữ dữ liệu cũ) không làm rỗng lịch khi crawl trượt', () => {
  const prev = [
    { home: 'zed fc', away: 'samanod eg', kickoffISO: '2026-11-09T00:00:00+07:00', timeKnown: false, links: [{ url: 'https://x.tv/a' }] },
    { home: 'ZED FC', away: 'Samanod (EG)', kickoffISO: '2026-11-09T22:00:00+07:00', timeKnown: true, links: [{ url: 'https://x.tv/b' }] },
  ];
  const out = prepareMatches(prev, new Date('2026-11-09T12:00:00+07:00').getTime());
  assert.equal(out.length, 1);
  assert.equal(out[0].links.length, 2);
  assert.equal(out[0].status, 'upcoming');
});
test('nguồn xoilac có xoilac-net.live làm fallback (domain người dùng cung cấp)', () => {
  const xo = SOURCES.find((s) => s.id === 'xoilac');
  assert.ok(xo);
  assert.ok((xo.fallbacks || []).includes('https://xoilac-net.live/'));
});
