/*
 * Client for the PebbleDeck OpenDeck plugin, over WebSocket.
 *
 * The plugin listens on ws://<computer>:16630/ws. The phone says hello with
 * the pairing token, the watch's ID and what images the watch can show; the
 * plugin answers with a welcome and then sends a tile per key. Key and dial
 * presses are acknowledged once they've reached OpenDeck.
 */
var protocol = require('./protocol');

var PING_INTERVAL_MS = 10000;     // the plugin drops phones silent for 35s
var WATCHDOG_TIMEOUT_MS = 25000;  // the plugin pings every 10s
var RETRY_MIN_MS = 1000;
var RETRY_MAX_MS = 15000;
var CONNECT_TIMEOUT_MS = 8000;    // WebSocket open plus the plugin's welcome

/**
 * @param {object} opts
 * @param {string} opts.url        ws:// URL of the plugin
 * @param {string} opts.token      pairing token
 * @param {string} opts.deviceId   stable ID of this watch
 * @param {string} opts.name       name to show in OpenDeck
 * @param {object} [opts.caps]     { side, format } of the watch's images
 * @param {function} [opts.WebSocket]  WebSocket constructor (defaults to the global)
 * @param {function} [opts.log]
 * Callbacks (all optional): onStatus(status, text), onTile(msg),
 * onAck(entry, ok) where entry is { kind: 'key'|'dial', key, down }.
 */
function DeckClient(opts) {
  this.opts = opts;
  this.WebSocket = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
  this.log = opts.log || function () {};
  this.onStatus = opts.onStatus || function () {};
  this.onTile = opts.onTile || function () {};
  this.onAck = opts.onAck || function () {};

  this.caps = opts.caps || null;
  this.ws = null;
  this.welcomed = false;
  this.stopped = true;
  this.retryDelay = RETRY_MIN_MS;
  this.retryTimer = null;
  this.pingTimer = null;
  this.connectTimer = null;
  this.lastReceived = 0;
  this.seq = 0;
  this.pending = {};  // seq -> entry, until acked
  this.held = {};     // key index (or 'dial') -> true while pressed
}

DeckClient.prototype.start = function () {
  this.stopped = false;
  this.retryDelay = RETRY_MIN_MS;
  this._connect();
};

