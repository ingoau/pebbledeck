/*
 * Tests for the phone glue (src/pkjs/index.js): the message queues to the
 * watch, driven through fakes of the Pebble, WebSocket and localStorage APIs.
 */
var test = require('node:test');
var assert = require('node:assert/strict');

function FakeSocket(url) {
  this.url = url;
  this.sent = [];
  FakeSocket.last = this;
}
FakeSocket.prototype.send = function (data) { this.sent.push(JSON.parse(data)); };
FakeSocket.prototype.close = function () {};
FakeSocket.prototype.recv = function (msg) { this.onmessage && this.onmessage({ data: JSON.stringify(msg) }); };

/* Load a fresh copy of index.js with fakes installed. */
function setup(t, settings) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  var store = settings ? { 'pebbledeck.settings': JSON.stringify(settings) } : {};
  var listeners = {};
  var watch = { sent: [] };   // messages to the watch, each { dict, ok, fail }
  global.localStorage = {
    getItem: function (k) { return store[k] || null; },
    setItem: function (k, v) { store[k] = v; }
  };
  global.WebSocket = FakeSocket;
  global.Pebble = {
    addEventListener: function (name, fn) { listeners[name] = fn; },
    sendAppMessage: function (dict, ok, fail) { watch.sent.push({ dict: dict, ok: ok, fail: fail }); },
    getActiveWatchInfo: function () { return { platform: 'basalt' }; },
    getWatchToken: function () { return '0123456789abcdef0123456789abcdef'; },
    openURL: function () {}
  };
  var origLog = console.log;
  console.log = function () {};
  t.after(function () {
    console.log = origLog;
    delete global.Pebble;
    delete global.WebSocket;
    delete global.localStorage;
  });
  delete require.cache[require.resolve('../src/pkjs/index.js')];
  require('../src/pkjs/index.js');

  watch.last = function () { return watch.sent[watch.sent.length - 1]; };
  /* Acknowledge messages until one matching `stop` is the newest unanswered. */
  watch.ackUntil = function (stop) {
    for (var guard = 0; guard < 50; guard++) {
      var m = watch.last();
      if (!m || m.done) return null;
      if (stop && stop(m.dict)) return m;
      m.done = true;
      m.ok();
    }
    throw new Error('ackUntil ran away');
  };
  watch.fail = function (m) { m.done = true; m.fail({}); };
  return { listeners: listeners, watch: watch, tick: function (ms) { t.mock.timers.tick(ms); } };
}

/* A 4x4 colour image (16 bytes) as the plugin sends it. */
var IMAGE = Buffer.alloc(16, 0xc3).toString('base64');
var IMAGE2 = Buffer.alloc(16, 0xf0).toString('base64');

function tile(key, img, bg) {
  var m = { t: 'tile', k: key, bg: bg || 0 };
  if (img) m.img = img;
  return m;
}

/* Start up with a watch that takes 4x4 colour images. */
function connected(t, extra) {
  var settings = { host: '127.0.0.1', token: 'AAAA-BBBB-CCCC-DDDD', deviceId: 'watch1' };
  for (var k in extra || {}) settings[k] = extra[k];
  var c = setup(t, settings);
  c.listeners.ready();
  c.watch.ackUntil();
  c.listeners.appmessage({ payload: { READY: 1, IMG_SIZE: 4, IMG_FORMAT: 8 } });
  c.watch.ackUntil();
  var ws = FakeSocket.last;
  ws.onopen();
  ws.recv({ t: 'welcome', v: 1, device: 'pb-watch1' });
  c.watch.ackUntil();
  c.ws = ws;
  return c;
}

function isImage(slot) {
  return function (dict) { return dict.IMG_SLOT === slot; };
}

function sentTo(c, pred) {
  return c.watch.sent.filter(function (m) { return pred(m.dict); });
}

test('says hello with the token, the watch ID and the image size the watch reports', function (t) {
  var c = connected(t);
  assert.deepEqual(c.ws.sent[0], {
    t: 'hello', v: 1, token: 'AAAA-BBBB-CCCC-DDDD', id: 'watch1', name: 'Pebble Time', side: 4, fmt: 8
  });
});

test('a new install uses the watch token as its ID', function (t) {
  var c = setup(t, null);
  c.listeners.ready();
  var stored = JSON.parse(global.localStorage.getItem('pebbledeck.settings'));
  assert.equal(stored.deviceId, '0123456789abcdef');
});

test('asks for settings when the address or token is missing', function (t) {
  var c = setup(t, { host: '10.0.0.1', token: '' });
  c.listeners.ready();
  c.watch.ackUntil();
  var status = sentTo(c, function (d) { return d.STATUS !== undefined; });
  assert.equal(status[status.length - 1].dict.STATUS, 0);
  assert.equal(FakeSocket.last && FakeSocket.last.url === 'ws://10.0.0.1:16630/ws', false);
});

