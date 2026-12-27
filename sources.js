// sources.js — đổi URL/selector khi site đổi HTML, crawler vẫn chạy được
// Verify 2026-11-07: socolive9.icu và socolivef.me là domain sống chính thức (socolivenp.top đã chết -> đã bỏ khỏi fallbacks).
// Template dùng window.streamData & API biz.vnres.co hoặc pull.niues.live/niur.live cho HLS stream (.m3u8).
// Nguồn 2 (xoilac): cùng template card BLV/slug, domain dò qua discovery + probe điểm thật trước khi crawl sâu.
export const SOURCES = [
  {
    id: 'socolive',
    name: 'Socolive',
    scheduleUrl: 'https://socolivef.me/',
    strategy: 'blv',
    linkSelector: 'a',
    fallbacks: [
      'https://socolivef.me/',
      'https://socolive.channel/',
      'https://socolive9.icu/',
      'https://socolivezo.top/',
      'https://socolive7.cc/',
    ],
    discovery: { query: 'socolive trực tiếp bóng đá blv', keyword: 'socolive' },
  },
  {
    id: 'xoilac',
    name: 'Xoilac',
    scheduleUrl: 'https://xoilac-tv.app/',
    strategy: 'blv',
    linkSelector: 'a',
    fallbacks: [
      'https://xoilac-net.live/',
    ],
    discovery: { query: 'xoilac trực tiếp bóng đá blv', keyword: 'xoilac' },
  },
];
