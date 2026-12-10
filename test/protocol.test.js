var test = require('node:test');
var assert = require('node:assert/strict');
var protocol = require('../src/pkjs/protocol');

test('buildUrl accepts hosts, host:port, IPv6 and full URLs', function () {
  assert.equal(protocol.buildUrl('192.168.1.5', 16630), 'ws://192.168.1.5:16630/ws');
  assert.equal(protocol.buildUrl(' mac.local ', ''), 'ws://mac.local:16630/ws');
  assert.equal(protocol.buildUrl('mac.local:2000', 16630), 'ws://mac.local:2000/ws');
  assert.equal(protocol.buildUrl('http://10.0.0.1/foo', 3000), 'ws://10.0.0.1:3000/ws');
  assert.equal(protocol.buildUrl('fd7a:115c::1', 16630), 'ws://[fd7a:115c::1]:16630/ws');
  assert.equal(protocol.buildUrl('[::1]:99', 16630), 'ws://[::1]:99/ws');
  assert.equal(protocol.buildUrl('ws://a:1', 16630), 'ws://a:1/ws');
  assert.equal(protocol.buildUrl('wss://a:1/custom', 16630), 'wss://a:1/custom');
  assert.equal(protocol.buildUrl('ws://a:1/', 16630), 'ws://a:1/ws');
  assert.equal(protocol.buildUrl('https://deck.example', 443), 'wss://deck.example:443/ws');
  assert.equal(protocol.buildUrl('https://deck.example:8443/x', 16630), 'wss://deck.example:8443/ws');
  assert.equal(protocol.buildUrl('', 16630), null);
});

test('cleanToken formats 16-character tokens and leaves others alone', function () {
  assert.equal(protocol.cleanToken('k7qxm2pd9w4ht3na'), 'K7QX-M2PD-9W4H-T3NA');
  assert.equal(protocol.cleanToken('K7QX-M2PD 9W4H-T3NA'), 'K7QX-M2PD-9W4H-T3NA');
  assert.equal(protocol.cleanToken(' short '), 'short');
  assert.equal(protocol.cleanToken(undefined), '');
});

test('base64ToBytes decodes, including long input', function () {
  assert.deepEqual(protocol.base64ToBytes('AAEC/w=='), [0, 1, 2, 255]);
  var big = Buffer.alloc(4000, 7);
  big[3999] = 200;
  var bytes = protocol.base64ToBytes(big.toString('base64'));
  assert.equal(bytes.length, 4000);
  assert.equal(bytes[0], 7);
  assert.equal(bytes[3999], 200);
});

test('truncateUtf8 never splits a character', function () {
  assert.equal(protocol.truncateUtf8('héllo', 2), 'h');
  assert.equal(protocol.truncateUtf8('héllo', 3), 'hé');
  assert.equal(protocol.truncateUtf8('a😀b', 4), 'a');
  assert.equal(protocol.truncateUtf8('a😀b', 5), 'a😀');
});

test('parseTile validates the key and the image size', function () {
  var img = Buffer.alloc(16, 0xc3).toString('base64');
  assert.deepEqual(protocol.parseTile({ t: 'tile', k: 2, bg: 0xff0000 }, 16), { key: 2, bg: 0xff0000, bytes: null });
  var tile = protocol.parseTile({ t: 'tile', k: 8, bg: 0, img: img }, 16);
  assert.equal(tile.bytes.length, 16);
  assert.equal(protocol.parseTile({ t: 'tile', k: 8, bg: 0, img: img }, 25).bytes, null, 'wrong size dropped');
  assert.equal(protocol.parseTile({ t: 'tile', k: 8, img: img }, 0).bytes, null, 'no images expected');
  assert.equal(protocol.parseTile({ t: 'tile', k: 9 }, 16), null);
  assert.equal(protocol.parseTile({ t: 'tile', k: 1.5 }, 16), null);
  assert.equal(protocol.parseTile({ t: 'tile', k: '1' }, 16), null);
});

test('imageBytes matches the watch formats', function () {
  assert.equal(protocol.imageBytes({ side: 45, format: protocol.ImageFormat.COLOR }), 2025);
  assert.equal(protocol.imageBytes({ side: 45, format: protocol.ImageFormat.MONO }), 6 * 45);
  assert.equal(protocol.imageBytes(null), 0);
});

test('device IDs and names', function () {
  assert.equal(protocol.deviceIdFromToken('0123456789ABCDEF0123456789abcdef'), '0123456789abcdef');
  assert.equal(protocol.deviceIdFromToken('abc'), null);
  assert.equal(protocol.deviceIdFromToken(undefined), null);
  assert.equal(protocol.watchName('basalt'), 'Pebble Time');
  assert.equal(protocol.watchName('gabbro'), 'Pebble Round 2');
  assert.equal(protocol.watchName(null), 'Pebble');
});

test('parseMessage only accepts typed objects', function () {
  assert.deepEqual(protocol.parseMessage('{"t":"ping"}'), { t: 'ping' });
  assert.equal(protocol.parseMessage('{"x":1}'), null);
  assert.equal(protocol.parseMessage('nope'), null);
  assert.equal(protocol.parseMessage('null'), null);
});
