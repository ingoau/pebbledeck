/*
 * PebbleDeck phone side: bridges the watch (AppMessage) and the PebbleDeck
 * OpenDeck plugin (JSON over WebSocket). Runs inside the Pebble phone app's
 * PebbleKit JS runtime, so no separate Android/iOS app is needed.
 */
var protocol = require('./protocol');
var deck = require('./deck');
var config = require('./config');

var TOUCH_PLATFORMS = ['emery', 'gabbro'];

var settings = null;
var client = null;
var lastStatus = null;   // [status, text], resent when the watch asks
var slotCache = {};      // key index -> last colour update sent
var watchCaps = null;    // { side, format } of the images the watch can show
var imageCache = {};     // key index -> { key, bytes } of the image on the watch

function log(msg) {
  console.log('[pebbledeck] ' + msg);
}

/* ------------------------------------------------------------------------ */
/* AppMessage queues to the watch. Messages go one at a time; queued updates  */
/* sharing a merge key are combined so bursts collapse. Key images are big    */
/* and slow, so they wait until everything else has gone.                     */
/* ------------------------------------------------------------------------ */

var outbox = [];
var imageQueue = [];
var sending = null;   // the queue being served (set while sending or pausing)
var inFlight = null;  // the message being sent or retried, still at its queue's head

/* `replace`: swap in the new message instead of merging keys into the old. */
function enqueue(queue, dict, mergeKey, replace) {
  if (mergeKey) {
    // Never merge across an unmergeable message (e.g. CLEAR) or into the
    // one in flight.
    var first = queue[0] === inFlight ? 1 : 0;
    for (var i = queue.length - 1; i >= first && queue[i].mergeKey; i--) {
      if (queue[i].mergeKey === mergeKey) {
        if (replace) {
          queue[i].dict = dict;
          return;
        }
        for (var k in dict) {
          if (Object.prototype.hasOwnProperty.call(dict, k)) queue[i].dict[k] = dict[k];
        }
        return;
      }
    }
  }
  queue.push({ dict: dict, mergeKey: mergeKey, tries: 0 });
  pumpOutbox();
}

function sendToWatch(dict, mergeKey) {
  enqueue(outbox, dict, mergeKey, false);
}

function pumpOutbox() {
  if (sending) return;
  sending = outbox.length ? outbox : imageQueue.length ? imageQueue : null;
  if (!sending) return;
  inFlight = sending[0];
  transmit();
}

/* Some phone apps lose AppMessage callbacks; count that as a failure. */
var SEND_TIMEOUT_MS = 10000;

