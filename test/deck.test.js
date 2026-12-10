/*
 * Tests for the plugin client (src/pkjs/deck.js) against a fake WebSocket.
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var deck = require('../src/pkjs/deck');
var protocol = require('../src/pkjs/protocol');

function FakeSocket(url) {
  this.url = url;
  this.sent = [];
  this.closed = false;
  FakeSocket.all.push(this);
}
FakeSocket.all = [];
FakeSocket.prototype.send = function (data) { this.sent.push(JSON.parse(data)); };
FakeSocket.prototype.close = function () { this.closed = true; };
FakeSocket.prototype.recv = function (msg) { this.onmessage({ data: JSON.stringify(msg) }); };

function setup(t, extra) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  FakeSocket.all = [];
  var events = { status: [], tiles: [], acks: [] };
  var opts = {
    url: 'ws://10.0.0.1:16630/ws',
    token: 'AAAA-BBBB-CCCC-DDDD',
    deviceId: 'watch1234',
    name: 'Pebble Time',
    caps: { side: 45, format: 8 },
    WebSocket: FakeSocket,
    onStatus: function (s, text) { events.status.push([s, text]); },
    onTile: function (m) { events.tiles.push(m); },
    onAck: function (entry, ok) { events.acks.push([entry, ok]); }
  };
  for (var k in extra || {}) opts[k] = extra[k];
  var client = new deck.DeckClient(opts);
  client.start();
  var ws = FakeSocket.all[0];
  return { client: client, ws: ws, events: events, tick: function (ms) { t.mock.timers.tick(ms); } };
}

function welcome(c) {
  c.ws.onopen();
  c.ws.recv({ t: 'welcome', v: 1, device: 'pb-watch1234' });
}

test('says hello with the token, watch ID, name and caps', function (t) {
  var c = setup(t);
  c.ws.onopen();
  assert.deepEqual(c.ws.sent[0], {
    t: 'hello', v: 1, token: 'AAAA-BBBB-CCCC-DDDD', id: 'watch1234', name: 'Pebble Time', side: 45, fmt: 8
  });
  assert.equal(c.client.isConnected(), false, 'not until the welcome');
  c.ws.recv({ t: 'welcome', v: 1, device: 'pb-watch1234' });
  assert.equal(c.client.isConnected(), true);
  assert.deepEqual(c.events.status[c.events.status.length - 1], [protocol.Status.CONNECTED, 'Connected']);
});

test('hello leaves out caps the watch has not reported yet', function (t) {
  var c = setup(t, { caps: null });
  c.ws.onopen();
  assert.equal(c.ws.sent[0].side, undefined);
  c.ws.recv({ t: 'welcome' });
  c.client.setCaps({ side: 30, format: 1 });
  assert.deepEqual(c.ws.sent[1], { t: 'caps', side: 30, fmt: 1 });
});

test('caps reported between the hello and the welcome still reach the plugin', function (t) {
  var c = setup(t, { caps: null });
  c.client.setCaps({ side: 30, format: 1 });
  assert.equal(c.ws.sent.length, 0, 'nothing before the socket opens');
  c.ws.onopen();
  assert.equal(c.ws.sent[0].side, 30, 'went with the hello');
});

test('caps reported after the hello but before the welcome are sent', function (t) {
  var c = setup(t, { caps: null });
  c.ws.onopen();
  c.client.setCaps({ side: 30, format: 1 });
  assert.deepEqual(c.ws.sent[1], { t: 'caps', side: 30, fmt: 1 });
});

test('key and dial presses carry sequence numbers and get acked', function (t) {
  var c = setup(t);
  welcome(c);
  assert.ok(c.client.sendKey(4, true));
  assert.ok(c.client.sendDial(true));
  assert.deepEqual(c.ws.sent[1], { t: 'key', k: 4, down: true, seq: 1 });
  assert.deepEqual(c.ws.sent[2], { t: 'dial', down: true, seq: 2 });
  c.ws.recv({ t: 'ack', seq: 2, ok: true });
  c.ws.recv({ t: 'ack', seq: 1, ok: false });
  c.ws.recv({ t: 'ack', seq: 1, ok: true });   // duplicate: ignored
  assert.deepEqual(c.events.acks, [
    [{ kind: 'dial', down: true }, true],
    [{ kind: 'key', key: 4, down: true }, false]
  ]);
});

test('releaseAll lets go of held keys and the dial', function (t) {
  var c = setup(t);
  welcome(c);
  c.client.sendKey(1, true);
  c.client.sendKey(2, true);
  c.client.sendKey(2, false);
  c.client.sendDial(true);
  assert.equal(c.client.releaseAll(), 2);
  var tail = c.ws.sent.slice(-2);
  assert.deepEqual(tail.map(function (m) { return [m.t, m.k, m.down]; }), [['key', 1, false], ['dial', undefined, false]]);
  assert.equal(c.client.releaseAll(), 0);
});

test('presses are refused until connected', function (t) {
  var c = setup(t);
  c.ws.onopen();
  assert.equal(c.client.sendKey(0, true), false);
  assert.equal(c.ws.sent.length, 1);
});

test('tiles are passed on only after the welcome', function (t) {
  var c = setup(t);
  c.ws.onopen();
  c.ws.recv({ t: 'tile', k: 0, bg: 1 });
  welcome(c);
  c.ws.recv({ t: 'tile', k: 1, bg: 2 });
  assert.deepEqual(c.events.tiles, [{ t: 'tile', k: 1, bg: 2 }]);
});

test('a wrong token stops retrying', function (t) {
  var c = setup(t);
  c.ws.onopen();
  c.ws.recv({ t: 'error', code: 'token', msg: 'Wrong pairing token' });
  c.tick(60000);
  assert.equal(FakeSocket.all.length, 1, 'no reconnect');
  var last = c.events.status[c.events.status.length - 1];
  assert.equal(last[0], protocol.Status.ERROR);
  assert.match(last[1], /token/);
});

test('being replaced by another connection stops retrying', function (t) {
  var c = setup(t);
  welcome(c);
  c.ws.recv({ t: 'bye', msg: 'Connected from somewhere else' });
  c.tick(60000);
  assert.equal(FakeSocket.all.length, 1);
});

test('reconnects with backoff when the connection drops', function (t) {
  var c = setup(t);
  welcome(c);
  c.ws.onclose();
  assert.match(c.events.status[c.events.status.length - 1][1], /lost/);
  c.tick(1000);
  assert.equal(FakeSocket.all.length, 2);
  FakeSocket.all[1].onclose();
  c.tick(1999);
  assert.equal(FakeSocket.all.length, 2);
  c.tick(1);
  assert.equal(FakeSocket.all.length, 3);
});

test('pings, and reconnects when the plugin goes quiet', function (t) {
  var c = setup(t);
  welcome(c);
  c.tick(deck.PING_INTERVAL_MS);
  assert.deepEqual(c.ws.sent[c.ws.sent.length - 1], { t: 'ping' });
  c.ws.recv({ t: 'ping' });
  c.tick(deck.PING_INTERVAL_MS * 2);
  assert.equal(c.ws.closed, false);
  c.tick(deck.WATCHDOG_TIMEOUT_MS);
  assert.equal(c.ws.closed, true);
  c.tick(1000);
  assert.equal(FakeSocket.all.length, 2);
});

test('gives up on a connection that never gets a welcome', function (t) {
  var c = setup(t);
  c.ws.onopen();
  c.tick(8000);
  assert.equal(c.ws.closed, true);
  assert.match(c.events.status[c.events.status.length - 1][1], /Can't reach PebbleDeck at 10\.0\.0\.1:16630/);
});

test('stop releases held keys and closes', function (t) {
  var c = setup(t);
  welcome(c);
  c.client.sendKey(3, true);
  c.client.stop();
  assert.deepEqual(c.ws.sent[c.ws.sent.length - 1], { t: 'key', k: 3, down: false, seq: 2 });
  assert.equal(c.ws.closed, true);
  c.tick(60000);
  assert.equal(FakeSocket.all.length, 1);
});