test('tiles become a colour update and an image', function (t) {
  var c = connected(t);
  c.ws.recv(tile(2, null, 0xff0000));
  c.ws.recv(tile(5, IMAGE));
  var msgs = [];
  for (var guard = 0; guard < 10 && !c.watch.last().done; guard++) {
    var m = c.watch.last();
    msgs.push(m.dict);
    m.done = true;
    m.ok();
  }
  assert.deepEqual(msgs[0], { SLOT: 2, BG_COLOR: 0xff0000 });
  assert.deepEqual(msgs[1], { SLOT: 5, BG_COLOR: 0 });
  assert.equal(msgs[2].IMG_SLOT, 5);
  assert.equal(msgs[2].IMG_DATA.length, 16);
  // Same tile again: nothing to send.
  c.ws.recv(tile(5, IMAGE));
  assert.equal(c.watch.last().done, true);
  // The image goes away when the key loses it.
  c.ws.recv(tile(5, null, 0));
  assert.deepEqual(c.watch.ackUntil(isImage(5)).dict, { IMG_SLOT: 5 });
});

test('images of the wrong size are not sent to the watch', function (t) {
  var c = connected(t);
  c.ws.recv(tile(1, Buffer.alloc(25, 1).toString('base64')));
  c.watch.ackUntil();
  assert.equal(sentTo(c, function (d) { return d.IMG_DATA; }).length, 0);
});

test('an image that never reaches the watch is sent again on the next update', function (t) {
  var c = connected(t);
  c.ws.recv(tile(0, IMAGE));
  var img = c.watch.ackUntil(isImage(0));
  assert.ok(img.dict.IMG_DATA);
  for (var i = 1; i <= 3; i++) {
    c.watch.fail(c.watch.last());
    c.tick(150 * i);
  }
  assert.equal(c.watch.last().done, true);   // dropped after 3 tries

  c.ws.recv(tile(0, IMAGE));                 // same picture as before
  assert.ok(c.watch.ackUntil(isImage(0)), 'image resent');
});

test('colour updates and status go before queued images', function (t) {
  var c = connected(t);
  c.ws.recv(tile(0, IMAGE));
  c.ws.recv(tile(1, IMAGE));
  c.watch.ackUntil(isImage(0));              // image 0 in flight, image 1 queued
  c.ws.recv(tile(2, IMAGE, 0x0000ff));
  c.watch.ackUntil(function () { return true; });
  var order = [];
  for (var guard = 0; guard < 20 && !c.watch.last().done; guard++) {
    var m = c.watch.last();
    order.push(m.dict.IMG_SLOT !== undefined ? 'img' + m.dict.IMG_SLOT : 'slot' + m.dict.SLOT);
    m.done = true;
    m.ok();
  }
  assert.deepEqual(order, ['img0', 'slot2', 'img1', 'img2']);
});

test('a click presses and releases the key and buzzes once OpenDeck has it', function (t) {
  var c = connected(t);
  c.listeners.appmessage({ payload: { BUTTON: 5, PRESSED: 2 } });
  var keys = c.ws.sent.filter(function (m) { return m.t === 'key'; });
  assert.deepEqual(keys.map(function (m) { return [m.k, m.down]; }), [[5, true], [5, false]]);
  c.ws.recv({ t: 'ack', seq: keys[0].seq, ok: true });
  c.ws.recv({ t: 'ack', seq: keys[1].seq, ok: true });
  var vibes = sentTo(c, function (d) { return d.VIBE !== undefined; });
  assert.deepEqual(vibes.map(function (m) { return m.dict.VIBE; }), [1]);
});

test('no confirmation buzz with vibration off, but errors still buzz', function (t) {
  var c = connected(t, { vibrate: false });
  c.listeners.appmessage({ payload: { BUTTON: 5, PRESSED: 1 } });
  var key = c.ws.sent[c.ws.sent.length - 1];
  c.ws.recv({ t: 'ack', seq: key.seq, ok: true });
  assert.equal(sentTo(c, function (d) { return d.VIBE !== undefined; }).length, 0);
  c.listeners.appmessage({ payload: { BUTTON: 4, PRESSED: 1 } });
  key = c.ws.sent[c.ws.sent.length - 1];
  c.ws.recv({ t: 'ack', seq: key.seq, ok: false });
  assert.deepEqual(sentTo(c, function (d) { return d.VIBE !== undefined; }).map(function (m) { return m.dict.VIBE; }), [3]);
});

test('Back presses and releases the dial', function (t) {
  var c = connected(t);
  c.listeners.appmessage({ payload: { DIAL: 2 } });
  var dial = c.ws.sent.filter(function (m) { return m.t === 'dial'; });
  assert.deepEqual(dial.map(function (m) { return m.down; }), [true, false]);
  c.ws.recv({ t: 'ack', seq: dial[0].seq, ok: true });
  assert.equal(sentTo(c, function (d) { return d.VIBE !== undefined; })[0].dict.VIBE, 2);
});

