// tests/test-sniff.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isStreamUrl, fastResolveStream } from '../crawler.js';
import { matchLivingRooms } from '../lib/stream.js';

test('isStreamUrl nhận .m3u8/.mpd kèm query', () => {
  assert.equal(isStreamUrl('https://pull.niues.live/live/x.m3u8?auth_key=123'), true);
  assert.equal(isStreamUrl('https://cdn/x/stream.mpd'), true);
  assert.equal(isStreamUrl('https://socoliven.tv/truc-tiep/mu-vs-arsenal/?blv=1'), false);
  assert.equal(isStreamUrl(''), false);
  assert.equal(isStreamUrl(null), false);
});

test('fastResolveStream an toàn khi URL rỗng hoặc sai cú pháp', async () => {
  assert.equal(await fastResolveStream(''), null);
  assert.equal(await fastResolveStream('not-a-url'), null);
  assert.equal(await fastResolveStream(null), null);
});

test('matchLivingRooms khớp hàng loạt BLV theo blv/houseId và chuẩn hóa 0 đầu', () => {
  const matches = [
    {
      home: 'MU',
      away: 'Arsenal',
      links: [
        { label: 'Link 1', url: 'https://socolivef.me/truc-tiep/mu-vs-arsenal/' },
        { label: 'BLV A', url: 'https://socolivef.me/truc-tiep/mu-vs-arsenal/?blv=0109053' },
        { label: 'BLV B', url: 'https://xoilac-net.live/truc-tiep/mu-vs-arsenal/?houseId=999999', streamUrl: 'https://old.live/a.m3u8' },
      ],
    },
  ];
  const rooms = [
    { id: '109053', stream: 'https://pull06.scstream.net/live/stream-9912135_lhd.flv?auth_key=abc' },
    { id: '999999', stream: 'https://pull06.scstream.net/live/stream-999999_lhd.flv?auth_key=xyz' },
  ];
  const count = matchLivingRooms(matches, rooms);
  assert.equal(count, 1);
  assert.equal(matches[0].links[0].streamUrl, undefined);
  assert.equal(matches[0].links[1].streamUrl, 'https://pull.niues.live/live/stream-9912135_lhd.m3u8?auth_key=abc');
  assert.equal(matches[0].links[2].streamUrl, 'https://old.live/a.m3u8');
});
