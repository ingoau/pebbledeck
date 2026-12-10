var test = require('node:test');
var assert = require('node:assert/strict');
var config = require('../src/pkjs/config');

function memoryStorage() {
  var data = {};
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
    setItem: function (k, v) { data[k] = String(v); }
  };
}

test('load uses the watch ID for a new install and keeps it', function () {
  var storage = memoryStorage();
  var a = config.load(storage, 'abcd1234ef');
  var b = config.load(storage, 'somethingelse');
  assert.equal(a.deviceId, 'abcd1234ef');
  assert.equal(b.deviceId, 'abcd1234ef');
  assert.equal(a.port, 16630);
  assert.equal(a.token, '');
  assert.equal(a.touchMode, 'left');
});

test('load makes up an ID if the watch has none', function () {
  var a = config.load(memoryStorage(), null);
  assert.match(a.deviceId, /^[a-z0-9]{12}$/);
});

test('sanitize rejects bad values', function () {
  var base = config.defaults('abcd1234');
  var out = config.sanitize({ host: ' 10.0.0.2 ', port: 'abc', touchMode: 'sideways', deviceId: 'a-b', vibrate: 0 }, base);
  assert.equal(out.host, '10.0.0.2');
  assert.equal(out.port, 16630);
  assert.equal(out.touchMode, 'left');
  assert.equal(out.deviceId, 'abcd1234');
  assert.equal(out.vibrate, false);
});

test('sanitize tidies the token and device ID', function () {
  var out = config.sanitize({ token: ' k7qx m2pd 9w4h t3na ', deviceId: 'MyWatch01' }, config.defaults('x'));
  assert.equal(out.token, 'K7QX-M2PD-9W4H-T3NA');
  assert.equal(out.deviceId, 'mywatch01');
});

test('parseResponse handles encoded, plain, empty and junk responses', function () {
  var cfg = { host: 'a b', touchMode: 'all' };
  assert.deepEqual(config.parseResponse(encodeURIComponent(JSON.stringify(cfg))), cfg);
  assert.deepEqual(config.parseResponse(JSON.stringify(cfg)), cfg);
  assert.equal(config.parseResponse(''), null);
  assert.equal(config.parseResponse('%%%'), null);
});

test('buildPage produces a data URI that embeds the settings safely', function () {
  var settings = config.defaults('abcd1234');
  settings.host = '</script><script>alert(1)</script>';
  settings.token = '</script>';
  var url = config.buildPage(settings, true);
  assert.match(url, /^data:text\/html;charset=utf-8,/);
  var html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  assert.ok(html.indexOf('</script><script>alert(1)') === -1);
  assert.equal(html.split('</script>').length, 2, 'only the closing tag of the page script');
  assert.ok(html.indexOf('return_to') !== -1);
  assert.ok(html.indexOf('probe:true') !== -1, 'test connection only probes');
});

test('the settings page script parses', function () {
  var url = config.buildPage(config.defaults('abcd1234'), false);
  var html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  var script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(function () { new Function(script); });
});