test('presses while disconnected buzz an error', function (t) {
  var c = connected(t);
  c.ws.onclose();
  c.listeners.appmessage({ payload: { BUTTON: 0, PRESSED: 2 } });
  c.listeners.appmessage({ payload: { DIAL: 2 } });
  c.watch.ackUntil();
  assert.equal(sentTo(c, function (d) { return d.VIBE === 3; }).length, 2);
});

test('a resync from the watch releases held keys and resends everything', function (t) {
  var c = connected(t);
  c.ws.recv(tile(0, IMAGE));
  c.ws.recv(tile(1, null, 0x00ff00));
  c.watch.ackUntil();
  c.listeners.appmessage({ payload: { BUTTON: 4, PRESSED: 1 } });
  var before = c.watch.sent.length;
  c.listeners.appmessage({ payload: { READY: 1, IMG_SIZE: 4, IMG_FORMAT: 8 } });
  var last = c.ws.sent[c.ws.sent.length - 1];
  assert.deepEqual([last.t, last.k, last.down], ['key', 4, false]);
  c.watch.ackUntil();
  var resent = c.watch.sent.slice(before).map(function (m) { return m.dict; });
  assert.ok(resent.some(function (d) { return d.CLEAR; }));
  assert.ok(resent.some(function (d) { return d.SLOT === 1 && d.BG_COLOR === 0x00ff00; }));
  assert.ok(resent.some(function (d) { return d.IMG_SLOT === 0 && d.IMG_DATA; }));
});

test('new image caps from the watch are passed to the plugin', function (t) {
  var c = connected(t);
  c.listeners.appmessage({ payload: { READY: 1, IMG_SIZE: 6, IMG_FORMAT: 1 } });
  assert.deepEqual(c.ws.sent[c.ws.sent.length - 1], { t: 'caps', side: 6, fmt: 1 });
});

test('saving new settings reconnects; saving the same ones does not', function (t) {
  var c = connected(t);
  var sockets = FakeSocket.last;
  c.listeners.webviewclosed({ response: encodeURIComponent(JSON.stringify({ touchMode: 'all' })) });
  assert.equal(FakeSocket.last, sockets);
  c.listeners.webviewclosed({ response: encodeURIComponent(JSON.stringify({ token: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' })) });
  assert.notEqual(FakeSocket.last, sockets);
  FakeSocket.last.onopen();
  assert.equal(FakeSocket.last.sent[0].token, 'ZZZZ-ZZZZ-ZZZZ-ZZZZ');
});

test('the watch answering our READY does not trigger a full resend', function (t) {
  var c = connected(t);
  c.ws.recv(tile(0, IMAGE));
  c.watch.ackUntil();
  var before = c.watch.sent.length;
  c.listeners.appmessage({ payload: { READY: 2, IMG_SIZE: 4, IMG_FORMAT: 8 } });
  c.watch.ackUntil();
  var sent = c.watch.sent.slice(before).map(function (m) { return m.dict; });
  assert.ok(!sent.some(function (d) { return d.CLEAR || d.IMG_SLOT !== undefined; }));
});

test('a colour update or CLEAR that never arrives is sent again', function (t) {
  var c = connected(t);
  c.ws.recv(tile(2, null, 0x0000ff));
  var m = c.watch.ackUntil(function (d) { return d.SLOT === 2; });
  for (var i = 0; i < 3; i++) {
    c.watch.fail(m);
    c.tick(1000);
    m = c.watch.last();
  }
  c.watch.ackUntil();
  c.ws.recv(tile(2, null, 0x0000ff));
  assert.ok(c.watch.ackUntil(function (d) { return d.SLOT === 2; }), 'colour resent');
  c.watch.ackUntil();

  // A lost CLEAR (on resync) leaves every key unknown, so images go again.
  c.ws.recv(tile(0, IMAGE));
  c.watch.ackUntil();
  c.listeners.appmessage({ payload: { READY: 1, IMG_SIZE: 4, IMG_FORMAT: 8 } });
  m = c.watch.ackUntil(function (d) { return d.CLEAR; });
  for (var j = 0; j < 3; j++) {
    c.watch.fail(m);
    c.tick(1000);
    m = c.watch.last();
  }
  var afterDrop = c.watch.sent.length;
  c.ws.recv(tile(1, IMAGE2));
  c.watch.ackUntil();
  c.ws.recv(tile(0, IMAGE));
  c.ws.recv(tile(1, IMAGE2));
  c.watch.ackUntil();
  var images = c.watch.sent.slice(afterDrop).map(function (x) { return x.dict.IMG_SLOT; });
  assert.ok(images.indexOf(0) !== -1, 'image 0 sent again');
  assert.equal(images.filter(function (k) { return k === 1; }).length, 1, 'image 1 sent once');
});

test('a send the phone app never answers times out instead of stalling', function (t) {
  var c = connected(t);
  c.ws.recv(tile(3, null, 0x00ff00));
  var stuck = c.watch.last();
  assert.equal(stuck.dict.SLOT, 3);
  c.tick(10000);
  c.tick(200);
  assert.notEqual(c.watch.last(), stuck, 'tried again');
  stuck.ok();   // a late callback is ignored
  c.watch.ackUntil();
});