function transmit() {
  var queue = sending;
  var item = inFlight;
  var settled = false;
  var timer = null;
  function once(fn) {
    return function () {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
  }
  var ok = once(function () {
    queue.shift();
    inFlight = null;
    sending = null;
    pumpOutbox();
  });
  var failed = once(function () {
    item.tries++;
    if (item.tries < 3) {
      setTimeout(transmit, 150 * item.tries);
      return;
    }
    log('dropping message to watch after 3 tries');
    queue.shift();
    inFlight = null;
    forgetDropped(item);
    // Pause before the next message; nothing is in flight meanwhile.
    setTimeout(function () {
      sending = null;
      pumpOutbox();
    }, 150 * item.tries);
  });
  timer = setTimeout(function () {
    log('no answer from the watch');
    failed();
  }, SEND_TIMEOUT_MS);
  try {
    Pebble.sendAppMessage(item.dict, ok, failed);
  } catch (e) {
    log('sendAppMessage failed: ' + e);
    failed();
  }
}

/* A message never reached the watch: forget that the watch has what it
 * carried, so the next update sends it again. */
function forgetDropped(item) {
  var dict = item.dict;
  if (dict.IMG_SLOT !== undefined) forgetImage(item);
  var slot = slotCache[dict.SLOT];
  if (slot && slot.BG_COLOR === dict.BG_COLOR) delete slotCache[dict.SLOT];
  if (dict.CLEAR !== undefined) {
    // The watch may still show anything: treat every key as unknown.
    slotCache = {};
    for (var i = 0; i < protocol.KEY_COUNT; i++) {
      if (!queuedImage(i)) imageCache[i] = { key: '\u0000' };
    }
  }
}

function queuedImage(slot) {
  for (var i = 0; i < imageQueue.length; i++) {
    if (imageQueue[i].mergeKey === 'img' + slot) return true;
  }
  return false;
}

/* Forget images not sent yet (the one in flight still goes). */
function dropQueuedImages() {
  imageQueue.splice(imageQueue[0] === inFlight ? 1 : 0);
}

/* An image message never arrived: unless a newer one for that key is still
 * queued, mark the key's image unknown so the next tile resends it. */
function forgetImage(item) {
  if (queuedImage(item.dict.IMG_SLOT)) return;
  imageCache[item.dict.IMG_SLOT] = { key: '\u0000' };
}

function sendImage(slot, bytes) {
  enqueue(imageQueue, bytes ? { IMG_SLOT: slot, IMG_DATA: bytes } : { IMG_SLOT: slot }, 'img' + slot, true);
}

/* Show a key's image on the watch, or remove it. */
function updateImage(slot, bytes) {
  var key = bytes ? bytes.join(',') : '';
  var cached = imageCache[slot];
  if ((cached ? cached.key : '') === key) return;
  imageCache[slot] = bytes ? { key: key, bytes: bytes } : null;
  sendImage(slot, bytes);
}

/* The watch has dropped all its images (it got a CLEAR). */
function clearImages() {
  imageCache = {};
  dropQueuedImages();
}

function vibe(kind) {
  if (kind !== protocol.Vibe.ERROR && !settings.vibrate) return;
  sendToWatch({ VIBE: kind });
}

function sendStatus(status, text) {
  lastStatus = [status, text];
  sendToWatch({ STATUS: status, STATUS_TEXT: protocol.truncateUtf8(text || '', 95) }, 'status');
}

/* ------------------------------------------------------------------------ */
/* Plugin connection                                                          */
/* ------------------------------------------------------------------------ */

function onTile(msg) {
  var tile = protocol.parseTile(msg, protocol.imageBytes(watchCaps));
  if (!tile) return;
  var update = { SLOT: tile.key, BG_COLOR: tile.bg };
  var cached = slotCache[tile.key];
  if (!cached || cached.BG_COLOR !== tile.bg) {
    slotCache[tile.key] = update;
    sendToWatch(update, 'slot' + tile.key);
  }
  updateImage(tile.key, tile.bytes);
}

function onAck(entry, ok) {
  if (!ok) {
    log(entry.kind + ' ' + (entry.key !== undefined ? entry.key + ' ' : '') + 'was not accepted');
    if (entry.down) vibe(protocol.Vibe.ERROR);
    return;
  }
  if (entry.down) vibe(entry.kind === 'dial' ? protocol.Vibe.DIAL : protocol.Vibe.CONFIRM);
}

function watchPlatform() {
  try {
    var info = Pebble.getActiveWatchInfo && Pebble.getActiveWatchInfo();
    return info && info.platform;
  } catch (e) {
    return null;
  }
}

function startClient() {
  if (client) {
    client.stop();
    client = null;
  }
  slotCache = {};
  clearImages();
  sendToWatch({ CLEAR: 1 });

  var url = protocol.buildUrl(settings.host, settings.port);
  if (!url || !settings.token) {
    sendStatus(protocol.Status.UNCONFIGURED,
      'Open PebbleDeck\'s settings in the Pebble app and enter your computer\'s address and token.');
    return;
  }

  client = new deck.DeckClient({
    url: url,
    token: settings.token,
    deviceId: settings.deviceId,
    name: protocol.watchName(watchPlatform()),
    caps: watchCaps,
    log: log,
    onStatus: sendStatus,
    onTile: onTile,
    onAck: onAck
  });
  client.start();
}

/* ------------------------------------------------------------------------ */
/* Watch events                                                               */
/* ------------------------------------------------------------------------ */

/* The watch lost and regained the phone: send it everything again. */
function resendState() {
  sendToWatch({ CLEAR: 1, TOUCH_MODE: protocol.TouchMode[settings.touchMode] });
  if (lastStatus) sendStatus(lastStatus[0], lastStatus[1]);
  for (var i = 0; i < protocol.KEY_COUNT; i++) {
    if (slotCache[i]) sendToWatch(slotCache[i], 'slot' + i);
  }
  dropQueuedImages();
  for (var j = 0; j < protocol.KEY_COUNT; j++) {
    // (bytes is undefined for an unknown image: send a clear.)
    if (imageCache[j]) sendImage(j, imageCache[j].bytes);
  }
}

function onWatchMessage(payload) {
  log('watch: ' + JSON.stringify(payload));
  if (!settings) return;

  if (payload.READY !== undefined) {
    // Sent when the watch starts or regains the phone (it may have missed
    // updates: resend everything), or in answer to our READY (it has what
    // we sent). Either way it has let go of any keys it was holding.
    var resync = payload.READY !== protocol.Ready.REPLY;
    if (client && client.isConnected()) client.releaseAll();
    var side = payload.IMG_SIZE | 0;
    var caps = side > 0 ? { side: side, format: payload.IMG_FORMAT | 0 } : null;
    var capsChanged = JSON.stringify(caps) !== JSON.stringify(watchCaps);
    watchCaps = caps;
    if (capsChanged && caps) {
      // The plugin resends every key for the new size.
      clearImages();
      if (client) client.setCaps(caps);
    }
    if (resync && (Object.keys(slotCache).length || Object.keys(imageCache).length)) {
      resendState();
    } else if (lastStatus) {
      sendStatus(lastStatus[0], lastStatus[1]);
    }
  }

  if (payload.BUTTON !== undefined) {
    var key = payload.BUTTON;
    var press = payload.PRESSED;
    if (!client || !client.isConnected() || key < 0 || key >= protocol.KEY_COUNT) {
      if (press !== protocol.Press.UP) vibe(protocol.Vibe.ERROR);
      return;
    }
    if (press === protocol.Press.CLICK) {
      client.sendKey(key, true);
      client.sendKey(key, false);
    } else {
      client.sendKey(key, press === protocol.Press.DOWN);
    }
  }

  if (payload.DIAL !== undefined) {
    if (!client || !client.isConnected()) {
      vibe(protocol.Vibe.ERROR);
      return;
    }
    client.sendDial(true);
    client.sendDial(false);
  }
}

Pebble.addEventListener('ready', function () {
  var token = null;
  try {
    token = Pebble.getWatchToken && Pebble.getWatchToken();
  } catch (e) {
    token = null;
  }
  settings = config.load(localStorage, protocol.deviceIdFromToken(token));
  log('ready, computer=' + (settings.host || '(not set)') + ' id=' + settings.deviceId);
  // The watch answers READY with the images it can show; until then the
  // plugin sends just the colour of each key.
  sendToWatch({ TOUCH_MODE: protocol.TouchMode[settings.touchMode], READY: 1 });
  startClient();
});

Pebble.addEventListener('appmessage', function (e) {
  onWatchMessage(e.payload || {});
});

Pebble.addEventListener('showConfiguration', function () {
  var platform = watchPlatform();
  Pebble.openURL(config.buildPage(settings, TOUCH_PLATFORMS.indexOf(platform) !== -1));
});

Pebble.addEventListener('webviewclosed', function (e) {
  var response = config.parseResponse(e && e.response);
  if (!response || !settings) return;
  var connection = function (s) { return JSON.stringify([s.host, s.port, s.token, s.deviceId]); };
  var before = connection(settings);
  settings = config.sanitize(response, JSON.parse(JSON.stringify(settings)));
  config.save(localStorage, settings);
  log('settings saved, computer=' + settings.host);
  sendToWatch({ TOUCH_MODE: protocol.TouchMode[settings.touchMode] });
  // Reconnect if the connection settings changed, or after the plugin
  // turned us away (e.g. a wrong token).
  if (connection(settings) !== before || !client || !client.isConnected()) {
    startClient();
  }
});