DeckClient.prototype.stop = function () {
  this.stopped = true;
  if (this.retryTimer) {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
  if (this.isConnected()) this.releaseAll();
  this._teardown();
};

DeckClient.prototype.isConnected = function () {
  return !!(this.ws && this.welcomed);
};

/** Release every key (and the dial) pressed and not released yet. */
DeckClient.prototype.releaseAll = function () {
  var held = [];
  for (var k in this.held) {
    if (Object.prototype.hasOwnProperty.call(this.held, k)) held.push(k);
  }
  for (var i = 0; i < held.length; i++) {
    if (held[i] === 'dial') this.sendDial(false);
    else this.sendKey(+held[i], false);
  }
  return held.length;
};

DeckClient.prototype._press = function (msg, entry) {
  if (!this.isConnected()) return false;
  this.seq++;
  msg.seq = this.seq;
  if (!this._send(msg)) return false;
  this.pending[this.seq] = entry;
  var id = entry.kind === 'dial' ? 'dial' : entry.key;
  if (entry.down) this.held[id] = true;
  else delete this.held[id];
  return true;
};

/** Press (down=true) or release key `key`. */
DeckClient.prototype.sendKey = function (key, down) {
  return this._press({ t: 'key', k: key, down: !!down }, { kind: 'key', key: key, down: !!down });
};

/** Press or release the dial (the watch's Back button). */
DeckClient.prototype.sendDial = function (down) {
  return this._press({ t: 'dial', down: !!down }, { kind: 'dial', down: !!down });
};

/** The watch reported what images it can show. */
DeckClient.prototype.setCaps = function (caps) {
  this.caps = caps;
  // Once the hello is out (it may have gone without caps), the plugin
  // takes caps even before it has answered.
  if (this.ws && this.helloSent) this._send({ t: 'caps', side: caps.side, fmt: caps.format });
};

DeckClient.prototype._status = function (status, text) {
  this.onStatus(status, text);
};

DeckClient.prototype._displayUrl = function () {
  return this.opts.url.replace(/^wss?:\/\//, '').replace(/\/ws$/, '').replace(/\/$/, '');
};

DeckClient.prototype._connect = function () {
  var self = this;
  this.retryTimer = null;
  if (this.stopped) return;
  if (!this.WebSocket) {
    this._status(protocol.Status.ERROR, 'WebSocket is not available');
    return;
  }

  this._status(protocol.Status.CONNECTING, 'Connecting to ' + this._displayUrl() + '...');
  var ws;
  try {
    ws = new this.WebSocket(this.opts.url);
  } catch (e) {
    this.log('websocket create failed: ' + e);
    this._scheduleReconnect('Invalid computer address');
    return;
  }
  this.ws = ws;
  this.welcomed = false;
  this.helloSent = false;
  this.pending = {};
  this.held = {};
  // A connect to an unreachable address can hang for minutes; give up sooner.
  this.connectTimer = setTimeout(function () {
    self.connectTimer = null;
    if (self.ws !== ws) return;
    self.log('connect timed out');
    self._teardown();
    self._scheduleReconnect('Can\'t reach PebbleDeck at ' + self._displayUrl());
  }, CONNECT_TIMEOUT_MS);

  ws.onopen = function () {
    if (self.ws !== ws) return;
    self.log('connected to ' + self.opts.url);
    self.lastReceived = Date.now();
    var hello = {
      t: 'hello',
      v: protocol.PROTOCOL_VERSION,
      token: self.opts.token,
      id: self.opts.deviceId,
      name: self.opts.name
    };
    if (self.caps) {
      hello.side = self.caps.side;
      hello.fmt = self.caps.format;
    }
    self._send(hello);
    self.helloSent = true;
    self.pingTimer = setInterval(function () { self._tick(); }, PING_INTERVAL_MS);
  };
  ws.onmessage = function (event) {
    if (self.ws !== ws) return;
    self.lastReceived = Date.now();
    var msg = protocol.parseMessage(event.data);
    if (!msg) return;
    try {
      self._handle(msg);
    } catch (e) {
      self.log('error handling ' + msg.t + ': ' + e);
    }
  };
  ws.onerror = function (event) {
    if (self.ws !== ws) return;
    self.log('websocket error' + (event && event.message ? ': ' + event.message : ''));
  };
  ws.onclose = function () {
    if (self.ws !== ws) return;
    self.log('websocket closed');
    var wasConnected = self.welcomed;
    self._teardown();
    self._scheduleReconnect(wasConnected ? 'Connection to the computer lost' :
      'Can\'t reach PebbleDeck at ' + self._displayUrl());
  };
};

DeckClient.prototype._teardown = function () {
  if (this.pingTimer) {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
  if (this.connectTimer) {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }
  var ws = this.ws;
  this.ws = null;
  this.welcomed = false;
  this.helloSent = false;
  this.pending = {};
  this.held = {};
  if (ws) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch (e) {
      // already closed
    }
  }
};

/** Give up for good (until the settings change): retrying can't help. */
DeckClient.prototype._fail = function (text) {
  this.stopped = true;
  this._teardown();
  this._status(protocol.Status.ERROR, text);
};

DeckClient.prototype._scheduleReconnect = function (reason) {
  var self = this;
  if (this.stopped || this.retryTimer) return;
  var wait = this.retryDelay;
  this.retryDelay = Math.min(RETRY_MAX_MS, this.retryDelay * 2);
  this._status(protocol.Status.ERROR, reason + '. Retrying...');
  this.retryTimer = setTimeout(function () { self._connect(); }, wait);
};

DeckClient.prototype._tick = function () {
  if (!this.ws) return;
  if (Date.now() - this.lastReceived > WATCHDOG_TIMEOUT_MS) {
    this.log('plugin stopped responding');
    this._teardown();
    this._scheduleReconnect('The computer stopped responding');
    return;
  }
  this._send({ t: 'ping' });
};

DeckClient.prototype._send = function (msg) {
  if (!this.ws) return false;
  try {
    this.ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    this.log('send failed: ' + e);
    return false;
  }
};

DeckClient.prototype._handle = function (msg) {
  switch (msg.t) {
    case 'welcome':
      if (this.welcomed) break;
      this.welcomed = true;
      this.retryDelay = RETRY_MIN_MS;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.log('welcome, device ' + msg.device);
      this._status(protocol.Status.CONNECTED, 'Connected');
      break;

    case 'tile':
      if (this.welcomed) this.onTile(msg);
      break;

    case 'ack':
      var entry = this.pending[msg.seq];
      if (entry) {
        delete this.pending[msg.seq];
        this.onAck(entry, msg.ok !== false);
      }
      break;

    case 'error':
      this.log('plugin error ' + msg.code + ': ' + msg.msg);
      if (msg.code === 'token') {
        this._fail('Wrong pairing token. Check it in the PebbleDeck settings on your phone.');
      } else {
        this._teardown();
        this._scheduleReconnect('PebbleDeck refused the connection: ' + (msg.msg || msg.code));
      }
      break;

    case 'bye':
      // Another connection for this watch took over (e.g. the Pebble app
      // restarted this script); don't fight it.
      this.log('plugin said bye: ' + msg.msg);
      this._fail('Disconnected: ' + (msg.msg || 'replaced by another connection'));
      break;

    default:
      // ping and anything newer need no handling.
      break;
  }
};

module.exports = {
  DeckClient: DeckClient,
  PING_INTERVAL_MS: PING_INTERVAL_MS,
  WATCHDOG_TIMEOUT_MS: WATCHDOG_TIMEOUT_MS
};
