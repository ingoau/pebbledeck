/*
 * Pure helpers for the PebbleDeck plugin protocol and the watch <-> phone
 * message format. No Pebble or network APIs in here so the module can be
 * unit tested with Node.
 *
 * Phone <-> plugin messages are JSON objects over WebSocket, with the type
 * in "t". See plugin/src/server.rs for the other side.
 */

/* Must match the enums in src/c/pebbledeck.c */
var Status = {
  UNCONFIGURED: 0,
  CONNECTING: 1,
  CONNECTED: 2,
  ERROR: 3
};

var Vibe = {
  NONE: 0,
  CONFIRM: 1,
  DIAL: 2,
  ERROR: 3
};

var TouchMode = {
  off: 0,
  left: 1,
  all: 2
};

/** READY values from the watch (see pebbledeck.c). */
var Ready = {
  RESYNC: 1,  // started or got the phone back: resend everything
  REPLY: 2    // answering our READY
};

var Press = {
  UP: 0,
  DOWN: 1,
  CLICK: 2
};

/* Image formats the watch reports (must match IMG_FORMAT in pebbledeck.c). */
var ImageFormat = { MONO: 1, COLOR: 8 };

var GRID_COLUMNS = 3;
var GRID_ROWS = 3;
var KEY_COUNT = GRID_COLUMNS * GRID_ROWS;

var DEFAULT_PORT = 16630;
var PROTOCOL_VERSION = 1;

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode base64 into an array of byte values. Invalid characters are skipped. */
function base64ToBytes(input) {
  var bytes = [];
  var buffer = 0;
  var bits = 0;
  var str = String(input || '');
  for (var i = 0; i < str.length; i++) {
    var c = str[i];
    if (c === '=') break;
    var v = B64.indexOf(c);
    if (v === -1) continue;
    buffer = ((buffer << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

/** Truncate `str` so that its UTF-8 encoding fits in `maxBytes`, without splitting characters. */
function truncateUtf8(str, maxBytes) {
  var n = 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    var size;
    var units = 1;
    if (c < 0x80) size = 1;
    else if (c < 0x800) size = 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      size = 4;
      units = 2;
    } else size = 3;
    if (n + size > maxBytes) return str.slice(0, i);
    n += size;
    i += units - 1;
  }
  return str;
}

/**
 * Build the WebSocket URL of the plugin from the user's address setting.
 * Accepts a bare host/IP, host:port, or a full ws:// / wss:// URL.
 */
function buildUrl(host, port) {
  host = String(host || '').trim();
  if (!host) return null;
  if (/^wss?:\/\//i.test(host)) {
    // Full URL: add the path if it has none.
    return host.replace(/^(wss?:\/\/[^/]+)\/?$/i, '$1/ws');
  }
  // An https:// address means a secure WebSocket; any other scheme and
  // path is dropped.
  var scheme = /^https:\/\//i.test(host) ? 'wss://' : 'ws://';
  host = host.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  // Bare IPv6 address: wrap it in brackets.
  if (host.indexOf(':') !== host.lastIndexOf(':') && host[0] !== '[') {
    host = '[' + host + ']';
  }
  if (/:\d+$/.test(host)) return scheme + host + '/ws';
  return scheme + host + ':' + (parseInt(port, 10) || DEFAULT_PORT) + '/ws';
}

/** The token as typed, tidied for display and storage (the plugin ignores
 *  case and dashes anyway). */
function cleanToken(token) {
  var t = String(token || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  return t.length === 16 ? t.replace(/(.{4})(?=.)/g, '$1-') : String(token || '').trim();
}

var PLATFORM_NAMES = {
  aplite: 'Pebble',
  basalt: 'Pebble Time',
  chalk: 'Pebble Time Round',
  diorite: 'Pebble 2',
  emery: 'Pebble Time 2',
  flint: 'Pebble 2 Duo',
  gabbro: 'Pebble Round 2'
};

/** Name the watch shows up under in OpenDeck. */
function watchName(platform) {
  return PLATFORM_NAMES[platform] || 'Pebble';
}

/** A stable device ID from the watch token (unique per watch and app). */
function deviceIdFromToken(token) {
  var clean = String(token || '').toLowerCase().replace(/[^0-9a-z]/g, '');
  return clean.length >= 8 ? clean.slice(0, 16) : null;
}

/** Parse a message from the plugin; null if it isn't one. */
function parseMessage(data) {
  try {
    var msg = JSON.parse(String(data));
    return msg && typeof msg === 'object' && typeof msg.t === 'string' ? msg : null;
  } catch (e) {
    return null;
  }
}

/**
 * Check a tile message from the plugin. Returns { key, bg, bytes } where
 * bytes is the image (array of byte values) or null, or null if invalid.
 * `expectedBytes` is the image size the watch takes; other sizes are
 * dropped (the tile still gets its colour).
 */
function parseTile(msg, expectedBytes) {
  var key = msg.k;
  if (typeof key !== 'number' || key < 0 || key >= KEY_COUNT || key !== Math.floor(key)) return null;
  var bg = typeof msg.bg === 'number' ? msg.bg & 0xffffff : 0;
  var bytes = null;
  if (typeof msg.img === 'string' && msg.img) {
    bytes = base64ToBytes(msg.img);
    if (!expectedBytes || bytes.length !== expectedBytes) bytes = null;
  }
  return { key: key, bg: bg, bytes: bytes };
}

/** Bytes one image takes for the watch's reported side and format. */
function imageBytes(caps) {
  if (!caps || !(caps.side > 0)) return 0;
  return caps.format === ImageFormat.MONO ? ((caps.side + 7) >> 3) * caps.side : caps.side * caps.side;
}

module.exports = {
  Status: Status,
  Vibe: Vibe,
  TouchMode: TouchMode,
  Press: Press,
  Ready: Ready,
  ImageFormat: ImageFormat,
  GRID_COLUMNS: GRID_COLUMNS,
  GRID_ROWS: GRID_ROWS,
  KEY_COUNT: KEY_COUNT,
  DEFAULT_PORT: DEFAULT_PORT,
  PROTOCOL_VERSION: PROTOCOL_VERSION,
  base64ToBytes: base64ToBytes,
  truncateUtf8: truncateUtf8,
  buildUrl: buildUrl,
  cleanToken: cleanToken,
  watchName: watchName,
  deviceIdFromToken: deviceIdFromToken,
  parseMessage: parseMessage,
  parseTile: parseTile,
  imageBytes: imageBytes
};
