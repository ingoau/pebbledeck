/*
 * Settings storage and the configuration page shown in the Pebble phone app.
 * The page is self-contained (a data: URI), so no web hosting is needed.
 */
var protocol = require('./protocol');

var STORAGE_KEY = 'pebbledeck.settings';

function randomId() {
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var id = '';
  for (var i = 0; i < 12; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

/* `deviceId`: the ID to use for a new install (from the watch token, so
 * OpenDeck keeps the watch's profiles across reinstalls). */
function defaults(deviceId) {
  return {
    host: '',
    port: protocol.DEFAULT_PORT,
    token: '',
    vibrate: true,
    touchMode: 'left',
    deviceId: deviceId || randomId()
  };
}

/** Clean up settings from storage or from the config page. */
function sanitize(input, base) {
  var out = base || defaults();
  if (!input || typeof input !== 'object') return out;
  if (typeof input.host === 'string') out.host = input.host.trim();
  var port = parseInt(input.port, 10);
  if (port > 0 && port < 65536) out.port = port;
  if (typeof input.token === 'string') out.token = protocol.cleanToken(input.token);
  if (input.vibrate !== undefined) out.vibrate = !!input.vibrate;
  if (Object.prototype.hasOwnProperty.call(protocol.TouchMode, input.touchMode)) {
    out.touchMode = input.touchMode;
  }
  // The plugin keeps letters and digits only and needs at least four.
  if (typeof input.deviceId === 'string' && /^[A-Za-z0-9]{4,32}$/.test(input.deviceId.trim())) {
    out.deviceId = input.deviceId.trim().toLowerCase();
  }
  return out;
}

function load(storage, deviceId) {
  var raw = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch (e) {
    raw = null;
  }
  var settings = defaults(deviceId);
  if (raw) {
    try {
      settings = sanitize(JSON.parse(raw), settings);
    } catch (e) {
      // corrupt settings, start over
    }
  }
  // Persist so the generated device id stays stable.
  save(storage, settings);
  return settings;
}

function save(storage, settings) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    // ignore
  }
}

/** Parse the response handed to "webviewclosed". Returns null on cancel/garbage. */
function parseResponse(response) {
  if (!response) return null;
  var text = String(response);
  try {
    return JSON.parse(decodeURIComponent(text));
  } catch (e) {
    try {
      return JSON.parse(text);
    } catch (e2) {
      return null;
    }
  }
}

var ICON_SVG = require('./logo');

var ICON_SVG = require('./logo');

/** Build the data: URI for the settings page. */
function buildPage(settings, watchHasTouch) {
  var initial = JSON.stringify({
    host: settings.host,
    port: settings.port,
    token: settings.token,
    vibrate: settings.vibrate,
    touchMode: settings.touchMode,
    deviceId: settings.deviceId,
    hasTouch: !!watchHasTouch
  }).replace(/</g, '\\u003c');

  var html = '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>PebbleDeck</title><style>' +
    ':root{--bg:#f4f4f6;--card:#fff;--text:#17171c;--muted:#6b6b78;--line:#e2e2e8;--accent:#2f74b5;--ok:#16794a;--bad:#b3261e}' +
    '@media (prefers-color-scheme:dark){:root{--bg:#111114;--card:#1b1b20;--text:#ececf1;--muted:#9a9aa8;--line:#2c2c34;--accent:#5d9ac6;--ok:#5fd39a;--bad:#ff8a80}}' +
    '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.4 -apple-system,system-ui,Roboto,sans-serif}' +
    'header{display:flex;align-items:center;gap:12px;padding:20px 16px 8px}header h1{font-size:22px;margin:0}header p{margin:0;color:var(--muted);font-size:14px}' +
    'main{padding:8px 16px 32px;max-width:560px;margin:0 auto}' +
    'section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:4px 16px;margin:12px 0}' +
    'h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:16px 0 4px}' +
    'label{display:block;padding:12px 0;border-bottom:1px solid var(--line)}label:last-child{border-bottom:0}' +
    '.row{display:flex;align-items:center;justify-content:space-between;gap:12px}' +
    'input[type=text],input[type=number]{width:100%;margin-top:6px;padding:10px 12px;font:inherit;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:10px}' +
    '#token{font-family:ui-monospace,Menlo,monospace;letter-spacing:.04em;text-transform:uppercase}' +
    'input[type=checkbox]{width:22px;height:22px;accent-color:var(--accent)}' +
    '.hint{display:block;color:var(--muted);font-size:13px;margin-top:4px}' +
    '.seg{display:flex;margin-top:8px;border:1px solid var(--line);border-radius:10px;overflow:hidden}' +
    '.seg button{flex:1;padding:10px 4px;font:inherit;font-size:14px;background:var(--bg);color:var(--text);border:0;border-right:1px solid var(--line)}' +
    '.seg button:last-child{border-right:0}.seg button[aria-pressed=true]{background:var(--accent);color:#fff;font-weight:600}' +
    '.actions{display:flex;gap:10px;margin-top:20px}' +
    '.btn{flex:1;padding:14px;font:inherit;font-weight:600;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--text)}' +
    '.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}' +
    '#test{margin:8px 0 12px;width:100%}#result{font-size:14px;min-height:1.4em;margin:0 0 12px}#result.ok{color:var(--ok)}#result.bad{color:var(--bad)}' +
    'ol{padding-left:20px;margin:8px 0;color:var(--muted);font-size:14px}ol li{margin:4px 0}' +
    '</style></head><body>' +
    '<header>' + ICON_SVG + '<div><h1>PebbleDeck</h1><p>Your Pebble as an OpenDeck device</p></div></header>' +
    '<main><form id="f" autocomplete="off">' +
    '<h2>Computer</h2><section>' +
    '<label>Computer address<input type="text" id="host" placeholder="192.168.1.20" inputmode="url" autocapitalize="off" spellcheck="false">' +
    '<span class="hint">IP or hostname of the computer running OpenDeck. PebbleDeck\'s plugin settings in OpenDeck list its addresses.</span></label>' +
    '<label>Port<input type="number" id="port" min="1" max="65535"></label>' +
    '<label>Pairing token<input type="text" id="token" placeholder="XXXX-XXXX-XXXX-XXXX" autocapitalize="characters" spellcheck="false">' +
    '<span class="hint">Shown in PebbleDeck\'s plugin settings in OpenDeck. Only phones with the token can use your deck.</span></label>' +
    '<button type="button" class="btn" id="test">Test connection</button><div id="result" role="status"></div>' +
    '</section>' +
    '<h2>Watch</h2><section>' +
    '<label class="row"><span>Vibrate to confirm<span class="hint">Buzz when a press reaches OpenDeck.</span></span><input type="checkbox" id="vibrate"></label>' +
    '<label>Touch<div class="seg" id="touch" role="group">' +
    '<button type="button" data-v="off">Off</button><button type="button" data-v="left">Left column</button><button type="button" data-v="all">All keys</button></div>' +
    '<span class="hint" id="touchhint">For watches with a touchscreen. Choose which keys you can tap.</span></label>' +
    '</section>' +
    '<h2>Advanced</h2><section>' +
    '<label>Device ID<input type="text" id="deviceId" autocapitalize="off" spellcheck="false">' +
    '<span class="hint">OpenDeck keeps this watch\'s profiles under this ID (letters and digits).</span></label>' +
    '</section>' +
    '<h2>Setup</h2><section><ol>' +
    '<li>Install the PebbleDeck plugin in OpenDeck, then open its settings there for the address, port and token.</li>' +
    '<li>The watch shows up in OpenDeck as a device with a 3 &times; 3 grid: left column = info / touch, middle = hold, right = press.</li>' +
    '<li><b>Back</b> presses the device\'s dial. Put <i>Switch Profile</i> on it to go back a profile.</li>' +
    '<li>Hold <b>Back</b> to leave the app.</li>' +
    '</ol></section>' +
    '<div class="actions"><button type="button" class="btn" id="cancel">Cancel</button><button type="submit" class="btn primary">Save</button></div>' +
    '</form></main><script>' +
    'var S=' + initial + ';' +
    'function q(id){return document.getElementById(id)}' +
    'function returnTo(){var m=location.search.match(/[?&]return_to=([^&]*)/)||location.hash.match(/return_to=([^&]*)/);return m?decodeURIComponent(m[1]):"pebblejs://close#"}' +
    'q("host").value=S.host;q("port").value=S.port;q("token").value=S.token;q("vibrate").checked=S.vibrate;q("deviceId").value=S.deviceId;' +
    'var V={touch:S.touchMode};function seg(id){var bs=document.querySelectorAll("#"+id+" button");function paint(){[].forEach.call(bs,function(b){b.setAttribute("aria-pressed",b.getAttribute("data-v")===V[id])})}' +
    '[].forEach.call(bs,function(b){b.onclick=function(){V[id]=b.getAttribute("data-v");paint()}});paint()}seg("touch");' +
    'if(!S.hasTouch)q("touchhint").textContent="This watch has no touchscreen, so this setting has no effect on it.";' +
    'function url(){var h=q("host").value.trim();if(!h)return null;if(/^wss?:\\/\\//i.test(h))return /^wss?:\\/\\/[^\\/]+$/i.test(h)?h+"/ws":h;h=h.replace(/^[a-z]+:\\/\\//i,"").replace(/\\/.*$/,"");if(h.indexOf(":")!==h.lastIndexOf(":")&&h[0]!=="[")h="["+h+"]";if(/:\\d+$/.test(h))return "ws://"+h+"/ws";return "ws://"+h+":"+(parseInt(q("port").value,10)||' + protocol.DEFAULT_PORT + ')+"/ws"}' +
    'q("test").onclick=function(){var r=q("result"),u=url();r.className="";if(!u){r.textContent="Enter an address first.";r.className="bad";return}' +
    'var shown=u.replace(/^wss?:\\/\\//,"").replace(/\\/ws$/,"");r.textContent="Connecting to "+shown+" ...";var done=false,ws;function end(ok,t){if(done)return;done=true;r.textContent=t;r.className=ok?"ok":"bad";try{ws.close()}catch(e){}}' +
    'try{ws=new WebSocket(u)}catch(e){end(false,"Invalid address: "+e.message);return}' +
    'var t=setTimeout(function(){end(false,"No answer from "+shown+". Check the address and port, and that OpenDeck is running with the PebbleDeck plugin.")},8000);' +
    'ws.onopen=function(){ws.send(JSON.stringify({t:"hello",v:1,probe:true,token:q("token").value}))};' +
    'ws.onmessage=function(ev){var m;try{m=JSON.parse(ev.data)}catch(e){return}if(m.t==="welcome"){clearTimeout(t);end(true,"Connected to PebbleDeck"+(m.version?" "+m.version:"")+". The token is right.")}' +
    'else if(m.t==="error"){clearTimeout(t);end(false,m.code==="token"?"Found PebbleDeck, but the token is wrong.":"PebbleDeck said: "+m.msg)}};' +
    'ws.onerror=function(){clearTimeout(t);end(false,"Could not connect to "+shown+".")}};' +
    'q("cancel").onclick=function(){location.href=returnTo()};' +
    'q("f").onsubmit=function(e){e.preventDefault();var out={host:q("host").value.trim(),port:parseInt(q("port").value,10)||' + protocol.DEFAULT_PORT + ',token:q("token").value.trim(),vibrate:q("vibrate").checked,touchMode:V.touch,deviceId:q("deviceId").value.trim()};' +
    'location.href=returnTo()+encodeURIComponent(JSON.stringify(out))};' +
    '</script></body></html>';

  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

module.exports = {
  STORAGE_KEY: STORAGE_KEY,
  defaults: defaults,
  sanitize: sanitize,
  load: load,
  save: save,
  parseResponse: parseResponse,
  buildPage: buildPage
};
