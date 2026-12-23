#!/usr/bin/env node
// Puente entre la mesa y el móvil (HTTP + WebSocket).
// Lo normal es arrancarlo con el lanzador (Medidores.command) y elegir la mesa desde la app.
// También acepta: node server.js [--driver auto|x32|xair|yamaha|digico|sim] [--ip 192.168.1.20] [--port 3000]
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { createDriver } = require('./drivers');
const { ShureStatusReceiver } = require('./drivers/shure-estado');
const { ShureTransmitter, readTransmitter, discover: shureAnnounces } = require('./drivers/shure-emisor');

const args = {};
process.argv.slice(2).forEach((a, i, all) => {
  if (a.startsWith('--')) args[a.slice(2)] = all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true;
});
const PORT = Number(args.port || 3000);
const PUBLIC = path.join(__dirname, 'public');
// Carpeta donde se guardan config.json, prefs.json… (la app de Mac la fija fuera de la .app; en la Terminal, junto al código)
const DATA_DIR = process.env.MEDIDORES_DATA || __dirname;
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SHURE_FILE = path.join(DATA_DIR, 'shure.json');
const PREFS_FILE = path.join(DATA_DIR, 'prefs.json');
const METER_POINTS = ['PreHPF', 'PreFader', 'PostOn'];
let prefs = { meterPoint: 'PreHPF', controlKey: '' };
try { prefs = { ...prefs, ...JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')) }; } catch {}
// Clave de control: quien abre la app con ella (?k=...) puede mover la mesa; los demás solo ven la medición.
// Este mismo ordenador (la ventana del Mac) siempre tiene control.
const newControlKey = () => crypto.randomBytes(9).toString('base64url');
const keyWasMissing = !prefs.controlKey;
if (keyWasMissing) prefs.controlKey = newControlKey();
const isLoopback = (sock) => ['127.0.0.1', '::1'].includes(String(sock.remoteAddress || '').replace(/^::ffff:/, ''));
const sameKey = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const savePrefs = () => { try { fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2)); } catch (e) { console.error('No se pudo guardar prefs.json:', e.message); } };
if (keyWasMissing) savePrefs(); // la clave debe sobrevivir a los reinicios: los QR ya repartidos tienen que seguir valiendo
// Huella de la versión de la app (código del servidor, drivers y página). Sirve para:
//  - que los móviles con una copia antigua de la página se recarguen solos;
//  - que el lanzador detecte si está en marcha una versión anterior y la reinicie.
// El lanzador calcula la misma huella con: cat server.js drivers/*.js public/index.html public/i18n.js | shasum
function appVersion() {
  const files = ['server.js',
    ...fs.readdirSync(path.join(__dirname, 'drivers')).filter((f) => f.endsWith('.js')).sort().map((f) => path.join('drivers', f)),
    'public/index.html', 'public/i18n.js'];
  const h = crypto.createHash('sha1');
  for (const f of files) { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch {} }
  return h.digest('hex').slice(0, 10);
}
const APP_VERSION = appVersion();
// 'sala' = versión completa (centro de mensajes y line check). La versión de solo lectura usa 'escenario'.
const ROLE = 'sala';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

// Opciones que la app puede enviar para cada marca.
const ALLOWED = {
  auto: ['ip'], yamaha: ['ip'], digico: ['ip', 'send-port', 'listen-port', 'nic', 'digico-gain'], sim: [],
};

// Direcciones de este ordenador para abrir la app desde el móvil, de más a menos probable:
// primero la red donde está la mesa (ahí están también los móviles), luego las interfaces físicas
// (en0 suele ser la wifi del Mac) y al final las virtuales (VPN, puentes, máquinas virtuales).
function sameSubnet(ip, addr, mask) {
  const a = ip.split('.').map(Number), b = addr.split('.').map(Number), m = mask.split('.').map(Number);
  return a.length === 4 && a.every((x, i) => (x & m[i]) === (b[i] & m[i]));
}
// Interfaces wifi según macOS (en un MacBook suele ser en0). Por ahí llegan los móviles.
let wifiIfaces = new Set();
function detectWifi() {
  if (process.platform !== 'darwin') return;
  try {
    const out = execFileSync('networksetup', ['-listallhardwareports'], { timeout: 3000, encoding: 'utf8' });
    const found = new Set();
    let port = '';
    for (const line of out.split('\n')) {
      if (line.startsWith('Hardware Port:')) port = line.slice(14).trim();
      else if (line.startsWith('Device:') && /wi-?fi|airport/i.test(port)) found.add(line.slice(7).trim());
    }
    wifiIfaces = found;
  } catch {}
}
detectWifi();
setInterval(detectWifi, 60000);

// Dirección de este ordenador por la que se ha conectado de verdad un móvil (la más fiable).
let provenAddress = null;

function lanAddresses() {
  const consoleIp = state && state.config && state.config.ip;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (!(a.family === 'IPv4' || a.family === 4) || a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /^(utun|bridge|vmnet|vboxnet|docker|veth|llw|awdl|ppp|tun|tap|zt|anpi|vethernet|vmware|virtualbox|bluetooth|loopback)/i.test(name);
      let score = virtual ? 4 : /^(en|eth|wl)/i.test(name) ? 2 : 3;
      if (!virtual && consoleIp && net.isIPv4(consoleIp) && sameSubnet(consoleIp, a.address, a.netmask)) score = 1;
      if (wifiIfaces.has(name)) score = 0;
      if (a.address === provenAddress) score = -1;
      out.push({ name: wifiIfaces.has(name) ? `${name} · wifi` : name, address: a.address, url: `http://${a.address}:${PORT}`, score });
    }
  }
  return out.sort((x, y) => x.score - y.score || x.name.localeCompare(y.name, 'en', { numeric: true }));
}
function lanUrls() { return lanAddresses().map((a) => a.url); }

function loadConfig() {
  if (args.driver) return { driver: args.driver, ...args };
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return null; }
}
function saveConfig(cfg) {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2)); } catch (e) { console.error('No se pudo guardar config.json:', e.message); }
}

// Comprueba y limpia lo que llega desde la app.
function sanitize(input) {
  const driver = String(input.driver || '');
  if (!ALLOWED[driver]) return { error: 'Tipo de mesa no válido.', key: 'err.badDriver' };
  const cfg = { driver };
  for (const key of ALLOWED[driver]) {
    const v = String(input[key] ?? '').trim();
    if (!v) continue;
    if (key === 'ip' && !net.isIPv4(v)) return { error: `"${v}" no es una IP válida. Debe tener la forma 192.168.1.20.`, key: 'err.badIp', p: { ip: v } };
    if (key === 'nic' && !/^[A-Za-z0-9_.:-]{1,16}$/.test(v)) continue; // nombre de adaptador no válido: se ignora (automático)
    if (key === 'digico-gain' && !['auto', 'previo', 'trim'].includes(v)) continue; // qué mueve la ganancia: auto | previo | trim
    if (key.endsWith('port') && !(Number(v) >= 1 && Number(v) <= 65535)) return { error: `Puerto no válido: ${v}`, key: 'err.badPort', p: { v } };
    cfg[key] = v;
  }
  if ((driver === 'yamaha' || driver === 'digico') && !cfg.ip) return { error: 'Esta mesa necesita la IP.', key: 'err.needIp' };
  return { cfg };
}

// --- Receptores Shure: ganancia en canales de la mesa sin previo (p. ej. inalámbricos por Dante).
// shure.json: [{ "ip": "192.168.0.50", "map": { "1": 25, "2": [26, 60] } }]  (canal del receptor -> canal o canales de la mesa)
// Un canal del receptor puede llegar a varios canales de la mesa (p. ej. uno para sala y otro para monitores):
// se muestra y se cambia la misma ganancia en todos ellos.
const toList = (v) => (Array.isArray(v) ? v : [v]).map(Number);
let shureList = [];
let receivers = [];
const ext = {}; // índice de canal de la mesa -> { gain, online }
try { shureList = JSON.parse(fs.readFileSync(SHURE_FILE, 'utf8')); } catch {}

// Adaptadores de red de este ordenador (IPv4), para elegir por cuál se conecta un receptor.
// A diferencia de la lista del QR, incluye las direcciones 169.254.x.x (las que usa Dante) y las virtuales no.
function nicList() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(utun|bridge|vmnet|vboxnet|docker|veth|llw|awdl|ppp|tun|tap|zt|anpi|vethernet|vmware|virtualbox|bluetooth|loopback)/i.test(name)) continue;
    const a = (list || []).find((x) => (x.family === 'IPv4' || x.family === 4) && !x.internal);
    if (a) out.push({ name, address: a.address, wifi: wifiIfaces.has(name) });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name, 'en', { numeric: true }));
}
const nicsMsg = () => ({ type: 'nics', list: nicList() });

function sanitizeShure(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const r of list.slice(0, 16)) {
    const ip = String(r.ip || '').trim();
    if (!net.isIPv4(ip)) return null;
    const map = {};
    for (const [rx, chan] of Object.entries(r.map || {})) {
      const chans = [...new Set(toList(typeof chan === 'string' ? chan.split(/[,\s]+/).filter(Boolean) : chan))].filter((n) => Number.isInteger(n) && n >= 1 && n <= 288).slice(0, 16);
      if (!/^[1-8]$/.test(rx) || !chans.length) continue;
      map[rx] = chans.length === 1 ? chans[0] : chans; // con un solo canal se guarda como número, igual que antes
    }
    const nic = typeof r.nic === 'string' && /^[A-Za-z0-9_.:-]{1,16}$/.test(r.nic) ? r.nic : '';
    if (Object.keys(map).length) out.push({ ip, map, ...(nic ? { nic } : {}) });
  }
  return out;
}

const shureMsg = () => ({
  type: 'shure',
  list: shureList,
  online: receivers.map((r) => r.online),
  nics: nicList(),
  ext: Object.fromEntries(Object.entries(ext).map(([i, e]) => [i, e])),
});

function startShure() {
  receivers.forEach((r) => r.stop());
  for (const k of Object.keys(ext)) delete ext[k];
  wireless.clear();
  receivers = shureList.map((cfg) => {
    const map = Object.fromEntries(Object.entries(cfg.map).map(([rx, chan]) => [rx, toList(chan).map((c) => c - 1)]));
    const r = new ShureStatusReceiver(cfg.ip, map, cfg.nic);
    for (const [rx, chans] of Object.entries(map)) wireless.set(`${cfg.ip}|${rx}`, { ip: cfg.ip, ch: rx, chans: chans.map((c) => c + 1), name: '', bars: null, mins: null, rf: null, online: false, hist: [] });
    r.on('wstat', (st) => {
      const w = wireless.get(`${cfg.ip}|${st.ch}`);
      if (!w) return;
      Object.assign(w, { name: st.name, bars: st.bars, mins: st.mins, rf: st.rf });
      wlCheck(w); wlSend();
    });
    r.on('status', (online) => {
      for (const rx of Object.keys(map)) { const w = wireless.get(`${cfg.ip}|${rx}`); if (w) w.online = online; }
      if (!online && r.wasOnline) raise('rxOffline', cfg.ip, { ip: cfg.ip }, 'hot');
      if (online) r.wasOnline = true;
      wlSend();
    });
    for (const i of Object.values(map).flat()) ext[i] = { gain: null, online: false };
    r.on('gain', ({ i, value }) => {
      ext[i] = { gain: value, online: true };
      broadcast({ type: 'param', g: 'ch', i, key: 'ext', value: ext[i] });
    });
    r.on('status', (online) => {
      for (const i of Object.values(map).flat()) {
        ext[i] = { ...ext[i], online };
        broadcast({ type: 'param', g: 'ch', i, key: 'ext', value: ext[i] });
      }
      broadcast(shureMsg());
      console.log(`[shure] ${cfg.ip} ${online ? 'conectado' : 'sin conexión'}`);
    });
    r.start();
    return r;
  });
  broadcast(shureMsg());
  wlSend();
}

// --- Inalámbricos: batería, RF y nombre de cada canal de receptor Shure (drivers/shure-estado.js) y su historial
// (una muestra por minuto, 12 horas). El panel los muestra; la batería baja, la RF baja y el receptor perdido generan avisos.
const WL_HIST_MAX = 12 * 60;
const wireless = new Map(); // "ip|canal del receptor" -> { ip, ch, chans: [canales de la mesa, 1 = canal 1], name, bars, mins, rf, online, hist: [[t, rayas, minutos, rf]] }
let wlTimer = null;
const wlMsg = () => ({ type: 'wireless', list: [...wireless.values()].map((w) => ({ ...w, hist: w.hist.slice(-180) })) }); // a los móviles, las 3 últimas horas
function wlSend() { clearTimeout(wlTimer); wlTimer = setTimeout(() => broadcast(wlMsg()), 400); }
setInterval(() => {
  const now = Math.floor(Date.now() / 1000);
  for (const w of wireless.values()) {
    if (!w.online) continue;
    w.hist.push([now, w.bars, w.mins, w.rf]);
    if (w.hist.length > WL_HIST_MAX) w.hist.shift();
  }
  if (wireless.size) wlSend();
}, 60000);
function wlCheck(w) {
  const ap = alertPrefs(), key = `${w.ip}|${w.ch}`, label = w.name || `${w.ip} · ${w.ch}`;
  if (w.bars != null && (w.bars <= ap.battBars || (w.mins != null && w.mins <= ap.battMins))) raise('battery', key, { label, bars: w.bars, mins: w.mins }, w.bars === 0 || (w.mins != null && w.mins <= 10) ? 'hot' : 'warn', 10 * 60000);
  if (w.rf != null && w.bars != null && w.rf < ap.rfMin) raise('rf', key, { label, rf: w.rf }, 'warn');
}

// --- Avisos: saturación repetida, canal vigilado que se queda sin señal, petaca baja, RF baja, receptor o mesa sin conexión.
// Llegan a todos los móviles (franja arriba, vibración y sonido) y, en el Mac, como notificación del sistema.
// Cada aviso se repite como mucho una vez por minuto (la petaca, cada 10 minutos).
const ALERT_DEFAULTS = { clip: true, silent: true, battery: true, rf: true, offline: true, clipCount: 3, battBars: 1, battMins: 30, rfMin: -85, silentSecs: 20, watch: [] };
const ALERT_LIMITS = { clipCount: [1, 20], battBars: [0, 4], battMins: [5, 120], rfMin: [-100, -50], silentSecs: [5, 300] };
const ALERT_PREF = { clip: 'clip', silent: 'silent', battery: 'battery', rf: 'rf', rxOffline: 'offline', mixerLost: 'offline' };
const alertPrefs = () => ({ ...ALERT_DEFAULTS, ...(prefs.alerts || {}) });
function setAlertPrefs(v) {
  const out = alertPrefs();
  for (const k of ['clip', 'silent', 'battery', 'rf', 'offline']) if (v && typeof v[k] === 'boolean') out[k] = v[k];
  for (const [k, [mn, mx]] of Object.entries(ALERT_LIMITS)) { const n = Number(v && v[k]); if (Number.isFinite(n)) out[k] = Math.min(mx, Math.max(mn, Math.round(n))); }
  if (v && Array.isArray(v.watch)) out.watch = validKeys(v.watch);
  prefs.alerts = out; savePrefs();
  for (const w of wireless.values()) if (w.online) wlCheck(w); // con los umbrales nuevos, sin esperar a que cambie algún valor
}
let alerts = [], alertSeq = 0;
const alertLast = new Map(); // "tipo|qué" -> último aviso
function raise(kind, key, p, level = 'warn', cooldown = 60000) {
  if (!alertPrefs()[ALERT_PREF[kind]]) return;
  const id = `${kind}|${key}`, now = Date.now();
  if (now - (alertLast.get(id) || 0) < cooldown) return;
  alertLast.set(id, now);
  const a = { id: ++alertSeq, t: now, kind, level, p };
  alerts.push(a);
  if (alerts.length > 100) alerts.shift();
  console.log(`[aviso] ${fmtTime(now)} ${kind} ${JSON.stringify(p)}`);
  broadcast({ type: 'alert', a }, (ws) => ws.mixLock == null); // al móvil de un músico no le llegan avisos técnicos
}
const alertsMsg = () => ({ type: 'alerts', list: alerts.slice(-20), prefs: alertPrefs() });
// Saturación repetida: segundos con saturación de una tira en los últimos 10 s
const clipSecs = new Map(); // "grupo:canal" -> [segundos]
function alertClip(key, label, peak) {
  const sec = Math.floor(Date.now() / 1000), arr = (clipSecs.get(key) || []).filter((x) => sec - x < 10);
  if (arr[arr.length - 1] !== sec) arr.push(sec);
  clipSecs.set(key, arr);
  if (arr.length >= alertPrefs().clipCount) raise('clip', key, { label, peak }, 'hot');
}
// Canales vigilados (p. ej. la voz o el playback): aviso si, tras haber tenido señal, se quedan en silencio
const watchState = new Map(); // key -> { last, armed }
setInterval(() => {
  if (!state.layout || !state.levels) return;
  const ap = alertPrefs(), now = Date.now();
  for (const key of ap.watch) {
    const [gid, i] = key.split(':'), gi = state.layout.groups.findIndex((g) => g.id === gid);
    const db = gi >= 0 && state.levels[gi] ? state.levels[gi][Number(i)] ?? -90 : -90;
    const w = watchState.get(key) || { last: 0, armed: false };
    if (db > -50) { w.last = now; w.armed = true; }
    else if (w.armed && now - w.last > ap.silentSecs * 1000) { raise('silent', key, { label: keyLabel(key), secs: ap.silentSecs }, 'hot', 0); w.armed = false; }
    watchState.set(key, w);
  }
}, 1000);

// --- Mezcla por músico: cada músico abre la app con su enlace (?m=…) y solo ve y mueve los envíos de los canales a su auxiliar
// (y el fader y el ON de ese auxiliar). Quien tiene la clave de control puede abrir cualquier mezcla.
// prefs.mixes: { "<bus>": "<clave>" }; bus = índice del auxiliar en el grupo de buses del control (0 = el primero).
const mixSupported = () => !!(driver && typeof driver.sendsOf === 'function' && state.control && state.control.caps && state.control.caps.sends);
const mixBuses = () => (mixSupported() ? state.control.caps.sendBuses || 0 : 0);
function mixBusOf(token) {
  if (!token) return null;
  for (const [b, k] of Object.entries(prefs.mixes || {})) if (sameKey(token, k)) return Number(b);
  return null;
}
// La clave de cada mezcla solo se le da al propio ordenador (para el QR del músico); a los demás, qué mezclas tienen enlace.
const mixesMsg = (ws) => ({ type: 'mixes', buses: mixBuses(), linked: Object.keys(prefs.mixes || {}).map(Number), ...(ws.local ? { keys: prefs.mixes || {} } : {}) });
const canMix = (ws, bus) => Number.isInteger(bus) && bus >= 0 && bus < mixBuses() && (ws.canControl || ws.mixLock === bus);
const encSends = (list) => (list || []).map((x) => ({ level: x.level === -Infinity ? '-inf' : x.level, on: x.on }));

// --- Perfiles por bolo o recinto: guardan juntos la mesa, los receptores y emisores Shure, los umbrales y la selección del
// line check, los avisos y el último line check (para compararlo al volver). perfiles.json en la carpeta de datos.
const PROFILES_FILE = path.join(DATA_DIR, 'perfiles.json');
let profiles = [];
try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); if (!Array.isArray(profiles)) profiles = []; } catch {}
const profileName = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40);
const profilesMsg = () => ({ type: 'profiles', list: profiles.map((x) => ({ name: x.name, t: x.t, mixer: x.data.config ? `${x.data.config.driver}${x.data.config.ip ? ' ' + x.data.config.ip : ''}` : '' })) });
function profilesWrite() { try { fs.writeFileSync(PROFILES_FILE, JSON.stringify(profiles, null, 2)); } catch (e) { console.error('No se pudo guardar perfiles.json:', e.message); } }
function profileSave(name) {
  const data = { config: state.config, shure: shureList, iem: iemList, lc: prefs.lc || null, lcCfg: (lc.cfg && lc.cfg.keys && lc.cfg.keys.length ? { ...lc.cfg, mode: lc.mode } : prefs.lcCfg) || null,
    alerts: prefs.alerts || null, lcLast: lcHistory[lcHistory.length - 1] || null };
  profiles = [...profiles.filter((x) => x.name !== name), { name, t: Date.now(), data }].slice(-40);
  profilesWrite();
}
function profileLoad(name) {
  const pr = profiles.find((x) => x.name === name);
  if (!pr) return false;
  const d = pr.data;
  const sh = sanitizeShure(d.shure || []); if (sh) { shureList = sh; try { fs.writeFileSync(SHURE_FILE, JSON.stringify(sh, null, 2)); } catch {} startShure(); }
  const ie = sanitizeIem(d.iem || []); if (ie) { iemList = ie; try { fs.writeFileSync(IEM_FILE, JSON.stringify(ie, null, 2)); } catch {} syncIemTx(); broadcast(iemMsg()); }
  if (d.lc) setLcPrefs(d.lc);
  if (d.alerts) setAlertPrefs(d.alerts);
  if (d.lcCfg) { prefs.lcCfg = d.lcCfg; savePrefs(); linkBroadcast({ type: 'lc-preset', cfg: d.lcCfg }); }
  if (d.lcLast && !lcHistory.some((h) => h.startedAt === d.lcLast.startedAt)) { lcHistory.push(d.lcLast); lcHistory.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)); lcHistory = lcHistory.slice(-LC_HISTORY); lcWrite(); }
  if (d.config && JSON.stringify(d.config) !== JSON.stringify(state.config)) { const { cfg } = sanitize(d.config); if (cfg) { saveConfig(cfg); startDriver(cfg); } }
  broadcast(alertsMsg());
  lcSend();
  return true;
}

// --- Emisores de IEM Shure (PSM 1000 P10T, Axient Digital PSM ADTD/ADTQ): qué bus de la mesa llega a cada canal del emisor.
// Se guardan en iem.json y el servidor se conecta a cada uno (drivers/shure-emisor.js: PSM 1000 verificado; Axient Digital
// PSM sin verificar) para saber qué nivel le llega por cada entrada: el line check comprueba así que el bus llega al emisor.
// Sin conexión con el emisor, ese paso queda "sin comprobar". Con el simulador (SIM_LINECHECK), el driver simula lo que
// recibiría cada emisor (iemInput).
// Cada canal de emisor tiene entrada estéreo y puede llevar una mezcla mono, una estéreo o, en Axient Digital PSM, dos mono
// independientes (ADTD: 2 estéreo o 4 mono · ADTQ: 4 estéreo u 8 mono):
//   map[canal] = "bus:0"                              mezcla mono (el mismo bus a L y R)
//                { "l": "bus:4", "r": "bus:5" }       mezcla estéreo
//                { "l": "bus:0", "r": "bus:1", "dual": true }   dos mezclas mono, A (entrada L) y B (entrada R); puede faltar una
// iem.json: [{ "ip": "192.168.0.60", "model": "P10T", "map": { "1": "bus:0", "2": { "l": "bus:4", "r": "bus:5" } } }]
const IEM_FILE = path.join(DATA_DIR, 'iem.json');
const IEM_MODELS = { P10T: 2, ADTD: 2, ADTQ: 4 }; // canales de cada modelo
const IEM_DUAL = { ADTD: true, ADTQ: true };      // modelos que pueden llevar dos mezclas mono por canal
let iemList = [];
try { iemList = JSON.parse(fs.readFileSync(IEM_FILE, 'utf8')); } catch {}
function sanitizeIem(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const e of list.slice(0, 16)) {
    const ip = String((e && e.ip) || '').trim();
    if (!net.isIPv4(ip)) return null;
    const model = IEM_MODELS[e.model] ? e.model : 'P10T';
    const map = {};
    const okKey = (k) => /^[a-z]+:\d{1,3}$/.test(String(k));
    for (const [ch, v] of Object.entries(e.map || {})) {
      if (!/^[1-4]$/.test(ch) || Number(ch) > IEM_MODELS[model]) continue;
      if (typeof v === 'string' && okKey(v)) map[ch] = v;
      else if (v && v.dual && IEM_DUAL[model] && (okKey(v.l) || okKey(v.r)) && v.l !== v.r) map[ch] = { l: okKey(v.l) ? String(v.l) : '', r: okKey(v.r) ? String(v.r) : '', dual: true };
      else if (v && okKey(v.l)) map[ch] = v.r && okKey(v.r) && v.r !== v.l ? { l: String(v.l), r: String(v.r) } : String(v.l);
    }
    // nombres de canal leídos del emisor (opcional, para mostrarlos)
    const names = {};
    for (const [ch, n] of Object.entries((e && e.names) || {})) if (typeof n === 'string' && n.trim() && Number(ch) <= IEM_MODELS[model]) names[ch] = n.trim().slice(0, 24);
    // canales que dice tener el emisor (leídos de él): permite guardarlo aunque aún no tenga buses ("sin asignar")
    const channels = (Array.isArray(e && e.channels) ? e.channels : []).filter((c) => c && Number.isInteger(c.ch) && c.ch >= 1 && c.ch <= IEM_MODELS[model])
      .map((c) => ({ ch: c.ch, mode: ['mono', 'stereo', 'dual'].includes(c.mode) && (c.mode !== 'dual' || IEM_DUAL[model]) ? c.mode : 'mono' })).slice(0, 4);
    if (Object.keys(map).length || channels.length) out.push({ ip, model, map, ...(Object.keys(names).length ? { names } : {}), ...(channels.length ? { channels } : {}) });
  }
  return out;
}
// tira (p. ej. "bus:0") -> { ip, model, ch, side, label } de la entrada de emisor que la recibe.
// side: null (mezcla mono, entra por L y R), 'L' o 'R' (mezcla estéreo).
function iemByKey() {
  const m = new Map();
  for (const e of iemList) for (const [ch, v] of Object.entries(e.map)) {
    const base = { ip: e.ip, model: e.model, ch: Number(ch) };
    if (typeof v === 'string') m.set(v, { ...base, side: null, label: `${e.model} ${e.ip} · ${ch}` });
    else if (v.dual) { // dos mezclas mono: cada una se comprueba por su cuenta
      if (v.l) m.set(v.l, { ...base, side: 'L', dual: true, label: `${e.model} ${e.ip} · ${ch}A` });
      if (v.r) m.set(v.r, { ...base, side: 'R', dual: true, label: `${e.model} ${e.ip} · ${ch}B` });
    } else { m.set(v.l, { ...base, side: 'L', label: `${e.model} ${e.ip} · ${ch} L` }); m.set(v.r, { ...base, side: 'R', label: `${e.model} ${e.ip} · ${ch} R` }); }
  }
  return m;
}
// Etiqueta de los emisores de un paso: los dos lados de un mismo canal se juntan ("ADTQ 192.168.0.61 · 3 L+R")
function iemLabel(keys) {
  const m = iemByKey(), es = keys.map((k) => m.get(k)).filter(Boolean);
  if (es.length === 2 && es[0].ip === es[1].ip && es[0].ch === es[1].ch && es[0].side && es[1].side && !es[0].dual) return `${es[0].model} ${es[0].ip} · ${es[0].ch} L+R`;
  return [...new Set(es.map((e) => e.label))].join(' + ');
}
// Conexión con cada emisor guardado (ip -> ShureTransmitter). Se rehace al cambiar la lista.
const iemTx = new Map();
const shureSeen = new Map(); // ip -> modelo, de los anuncios de la última búsqueda (el P10T no dice su modelo por TCP)
function syncIemTx() {
  const want = new Map(iemList.map((e) => [e.ip, e]));
  for (const [ip, tx] of iemTx) if (!want.has(ip) || tx.model !== want.get(ip).model) { tx.stop(); iemTx.delete(ip); }
  for (const [ip, e] of want) {
    if (iemTx.has(ip)) continue;
    const tx = new ShureTransmitter(ip, e.model, IEM_MODELS[e.model] || 2);
    tx.on('status', (on) => { console.log(`[iem] ${e.model} ${ip} ${on ? 'conectado' : 'sin conexión'}`); broadcast(iemMsg()); });
    iemTx.set(ip, tx.start());
  }
}
const simIem = () => !!(driver && typeof driver.iemInput === 'function' && process.env.SIM_LINECHECK);
// Nivel que recibe el emisor en la entrada de esa tira (dB), o null si no se sabe (sin conexión con el emisor)
const iemInput = (key) => {
  const e = iemByKey().get(key);
  if (!e) return null;
  const tx = iemTx.get(e.ip);
  if (tx && tx.online) return tx.level(e.ch, e.side) ?? -90;
  return simIem() ? driver.iemInput(key, e) : null;
};
// ¿Se sabe lo que le llega al emisor de esa tira? (conectado, o simulado)
const iemLiveKey = (key) => { const e = iemByKey().get(key), tx = e && iemTx.get(e.ip); return !!(tx && tx.online) || simIem(); };
// Configuración que dice el propio emisor: { model, channels: [{ ch, mode: 'mono'|'stereo'|'dual', name }] }, o null si no
// contesta. Con el simulador la inventa; si no, se lee del emisor (con su conexión, si ya la hay).
async function iemDetect(ip) {
  const sim = driver && typeof driver.iemDetect === 'function' ? driver.iemDetect(ip) : null;
  if (sim) return sim;
  const saved = iemList.find((e) => e.ip === ip), model = (saved && saved.model) || shureSeen.get(ip) || 'P10T';
  const tx = iemTx.get(ip);
  if (tx && tx.online && tx.model === model) return tx.detected();
  return readTransmitter(ip, model, IEM_MODELS[model] || 2);
}
const iemMsg = () => ({ type: 'iem', list: iemList, models: IEM_MODELS, dual: IEM_DUAL, live: simIem(),
  online: Object.fromEntries([...iemTx].map(([ip, tx]) => [ip, tx.online])) });

// --- Búsqueda de equipos Shure en la red de un adaptador. Dos métodos:
//   1. Descubrimiento de Shure (el que usa Wireless Workbench: los equipos se anuncian en la red; verificado con P10T,
//      AD4D y ULXD4D). Es el único que encuentra el P10T: no contesta a GET MODEL.
//   2. Recorrer la red: se pregunta el modelo a cada dirección por el puerto de control (TCP 2202). Es el respaldo si el
//      descubrimiento no está o no encuentra nada. En redes grandes (p. ej. 169.254.x.x de Dante) se recorren solo las 254
//      direcciones vecinas a la del Mac.
// Los dos solo leen (GET MODEL / DEVICE_ID no cambian nada).
const SHURE_TX = /^(P10T|ADTD|ADTQ)/;                 // emisores de IEM
const SHURE_RX = /^(AD4D|AD4Q|ULXD4|QLXD4|SLXD4|AD610|ADX)/; // receptores
function shureAsk(ip, localAddress, port = 2202) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port, ...(localAddress ? { localAddress } : {}) });
    let buf = '', done = false;
    const info = {};
    const end = () => { if (done) return; done = true; sock.destroy(); resolve(info.model ? { ip, ...info } : null); };
    sock.setTimeout(500, end);
    sock.on('connect', () => { sock.write('< GET MODEL >\r\n< GET DEVICE_ID >\r\n'); setTimeout(end, 700); });
    sock.on('data', (d) => {
      buf += d;
      for (const m of buf.matchAll(/<\s*(?:REP|REPORT)\s+(?:\d+\s+)?(MODEL|DEVICE_ID)\s+\{?([^}>]*?)\}?\s*>/g)) info[m[1] === 'MODEL' ? 'model' : 'name'] = m[2].trim();
      if (info.model && info.name) end();
    });
    sock.on('error', end);
  });
}
// Direcciones de la red de un adaptador (sin la propia), como mucho 1022; si es más grande, las 254 vecinas.
function nicHosts(nic) {
  const a = (os.networkInterfaces()[nic] || []).find((x) => (x.family === 'IPv4' || x.family === 4) && !x.internal);
  if (!a) return null;
  const toN = (s) => s.split('.').reduce((n, o) => n * 256 + Number(o), 0), toS = (n) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join('.');
  const ip = toN(a.address), mask = toN(a.netmask || '255.255.255.0');
  let net0 = ip & mask, size = (~mask >>> 0) + 1;
  if (size > 1024) { net0 = ip & 0xffffff00; size = 256; }
  const out = [];
  for (let n = 1; n < size - 1; n++) { const h = (net0 + n) >>> 0; if (h !== ip) out.push(toS(h)); }
  return { address: a.address, hosts: out };
}
// Método 1: los anuncios de los equipos Shure en la red del adaptador (multicast 239.255.254.253:8427, cada ~4 s).
// [{ ip, model, name }], o null si no se oye ninguno (entonces se usa el método 2).
async function shureDiscover(nic, address) {
  const list = await shureAnnounces(address);
  for (const d of list) shureSeen.set(d.ip, d.model);
  return list.length ? list : null;
}
async function shureScan(nic) {
  const r = nicHosts(nic);
  if (!r) return { ok: false, error: 'nic' };
  const kind = (m) => (SHURE_TX.test(m) ? 'tx' : SHURE_RX.test(m) ? 'rx' : 'other');
  const sim = driver && typeof driver.shureScan === 'function' ? driver.shureScan() || [] : []; // el simulador de line check añade equipos de prueba
  const finish = (method, found) => ({ ok: true, method, scanned: method === 'scan' ? r.hosts.length : 0, from: r.address,
    devices: [...found, ...sim].map((d) => ({ ...d, kind: kind(d.model) })).sort((x, y) => x.ip.localeCompare(y.ip, 'en', { numeric: true })) });
  if (sim.length) return finish('sim', []); // con el simulador no se toca la red real
  const disc = await shureDiscover(nic, r.address).catch(() => null);
  if (disc && disc.length) return finish('discovery', disc);
  const found = [];
  const queue = [...r.hosts];
  await Promise.all(Array.from({ length: 64 }, async () => { // 64 a la vez: una /24 en un par de segundos
    while (queue.length) { const d = await shureAsk(queue.shift(), r.address); if (d) found.push(d); }
  }));
  return finish('scan', found);
}

// --- Registro del bolo: saturaciones e historial del nivel de salida.
// Lo guarda el Mac para que sea igual en todos los móviles. Se reinicia al cambiar de mesa.
const CLIP_AT = 0;               // dB: igual que el indicador rojo de la app (verificado con la DM7)
const CLIP_MERGE_MS = 3000;      // saturaciones seguidas del mismo canal cuentan como una
const HISTORY_MAX = 12 * 3600;   // filas (una por segundo): 12 horas
let clipLog = [];                // { t, g, i, label, peak }
const lastClip = new Map();      // "grupo:canal" -> { ev, last }
// Historial de TODOS los canales, segundo a segundo, en un búfer circular compacto:
// décimas de dB en Int16 (-32768 = sin dato). ~170 KB por canal para 12 h.
const NO_DATA = -32768;
const hist = { times: new Int32Array(HISTORY_MAX), head: 0, len: 0, series: new Map(), acc: new Map(), labels: new Map() };
let clipTimer = null;
const r1 = (v) => Math.round(v * 10) / 10;

function stripLabel(gi, i) {
  const g = state.layout && state.layout.groups[gi];
  const s = g && g.strips[i];
  if (!s) return '';
  return s.name ? `${s.num} ${s.name}` : `${g.name} ${s.num}`;
}
function sendClipLog() {
  clearTimeout(clipTimer);
  clipTimer = setTimeout(() => broadcast({ type: 'clip-log', events: clipLog.slice(-300) }), 250);
}
function histSeries(key) {
  let sr = hist.series.get(key);
  if (!sr) {
    sr = { peak: new Int16Array(HISTORY_MAX).fill(NO_DATA), avg: new Int16Array(HISTORY_MAX).fill(NO_DATA) };
    hist.series.set(key, sr);
  }
  return sr;
}
function histAdd(key, v) {
  let a = hist.acc.get(key);
  if (!a) hist.acc.set(key, (a = { peak: -90, sum: 0, n: 0 }));
  if (v > a.peak) a.peak = v;
  a.sum += v; a.n++;
}
// Cada segundo se cierra una fila con el pico y la media de cada canal en ese segundo.
function histTick() {
  if (!hist.acc.size) return; // sin datos de la mesa: no se añaden filas vacías
  const row = hist.head;
  hist.times[row] = Math.floor(Date.now() / 1000);
  for (const key of hist.acc.keys()) histSeries(key);
  for (const [key, sr] of hist.series) {
    const a = hist.acc.get(key);
    sr.peak[row] = a && a.n ? Math.round(a.peak * 10) : NO_DATA;
    sr.avg[row] = a && a.n ? Math.round((a.sum / a.n) * 10) : NO_DATA;
  }
  hist.acc.clear();
  hist.head = (hist.head + 1) % HISTORY_MAX;
  hist.len = Math.min(hist.len + 1, HISTORY_MAX);
}
setInterval(histTick, 1000);
function histClear() { hist.head = 0; hist.len = 0; hist.acc.clear(); }
// Datos para la gráfica: como mucho "max" puntos por canal (pico = máximo, media = promedio del tramo).
function historyFor(keys, max) {
  const n = hist.len, start = (hist.head - n + HISTORY_MAX) % HISTORY_MAX;
  const step = Math.max(1, Math.ceil(n / max));
  const t = [], series = {};
  for (const key of keys) series[key] = { peak: [], avg: [] };
  for (let k = 0; k < n; k += step) {
    const end = Math.min(n, k + step);
    t.push(hist.times[(start + k) % HISTORY_MAX]);
    for (const key of keys) {
      const sr = hist.series.get(key);
      let pk = NO_DATA, sum = 0, cnt = 0;
      if (sr) for (let j = k; j < end; j++) {
        const r = (start + j) % HISTORY_MAX;
        if (sr.peak[r] !== NO_DATA) { if (sr.peak[r] > pk) pk = sr.peak[r]; sum += sr.avg[r]; cnt++; }
      }
      series[key].peak.push(cnt ? pk / 10 : null);
      series[key].avg.push(cnt ? r1(sum / cnt / 10) : null);
    }
  }
  return { t, series };
}
const validKeys = (keys) => (Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string' && /^(main|[a-z]{1,8}:\d{1,3})$/.test(k)).slice(0, 12);
function keyLabel(key) {
  if (key === 'main') {
    const g = state.layout && state.layout.groups.find((x) => x.id === 'main');
    return g ? g.name : 'Main';
  }
  const [gid, i] = key.split(':');
  const gi = state.layout ? state.layout.groups.findIndex((x) => x.id === gid) : -1;
  return gi >= 0 ? stripLabel(gi, Number(i)) : key;
}
function resetShowLog() {
  clipLog = []; lastClip.clear(); histClear();
}
function logLevels(levels) {
  if (!state.layout) return;
  const now = Date.now();
  levels.forEach((arr, gi) => {
    const g = state.layout.groups[gi];
    if (!g || !arr) return;
    arr.forEach((db, i) => {
      if (!(db >= CLIP_AT - 1e-6)) return;
      const key = `${g.id}:${i}`;
      const prev = lastClip.get(key);
      alertClip(key, stripLabel(gi, i), r1(db));
      if (prev && now - prev.last < CLIP_MERGE_MS) {
        prev.last = now;
        if (db > prev.ev.peak) { prev.ev.peak = r1(db); sendClipLog(); }
        return;
      }
      const ev = { t: now, g: g.id, i, label: stripLabel(gi, i), peak: r1(db) };
      clipLog.push(ev);
      if (clipLog.length > 2000) clipLog.shift();
      lastClip.set(key, { ev, last: now });
      console.log(`[saturación] ${fmtTime(now)} ${ev.label} ${ev.peak} dB`);
      sendClipLog();
    });
  });
  // Historial: cada canal por separado y, además, "main" = el más alto de la salida principal.
  levels.forEach((arr, gi) => {
    const g = state.layout.groups[gi];
    if (!g || !arr) return;
    arr.forEach((db, i) => histAdd(`${g.id}:${i}`, Math.max(-90, db)));
    if (g.id === 'main' && arr.length) histAdd('main', Math.max(-90, ...arr));
  });
}
const pad2 = (n) => String(n).padStart(2, '0');
const fmtTime = (ms) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const fmtDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
function csv(rows) { return rows.map((r) => r.map((c) => (/[",;\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(',')).join('\n') + '\n'; }

// --- Servidor web
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/version') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end(APP_VERSION);
  }
  if (p === '/linecheck.csv') {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', // también se descarga desde la app de escenario
      'Content-Disposition': `attachment; filename="linecheck-${fmtDate(Date.now())}.csv"`,
    });
    return res.end('\ufeff' + csv(lcCsv()));
  }
  if (p === '/inalambricos.csv') {
    const rows = [['fecha', 'hora', 'receptor', 'canal', 'nombre', 'bateria_rayas', 'bateria_min', 'rf_dBm']];
    for (const w of wireless.values()) for (const [t, b, m, rf] of w.hist) rows.push([fmtDate(t * 1000), fmtTime(t * 1000), w.ip, w.ch, w.name, b ?? '', m ?? '', rf ?? '']);
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="inalambricos-${fmtDate(Date.now())}.csv"` });
    return res.end('\ufeff' + csv(rows));
  }
  if (p === '/registro.csv' || p === '/historial.csv') {
    const rows = p === '/registro.csv'
      ? [['fecha', 'hora', 'canal', 'pico_dB'], ...clipLog.map((e) => [fmtDate(e.t), fmtTime(e.t), e.label, e.peak])]
      : (() => {
        const keys = validKeys((new URL(req.url, 'http://x').searchParams.get('c') || 'main').split(','));
        const { t, series } = historyFor(keys, Infinity);
        const head = ['fecha', 'hora'];
        for (const k of keys) head.push(`${keyLabel(k)} pico_dB`, `${keyLabel(k)} media_dB`);
        return [head, ...t.map((tt, r) => [fmtDate(tt * 1000), fmtTime(tt * 1000),
          ...keys.flatMap((k) => [series[k].peak[r] ?? '', series[k].avg[r] ?? ''])])];
      })();
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${p.slice(1, -4)}-${fmtDate(Date.now())}.csv"`,
    });
    return res.end('\ufeff' + csv(rows)); // BOM: para que Excel/Numbers lean bien los acentos
  }
  if (p === '/diagnostico') {
    if (!isLoopback(req.socket)) { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    if (!driver || typeof driver.diagnostics !== 'function') return res.end('La mesa conectada no ofrece diagnóstico.');
    const q = new URL(req.url, 'http://x').searchParams;
    if ((q.get('entradas') || q.get('salidas')) && typeof driver.setMeterSource === 'function') {
      return res.end(`Origen de los medidores: ${driver.setMeterSource(q.get('entradas'), q.get('salidas'))}\n(entradas: post | fader · salidas: fader | output)`);
    }
    if (q.get('ajuste') != null && typeof driver.setChOff === 'function') {
      return res.end(`Ajuste de los medidores de entrada: -${driver.setChOff(q.get('ajuste'))} dB (por defecto 0; 0 = valor tal cual lo manda la mesa)`);
    }
    if (q.get('pretrim') != null && typeof driver.setPreTrim === 'function') {
      return res.end(`Medidor de entrada afinado con pre_meter + trim: ${driver.setPreTrim(q.get('pretrim')) ? 'activado' : 'desactivado'} (por defecto activado; ?pretrim=0 lo desactiva)`);
    }
    if (q.get('subida') != null && typeof driver.setRise === 'function') {
      return res.end(`Suavizado de la subida: ${driver.setRise(q.get('subida'))} ms (0 = sin suavizado; por defecto 0)`);
    }
    if (q.get('modo') || q.get('caida')) { // ajustes en directo del medidor (DiGiCo)
      if (typeof driver.setMeterMode === 'function') {
        if (q.get('modo')) driver.setMeterMode(q.get('modo'));
        if (q.get('caida')) driver.setFall(q.get('caida'));
        return res.end(`Ajustes del medidor: modo ${driver.meterMode}, caída ${driver.fall} dB/s\n(level = mitad baja, peak = mitad alta, max = la mayor de las dos)`);
      }
      return res.end('Esta mesa no tiene ajustes de medidor.');
    }
    if ((q.get('serie') || q.get('grupo')) && typeof driver.recordSeries === 'function') return driver.recordSeries(Number(q.get('serie')), 12000, Number(q.get('grupo')) || 0).then((txt) => res.end(txt)).catch((e) => res.end(`La grabación falló: ${e.message}`));
    if (q.get('medidor') && typeof driver.probeMeters === 'function') { // prueba de medidores sueltos (≈ 9 s)
      return driver.probeMeters(Number(q.get('medidor'))).then((txt) => res.end(txt)).catch((e) => res.end(`La prueba falló: ${e.message}`));
    }
    if (q.get('probar') && typeof driver.probe === 'function') { // prueba activa (tarda unos segundos)
      return driver.probe(Number(q.get('canal'))).then((txt) => res.end(txt + '\n' + driver.diagnostics())).catch((e) => res.end(`La prueba falló: ${e.message}`));
    }
    return res.end(driver.diagnostics());
  }
  if (p === '/qr.svg') {
    const i = Number(new URL(req.url, 'http://x').searchParams.get('i')) || 0;
    const urls = lanUrls();
    let url = urls[i] || urls[0] || `http://localhost:${PORT}`;
    const qp = new URL(req.url, 'http://x').searchParams;
    if (qp.get('role') === 'control') {
      if (!isLoopback(req.socket)) { res.writeHead(403); return res.end(); }
      url = `${url.replace(/\/$/, '')}/?k=${prefs.controlKey}`;
    } else if (qp.get('role') === 'mix') { // enlace de un músico: solo su mezcla
      const k = (prefs.mixes || {})[Number(qp.get('bus'))];
      if (!isLoopback(req.socket) || !k) { res.writeHead(403); return res.end(); }
      url = `${url.replace(/\/$/, '')}/?m=${k}`;
    }
    return QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#141925', light: '#ffffff' } }).then((svg) => {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' });
      res.end(svg);
    });
  }
  if (p === '/') p = '/index.html';
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('No encontrado'); }
    if (file.endsWith('index.html')) data = Buffer.from(data.toString('utf8').replaceAll('__APP_VERSION__', APP_VERSION).replaceAll('__APP_ROLE__', ROLE));
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store, max-age=0' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ noServer: true });
const linkWss = new WebSocketServer({ noServer: true }); // enlace con la app de escenario: solo mensajes y line check
server.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0];
  if (p === '/ws') wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  else if (p === '/enlace' && ROLE === 'sala') linkWss.handleUpgrade(req, socket, head, (ws) => linkWss.emit('connection', ws, req));
  else socket.destroy();
});
const state = { config: null, status: { state: 'setup', detail: 'Elige tu mesa para empezar', key: 'st.setup' }, layout: null, levels: null, raw: null, control: null, meterFall: null, meterRise: null, gr: null, scene: null };
const q = (db) => (db <= -90 ? -90 : Math.round(db * 10) / 10); // décimas de dB: el umbral de saturación es exacto
let driver = null;
let dirty = false;

// ---------- Mensajes entre sala y escenario
const MSG_KEYS = ['msg.ready', 'msg.battery', 'msg.cable', 'msg.noSignal', 'msg.noise', 'msg.come', 'msg.wait', 'msg.ok'];
let messages = []; // { id, t, from: 'sala'|'escenario', name, key | text, ch, acks: [{ from, name }] }
let msgSeq = 0;
function linkBroadcast(obj) {
  broadcast(obj);
  const s = JSON.stringify(obj);
  for (const c of linkWss.clients) if (c.readyState === 1) c.send(s);
}
function handleShared(ws, msg) {
  const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  if (msg.type === 'msg-send') {
    const from = msg.from === 'escenario' ? 'escenario' : 'sala';
    const m = { id: ++msgSeq, t: Date.now(), from, name: clean(msg.name, 24), ch: clean(msg.ch, 40), cid: clean(msg.cid, 16), acks: [] };
    if (MSG_KEYS.includes(msg.key)) m.key = msg.key;
    else { m.text = clean(msg.text, 140); if (!m.text) return true; }
    messages.push(m);
    if (messages.length > 60) messages.shift();
    console.log(`[mensaje] ${fmtTime(m.t)} ${from}${m.name ? ' (' + m.name + ')' : ''}: ${m.key || m.text}${m.ch ? ' · ' + m.ch : ''}`);
    linkBroadcast({ type: 'msg', m });
    return true;
  }
  if (msg.type === 'msg-ack') {
    const m = messages.find((x) => x.id === msg.id);
    if (!m) return true;
    const ack = { from: msg.from === 'escenario' ? 'escenario' : 'sala', name: clean(msg.name, 24) };
    if (!m.acks.some((a) => a.from === ack.from && a.name === ack.name)) m.acks.push(ack);
    linkBroadcast({ type: 'msg-ack', id: m.id, acks: m.acks });
    return true;
  }
  if (/^lc-(start|stop|resume|next|prev|repeat|goto)$/.test(msg.type)) { lcCommand(msg); return true; }
  return false;
}

// ---------- Line check. Dos modos:
//   libre:  cada tira elegida se marca al recibir señal clara, en cualquier orden.
//   guiado: las tiras (o pares estéreo) van de una en una, en el orden elegido; al recibir señal la que toca, se marca y
//           se pasa a la siguiente. Avisa si la señal entra por otra tira del mismo grupo (posible cruce), si en las
//           entradas suena otra a la vez y si a un par estéreo le falta un lado.
// Las tiras pueden ser entradas, buses, matrices o salidas principales: cada una se identifica como "grupo:índice" (p. ej. "bus:2").
// En los dos modos se detecta posible ruido constante. El estado se guarda en linecheck.json (sobrevive a un reinicio),
// junto con los últimos line checks terminados, para comparar con el anterior y descargar el informe (/linecheck.csv).
const LC_HITS = 3;           // lecturas seguidas por encima del umbral: no cuenta un chasquido suelto
const LC_NOISE_MAX = -45;    // ruido: nivel bajo…
const LC_NOISE_MIN = -80;
const LC_NOISE_RANGE = 3;    // …y casi constante (variación menor de 3 dB)…
const LC_NOISE_SECONDS = 5;  // …durante 5 segundos
const LC_ADVANCE_MS = 1200;  // guiado: tiempo con el ✓ a la vista antes de pasar al siguiente
const LC_HISTORY = 10;       // line checks terminados que se guardan
// Umbrales ajustables (Ajustes del line check; los guarda prefs.json):
//   signal: dB por encima de los que hay señal · also: "también suena" a menos de estos dB del que toca
//   stereo: diferencia máxima de pico entre los lados de un par (la DiGiCo mide en escalones de 3 dB) · cross: segundos antes de avisar de un cruce
const LC_DEFAULTS = { signal: -40, also: 20, stereo: 6, cross: 1.5 };
const LC_LIMITS = { signal: [-70, -10], also: [6, 40], stereo: [1, 20], cross: [0.5, 5] };
const lcPrefs = () => ({ ...LC_DEFAULTS, ...(prefs.lc || {}) });
function setLcPrefs(v) {
  const out = lcPrefs();
  for (const [k, [mn, mx]] of Object.entries(LC_LIMITS)) { const n = Number(v && v[k]); if (Number.isFinite(n)) out[k] = Math.min(mx, Math.max(mn, Math.round(n * 10) / 10)); }
  prefs.lc = out; savePrefs();
}
const LC_FILE = path.join(DATA_DIR, 'linecheck.json');
const lc = { active: false, startedAt: 0, mode: 'guided', items: [], byKey: new Map(), steps: [], cur: -1, hot: new Map(), busy: new Set(), unarmed: new Set(), cfg: { keys: [], pairs: [], onCross: 'next' }, interrupted: false, labels: {} };
let lcLast = null;   // últimos niveles de todos los grupos (para saber qué tiras ya sonaban al empezar un paso)
let lcHistory = [];  // line checks terminados, el más reciente al final
let lcSaved = null;  // line check guardado al cerrar la app: se recupera al volver a conectar con la misma mesa
try { const f = JSON.parse(fs.readFileSync(LC_FILE, 'utf8')); lcHistory = Array.isArray(f.history) ? f.history.slice(-LC_HISTORY) : []; lcSaved = f.current || null; } catch {}

const lcMixerId = () => (state.config ? `${state.config.driver}|${state.config.ip || ''}` : '');
const lcGroups = () => (state.layout ? state.layout.groups.map((g, gi) => ({ g, gi })).filter(({ g }) => g.id !== 'vca') : []);
const lcGi = (gid) => (state.layout ? state.layout.groups.findIndex((g) => g.id === gid) : -1);
const lcSplit = (k) => { const c = String(k).lastIndexOf(':'); return [String(k).slice(0, c), Number(String(k).slice(c + 1))]; };
const lcValid = (k) => { const [gid, i] = lcSplit(k); const gi = lcGi(gid); return gi >= 0 && Number.isInteger(i) && i >= 0 && i < state.layout.groups[gi].strips.length; };
const lcLabel = (k) => { if (lc.labels[k]) return lc.labels[k]; const [gid, i] = lcSplit(k); const gi = lcGi(gid); return gi >= 0 ? stripLabel(gi, i) : k; };
const lcLevel = (k) => { const [gid, i] = lcSplit(k); const gi = lcGi(gid); const a = gi >= 0 && lcLast && lcLast[gi]; return a ? a[i] ?? -90 : -90; };
// Pares estéreo que dice la mesa (Yamaha, X32), en entradas y buses: [["ch:6", "ch:7"], …]
function lcAutoPairs() {
  const out = [];
  for (const gid of ['ch', 'bus', 'mtx']) {
    const arr = state.control && state.control[gid];
    if (!Array.isArray(arr) || lcGi(gid) < 0) continue;
    arr.forEach((c, i) => { if (c && Number.isInteger(c.pair) && c.pair > i && c.pair < arr.length) out.push([`${gid}:${i}`, `${gid}:${c.pair}`]); });
  }
  return out;
}
// Pares pedidos por la app, ya comprobados: del mismo grupo, las dos tiras elegidas y ninguna repetida.
function lcCleanPairs(pairs, keys) {
  const sel = new Set(keys), used = new Set(), out = [];
  for (const pr of Array.isArray(pairs) ? pairs.slice(0, 200) : []) {
    if (!Array.isArray(pr) || pr.length !== 2) continue;
    const [a, b] = pr.map(String);
    if (a === b || !sel.has(a) || !sel.has(b) || used.has(a) || used.has(b) || lcSplit(a)[0] !== lcSplit(b)[0]) continue;
    used.add(a); used.add(b); out.push(lcSplit(a)[1] < lcSplit(b)[1] ? [a, b] : [b, a]);
  }
  return out;
}

// side/pair: paso de un solo lado de un par estéreo ('L' o 'R') cuando se comprueban por separado; pair = las dos tiras del par.
const lcNewStep = (keys, side = null, pair = null) => ({ keys, side, pair, state: 'pending', doneAt: 0, cross: null, crossAt: 0, swapped: false, both: false,
  also: new Set(), missing: null, missingTo: null, unbalanced: false, fixed: null,
  iem: null, iemTo: null, iemMissing: null, iemBad: false, iemHits: 0, consoleOkAt: 0, wasCross: null, wasSwapped: false }); // iem: comprobación del emisor de IEM del bus (null | 'ok' | 'nosignal' | 'unchecked')
function lcStart(opts = {}) {
  if (!state.layout) return;
  // Tiras elegidas, en el orden en que llegan (es el orden del guiado). Sin elección: todas las entradas.
  let keys = Array.isArray(opts.keys) ? [...new Set(opts.keys.map(String))].filter(lcValid).slice(0, 400) : [];
  if (!keys.length) { const gi = lcGi('ch'); keys = gi >= 0 ? state.layout.groups[gi].strips.map((_, i) => `ch:${i}`) : []; }
  if (!keys.length) return;
  const pairs = lcCleanPairs(opts.pairs, keys);
  lcArchive(); // el line check anterior, si tenía algo, pasa al historial
  lc.mode = opts.mode === 'free' ? 'free' : 'guided';
  // onCross: al detectar un cruce, pasar al siguiente (y volver al final) o esperar · lrCheck: comprobar cada lado de los pares por separado
  lc.cfg = { keys, pairs, onCross: opts.onCross === 'wait' ? 'wait' : 'next', lrCheck: !!opts.lrCheck };
  lc.active = true; lc.interrupted = false; lc.startedAt = Date.now(); lc.labels = {};
  lc.items = keys.map((k) => ({ k, ok: false, peak: -90, noise: false, level: -90, above: 0, win: [] }));
  lc.byKey = new Map(lc.items.map((it) => [it.k, it]));
  const partner = new Map(pairs.flatMap(([a, b]) => [[a, b], [b, a]]));
  const done = new Set();
  lc.steps = [];
  for (const k of keys) { // un par va en la posición de la primera de sus dos tiras
    if (done.has(k)) continue;
    const j = partner.get(k);
    const sk = j != null ? (lcSplit(k)[1] < lcSplit(j)[1] ? [k, j] : [j, k]) : [k];
    sk.forEach((x) => done.add(x));
    if (sk.length === 2 && lc.cfg.lrCheck) { lc.steps.push(lcNewStep([sk[0]], 'L', sk), lcNewStep([sk[1]], 'R', sk)); continue; } // primero solo izquierda, luego solo derecha
    lc.steps.push(lcNewStep(sk));
  }
  lcGoto(lc.mode === 'guided' ? 0 : -1);
}

// Va al paso k (−1 = ninguno). El paso empieza de nuevo; conserva el aviso de cruce o de lado que falta (hasta que
// la tira suene), salvo con fresh = true (Repetir).
function lcGoto(k, fresh = false) {
  lc.cur = lc.mode === 'guided' && k >= 0 && k < lc.steps.length ? k : -1;
  const st = lc.steps[lc.cur];
  if (st) {
    Object.assign(st, lcNewStep(st.keys, st.side, st.pair), fresh ? {} : { cross: st.cross, swapped: st.swapped, missing: st.missing, missingTo: st.missingTo, fixed: st.fixed,
      iem: st.iem === 'nosignal' || st.iem === 'side' ? st.iem : null, iemTo: st.iemTo, iemMissing: st.iemMissing, iemBad: st.iemBad },
      { visits: (st.visits || 0) + 1 });
    for (const x of st.keys) { const it = lc.byKey.get(x); if (it) Object.assign(it, { ok: false, peak: -90, above: 0 }); }
  }
  // Las tiras que ya suenan al empezar el paso (ambiente, reproducción…) no cuentan como cruce hasta que se callen.
  // Y si la propia tira del paso ya suena al empezar (p. ej. le llega la señal cruzada de otra), no cuenta hasta que se calle:
  // solo vale la señal que empieza después de llegar al paso.
  lc.hot = new Map();
  lc.busy = new Set();
  lc.unarmed = new Set();
  const thr = lcPrefs().signal;
  if (st && lcLast) lcGroups().forEach(({ g, gi }) => (lcLast[gi] || []).forEach((db, i) => {
    const x = `${g.id}:${i}`;
    if (db >= thr) (st.keys.includes(x) ? lc.unarmed : lc.busy).add(x);
  }));
  if (lc.mode === 'guided' && lc.active && lc.cur < 0) lcFinish(); // no quedan pasos: terminado
  if (driver && typeof driver.lineCheckCue === 'function') driver.lineCheckCue(lc.active && st ? st.keys : [], lc.active); // el simulador hace de técnico de escenario
  lcSend(); lcSave(true);
}
// Siguiente paso pendiente después de k (y si no hay, el primero pendiente desde el principio); −1 si no queda ninguno.
function lcNextPending(k) {
  for (let j = k + 1; j < lc.steps.length; j++) if (lc.steps[j].state === 'pending') return j;
  for (let j = 0; j <= k && j < lc.steps.length; j++) if (lc.steps[j].state === 'pending') return j;
  return -1;
}
function lcFinish() { lc.active = false; lc.cur = -1; lc.finishedAt = Date.now(); if (driver && typeof driver.lineCheckCue === 'function') driver.lineCheckCue([], false); }
function lcCommand(msg) {
  if (msg.type === 'lc-start') { lcStart(msg); return; }
  if (msg.type === 'lc-stop') { if (lc.active) lcFinish(); if (driver && typeof driver.lineCheckCue === 'function') driver.lineCheckCue([], false); lcSend(); lcSave(true); return; }
  if (msg.type === 'lc-resume') { // seguir un line check interrumpido (la app se cerró) o terminado antes de tiempo
    if (lc.active || !lc.steps.length) return;
    lc.active = true; lc.interrupted = false; lc.finishedAt = 0;
    if (lc.mode === 'guided') lcGoto(lcNextPending(-1)); else { if (driver && typeof driver.lineCheckCue === 'function') driver.lineCheckCue([], true); lcSend(); lcSave(true); }
    return;
  }
  if (!lc.active || lc.mode !== 'guided') return;
  const st = lc.steps[lc.cur];
  if (msg.type === 'lc-next') { if (st && st.state === 'pending') st.state = 'skip'; lcGoto(lcNextPending(lc.cur)); }
  else if (msg.type === 'lc-prev') lcGoto(Math.max(0, lc.cur - 1));
  else if (msg.type === 'lc-repeat') lcGoto(lc.cur, true);
  else if (msg.type === 'lc-goto' && Number.isInteger(msg.step) && msg.step >= 0 && msg.step < lc.steps.length) lcGoto(msg.step);
}

function lcLevels(levels) {
  lcLast = levels;
  if (!lc.active || !state.layout) return;
  const now = Date.now(), guided = lc.mode === 'guided', thr = lcPrefs().signal;
  for (const { g, gi } of lcGroups()) {
    (levels[gi] || []).forEach((db, i) => {
      const k = `${g.id}:${i}`;
      if (guided) { // señal de cada tira en el paso actual, elegida o no
        const h = lc.hot.get(k) || { above: 0, since: 0, peak: -90, total: 0, t: 0 };
        if (db >= thr) {
          h.above++; if (h.above === LC_HITS) h.since = now; if (db > h.peak) h.peak = db;
          if (h.above > LC_HITS) h.total += now - h.t; // tiempo total con señal en este paso (para elegir el cruce)
        } else { h.above = 0; lc.busy.delete(k); lc.unarmed.delete(k); }
        h.t = now;
        lc.hot.set(k, h);
      }
      const it = lc.byKey.get(k);
      if (!it) return;
      it.level = db;
      if (db > it.peak) it.peak = db;
      it.above = db >= thr ? it.above + 1 : 0;
      if (!guided && it.above >= LC_HITS) it.ok = true; // en guiado se marca solo la tira que toca (ver lcGuided)
      it.win.push([now, db]);
      while (it.win.length && now - it.win[0][0] > LC_NOISE_SECONDS * 1000) it.win.shift();
      if (!it.noise && it.win.length > 20 && now - it.win[0][0] >= (LC_NOISE_SECONDS - 0.5) * 1000) {
        let mn = 0, mx = -200;
        for (const [, v] of it.win) { if (v < mn) mn = v; if (v > mx) mx = v; }
        if (mx <= LC_NOISE_MAX && mn >= LC_NOISE_MIN && mx - mn < LC_NOISE_RANGE) it.noise = true;
      }
    });
  }
  if (guided) lcGuided(now);
  lcSave();
}

function lcGuided(now) {
  const st = lc.steps[lc.cur];
  if (!st) return;
  const P = lcPrefs(), crossMs = P.cross * 1000;
  const gid = lcSplit(st.keys[0])[0];
  const hot = (k) => { const h = lc.hot.get(k); return h && h.above >= LC_HITS && !lc.unarmed.has(k) ? h : null; };
  // En un paso de un solo lado, el otro lado del par (mate) debe callar: si suena él solo, los lados están invertidos.
  const mate = st.side ? st.pair.find((k) => k !== st.keys[0]) : null;
  // Tiras del mismo grupo que suenan además de las del paso (una entrada suena también en sus buses, y un bus en el máster)
  const others = [...lc.hot].filter(([k, h]) => h.above >= LC_HITS && !st.keys.includes(k) && k !== mate && !lc.busy.has(k) && lcSplit(k)[0] === gid);
  // Candidatas a cruce: las que han sonado al menos `cross` segundos en este paso, de la que más a la que menos (hasta tres)
  // En DiGiCo las auxiliares (A) y los grupos (G) van juntos en «Buses»: que el grupo del máster suene a la vez que una auxiliar
  // es normal, así que solo se comparan tiras del mismo tipo.
  const kindOf = (k) => { const [, i] = lcSplit(k), s = state.layout.groups[lcGi(gid)].strips[i]; return gid === 'bus' && s ? (/^[A-Z]*/i.exec(s.num || '') || [''])[0] : ''; };
  const candidates = () => [...lc.hot].filter(([k, h]) => h.total >= crossMs && !st.keys.includes(k) && !lc.busy.has(k) && lcSplit(k)[0] === gid && kindOf(k) === kindOf(st.keys[0]))
    .sort((a, b) => b[1].total - a[1].total).slice(0, 3).map(([k]) => k);
  const sides = st.keys.map(hot);
  st.both = !!(mate && sides.every(Boolean) && hot(mate)); // se pide un solo lado y suenan los dos: no se da por bueno
  const consoleOk = sides.every(Boolean) && !st.both;
  // Bus con emisor de IEM: además de salir de la mesa, la señal tiene que llegar al emisor. Sin datos del emisor
  // (todavía no hay comunicación con emisores reales) se da por bueno con la mesa y el emisor queda "sin comprobar".
  const iemMap = iemByKey(), ems = st.keys.filter((k) => iemMap.has(k));
  let iemOk = true;
  if (ems.length && !ems.every(iemLiveKey)) st.iem = 'unchecked';
  else if (ems.length && consoleOk && st.state !== 'ok') {
    const got = ems.every((k) => (iemInput(k) ?? -90) >= P.signal);
    st.iemHits = got ? st.iemHits + 1 : 0;
    if (st.iemHits >= LC_HITS) { st.iem = 'ok'; st.iemMissing = null; st.iemTo = null; }
    else {
      iemOk = false;
      if (!st.consoleOkAt) st.consoleOkAt = now;
      if (now - st.consoleOkAt >= crossMs) {
        // sale de la mesa y no llega: a ningún lado ('nosignal', ¿llega a otro emisor?) o solo a uno ('side')
        const missing = ems.filter((k) => (iemInput(k) ?? -90) < P.signal);
        st.iem = missing.length < ems.length ? 'side' : 'nosignal'; st.iemBad = st.iem;
        st.iemMissing = st.iem === 'side' ? missing : null;
        st.iemTo = st.iem === 'nosignal' ? [...iemMap.keys()].find((k) => !st.keys.includes(k) && (iemInput(k) ?? -90) >= P.signal) || null : null;
        if (!st.crossAt) st.crossAt = now;
      }
    }
  } else if (ems.length && !consoleOk) st.consoleOkAt = 0;
  if (consoleOk && iemOk) {
    const top = Math.max(...sides.map((h) => h.peak));
    if (gid === 'ch') for (const [k, h] of others) if (h.peak >= top - P.also) st.also.add(k); // en salidas, que suenen varias es normal
    if (st.state !== 'ok') {
      // había un problema y ya llega bien: queda anotado
      const cross = st.cross || st.wasCross, swapped = st.cross ? st.swapped : !!st.wasSwapped;
      if (cross || st.missing != null || st.iemBad) st.fixed = { cross, swapped, missing: st.missing, iem: st.iemBad || false }; // iem: 'nosignal' | 'side'
      st.state = 'ok'; st.doneAt = now; st.cross = null; st.swapped = false; st.missing = null; st.missingTo = null;
      st.unbalanced = sides.length === 2 && Math.abs(sides[0].peak - sides[1].peak) > P.stereo;
      for (const k of st.keys) { const it = lc.byKey.get(k); if (it) it.ok = true; }
    }
  }
  if (st.state === 'ok') { if (now - st.doneAt >= LC_ADVANCE_MS) lcGoto(lcNextPending(lc.cur)); return; }
  // Los avisos se mantienen aunque la señal pare, hasta que el paso se dé por bueno o se repita.
  const lit = st.keys.filter((k, n) => sides[n]);
  // ya suena la que toca: el cruce se borra, pero se recuerda para anotarlo como corregido al darse por bueno
  if (lit.length) { if (st.cross) { st.wasCross = st.cross; st.wasSwapped = st.swapped; } st.cross = null; st.swapped = false; }
  // Par estéreo con un solo lado: cuál falta y, si suena otra tira a la vez, por dónde puede estar entrando
  if (st.keys.length === 2 && lit.length === 1 && now - hot(lit[0]).since >= crossMs) {
    st.missing = st.keys.find((k) => k !== lit[0]);
    const c = candidates().slice(0, 2);
    if (c.length) st.missingTo = c;
    if (!st.crossAt) st.crossAt = now;
  }
  // Posible cruce: la que toca no suena y otras sí. Si es el otro lado del par, los lados están invertidos.
  if (!lit.length && st.missing == null) {
    const c = candidates();
    if (c.length) { if (!st.crossAt) st.crossAt = now; st.cross = c; st.swapped = !!mate && c.includes(mate); }
  }
  // Con onCross = 'next', tras mostrar el aviso (cruce o lado que falta) un momento se pasa al siguiente; el paso queda
  // pendiente y se vuelve a él al final. Solo la primera vez: al volver a él, espera (es cuando se revisa ese canal).
  if (st.crossAt && now - st.crossAt >= LC_ADVANCE_MS && lc.cfg.onCross !== 'wait' && st.visits <= 1) {
    const nx = lcNextPending(lc.cur);
    if (nx >= 0 && nx !== lc.cur) lcGoto(nx);
  }
}

// Filas del informe: una por paso (guiado) o por tira (libre)
function lcRows(src = lc) {
  const byKey = new Map(src.items.map((it) => [it.k, it]));
  const r1 = (v) => Math.round(v * 10) / 10;
  if (src.mode === 'guided' && src.steps.length) {
    const rows = src.steps.map((s, n) => ({
      sounding: src === lc && lc.active && n === lc.cur && s.state === 'pending' && s.keys.some((k) => lc.unarmed.has(k)), // ya sonaba al llegar al paso: no cuenta hasta que calle
      keys: s.keys, label: s.keys.map(lcLabel).join(' + '), state: s.state, side: s.side, swapped: s.swapped, both: s.both,
      missingTo: (s.missingTo || []).map(lcLabel).join(', '),
      peak: r1(Math.max(...s.keys.map((k) => (byKey.get(k) || { peak: -90 }).peak))), peaks: s.keys.map((k) => r1((byKey.get(k) || { peak: -90 }).peak)),
      cross: (s.cross || []).map(lcLabel).join(', '), also: [...s.also].map(lcLabel), missing: s.missing != null ? lcLabel(s.missing) : '', unbalanced: s.unbalanced,
      noise: s.keys.some((k) => (byKey.get(k) || {}).noise), crossFrom: [],
      noisy: s.keys.length > 1 ? s.keys.filter((k) => (byKey.get(k) || {}).noise).map(lcLabel) : [], // en un par, qué lado tiene el ruido
      fixed: s.fixed ? { cross: (s.fixed.cross || []).map(lcLabel).join(', '), swapped: !!s.fixed.swapped, missing: s.fixed.missing != null ? lcLabel(s.fixed.missing) : '', iem: s.fixed.iem || false } : null,
      iem: (() => { // emisor de IEM de este bus (si tiene)
        const m = iemByKey(), k = s.keys.find((x) => m.has(x));
        if (!k) return null;
        const to = s.iemTo && m.get(s.iemTo);
        return { label: iemLabel(s.keys), state: s.iem || (s.keys.filter((x) => m.has(x)).every(iemLiveKey) ? 'pending' : 'unchecked'), to: to ? `${to.label} (${lcLabel(s.iemTo)})` : '',
          missing: (s.iemMissing || []).map(lcLabel).join(', ') };
      })(),
    }));
    // La tira por la que entró la señal de otro paso también se marca ("recibe la señal de…")
    const at = new Map(); rows.forEach((r, n) => r.keys.forEach((k) => at.set(k, n)));
    // (salvo el otro lado del mismo par: con los lados invertidos ya lo dice su aviso)
    src.steps.forEach((s, n) => [...(s.cross || []), ...(s.missingTo || [])].forEach((k) => {
      if (at.has(k) && at.get(k) !== n && !(s.swapped && s.pair && s.pair.includes(k))) rows[at.get(k)].crossFrom.push(rows[n].label);
    }));
    return rows;
  }
  return src.items.map((it) => ({ keys: [it.k], label: lcLabel(it.k), state: it.ok ? 'ok' : 'pending', peak: r1(it.peak), peaks: [r1(it.peak)], cross: '', also: [], missing: '', unbalanced: false, noise: it.noise, noisy: [], crossFrom: [], fixed: null, side: null, swapped: false, both: false, missingTo: '', iem: null }));
}
// Resumen de un line check para el historial y la comparación
function lcSummary() {
  return { t: lc.startedAt, end: lc.finishedAt || Date.now(), mixer: (state.layout && state.layout.mixer && state.layout.mixer.name) || '', mode: lc.mode, rows: lcRows() };
}
// Guarda en el historial el line check actual si tiene algo hecho y aún no está (al empezar otro o al cambiar de mesa)
function lcArchive() {
  if (!lc.steps.length && !lc.items.length) return;
  if (!lcRows().some((r) => r.state !== 'pending')) return;
  lcHistory = lcHistory.filter((h) => h.t !== lc.startedAt);
  lcHistory.push(lcSummary());
  lcHistory = lcHistory.slice(-LC_HISTORY);
}
// Estado actual en el archivo (cada 2 s como mucho mientras se mide; enseguida con now = true)
let lcSaveTimer = null;
function lcSave(now = false) {
  if (now) { clearTimeout(lcSaveTimer); lcSaveTimer = null; return lcWrite(); }
  if (!lcSaveTimer) lcSaveTimer = setTimeout(() => { lcSaveTimer = null; lcWrite(); }, 2000);
}
function lcWrite() {
  const labels = {}; for (const it of lc.items) labels[it.k] = lcLabel(it.k);
  const current = lc.items.length ? {
    mixer: lcMixerId(), mode: lc.mode, cfg: lc.cfg, startedAt: lc.startedAt, finishedAt: lc.finishedAt || 0, active: lc.active, cur: lc.cur, labels,
    items: lc.items.map((it) => ({ k: it.k, ok: it.ok, peak: it.peak, noise: it.noise })),
    steps: lc.steps.map((s) => ({ keys: s.keys, side: s.side, pair: s.pair, state: s.state, cross: s.cross, swapped: s.swapped, also: [...s.also], missing: s.missing,
      missingTo: s.missingTo, unbalanced: s.unbalanced, fixed: s.fixed, iem: s.iem, iemTo: s.iemTo, iemMissing: s.iemMissing, iemBad: s.iemBad })),
  } : null;
  const hist = lc.items.length && !lc.active ? [...lcHistory.filter((h) => h.t !== lc.startedAt), lcSummary()].slice(-LC_HISTORY) : lcHistory;
  try { fs.writeFileSync(LC_FILE, JSON.stringify({ current, history: hist })); } catch (e) { console.error('No se pudo guardar linecheck.json:', e.message); }
}
// Recupera el line check guardado si es de la misma mesa. Si estaba en marcha, queda como interrumpido (se puede seguir).
function lcRestore() {
  const f = lcSaved; lcSaved = null;
  if (!f || f.mixer !== lcMixerId() || !Array.isArray(f.items)) return;
  Object.assign(lc, { mode: f.mode === 'free' ? 'free' : 'guided', cfg: { keys: [], pairs: [], onCross: 'next', lrCheck: false, ...(f.cfg || {}) }, startedAt: f.startedAt || 0, finishedAt: f.finishedAt || 0,
    active: false, interrupted: !!f.active, cur: -1, labels: f.labels || {} });
  lc.items = f.items.map((it) => ({ k: it.k, ok: !!it.ok, peak: Number(it.peak) || -90, noise: !!it.noise, level: -90, above: 0, win: [] }));
  lc.byKey = new Map(lc.items.map((it) => [it.k, it]));
  lc.steps = (f.steps || []).map((s) => ({ ...lcNewStep(s.keys, s.side || null, s.pair || null), state: s.state, cross: s.cross == null ? null : [].concat(s.cross),
    swapped: !!s.swapped, also: new Set(s.also || []), missing: s.missing, missingTo: s.missingTo || null, unbalanced: !!s.unbalanced, fixed: s.fixed || null,
    iem: s.iem || null, iemTo: s.iemTo || null, iemMissing: s.iemMissing || null, iemBad: s.iemBad || false }));
}

function lcPayload() {
  const st = lc.steps[lc.cur];
  // Último line check terminado distinto del actual, para comparar
  const prev = [...lcHistory].reverse().find((h) => h.t !== lc.startedAt) || null;
  return {
    type: 'lc', active: lc.active, interrupted: lc.interrupted, startedAt: lc.startedAt, finishedAt: lc.finishedAt || 0, mode: lc.mode, cur: lc.cur,
    groups: lcGroups().map(({ g }) => ({ id: g.id, name: g.name, strips: g.strips.map((s, i) => ({ k: `${g.id}:${i}`, num: s.num, label: lcLabel(`${g.id}:${i}`), named: !!s.name })) })),
    cfg: lc.cfg, autoPairs: lcAutoPairs(), prefs: lcPrefs(), limits: LC_LIMITS,
    rows: lcRows(),
    live: st ? st.keys.map((k) => Math.round(lcLevel(k) * 10) / 10) : [],
    levels: lc.active ? Object.fromEntries(lc.items.map((it) => [it.k, Math.round(it.level * 10) / 10])) : {},
    prev: prev && { t: prev.t, mixer: prev.mixer, rows: prev.rows.map((r) => ({ keys: r.keys, label: r.label, state: r.state, peak: r.peak })) },
  };
}
function lcSend() { if (state.layout) linkBroadcast(lcPayload()); }
setInterval(() => { if (lc.active) lcSend(); }, 250);

// Informe del line check en CSV: el actual o, si no hay, el último terminado
function lcCsv() {
  const src = lc.items.length ? { ...lcSummary(), rows: lcRows() } : lcHistory[lcHistory.length - 1];
  if (!src) return [['line check'], ['sin datos']];
  const st = { ok: 'con señal', skip: 'saltado', pending: 'sin señal' };
  const rows = [['line check', fmtDate(src.t), fmtTime(src.t), src.mixer, src.mode === 'guided' ? 'guiado' : 'libre'], [],
    ['paso', 'tira', 'estado', 'pico_dB', 'avisos', 'ruido', 'emisor_iem']];
  src.rows.forEach((r, n) => {
    const warns = [r.swapped ? `entra por el otro lado (${r.cross}): ¿izquierda y derecha invertidas?` : r.cross && `la señal entra por ${r.cross}`,
      r.crossFrom && r.crossFrom.length && `recibe la señal de ${r.crossFrom.join(', ')}`,
      r.missing && `falta ${r.missing}${r.missingTo ? ` (¿entra por ${r.missingTo}?)` : ''}`, r.unbalanced && 'lados con niveles distintos',
      r.fixed && (r.fixed.swapped ? 'corregido: lados invertidos' : r.fixed.cross ? `corregido: entraba por ${r.fixed.cross}` : r.fixed.missing ? `corregido: faltaba ${r.fixed.missing}` : r.fixed.iem ? (r.fixed.iem === 'side' ? 'corregido: al emisor le faltaba un lado' : 'corregido: no llegaba al emisor') : ''),
      r.also && r.also.length && `también suena ${r.also.join(', ')}`].filter(Boolean).join('; ');
    rows.push([n + 1, r.label, st[r.state] || r.state, r.state === 'ok' ? r.peak : '', warns, r.noise ? (r.noisy && r.noisy.length ? `posible ruido en ${r.noisy.join(', ')}` : 'posible ruido') : '',
      r.iem ? `${r.iem.label}: ${{ ok: 'llega', nosignal: `no llega${r.iem.to ? ` (llega a ${r.iem.to})` : ''}`, side: `solo llega un lado (falta ${r.iem.missing})`,
        unchecked: 'sin comprobar', pending: 'pendiente' }[r.iem.state] || r.iem.state}` : '']);
  });
  return rows;
}

function broadcast(obj, filter = () => true) {
  const msg = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1 && filter(c)) c.send(msg);
}
function setStatus(s) {
  if (s.state === 'lost' && state.status && state.status.state === 'connected') raise('mixerLost', 'mixer', { detail: s.detail }, 'hot');
  state.status = s;
  broadcast({ type: 'status', ...s });
  console.log(`[${s.state}] ${s.detail}`);
}
// JSON no admite -Infinity: se envía como null en faders ("-inf").
const encVal = (v) => (v === -Infinity ? '-inf' : v);
const enc = (c) => ({ caps: c.caps, ch: c.ch.map(encStrip), main: c.main.map(encStrip), bus: (c.bus || []).map(encStrip), mtx: (c.mtx || []).map(encStrip), vca: (c.vca || []).map(encStrip) });
const encStrip = (s) => ({ ...s, fader: encVal(s.fader) });
const meterPointMsg = () => ({ type: 'meter-point', value: prefs.meterPoint, supported: !!(driver && typeof driver.setMeterPoint === 'function') });
const CONTROL_ONLY = new Set(['set', 'connect', 'shure-set', 'iem-set', 'iem-detect', 'shure-scan', 'meter-point', 'history-clear', 'clip-log-clear', 'lc-prefs',
  'alert-prefs', 'alerts-clear', 'profile-save', 'profile-load', 'profile-del', 'mix-link', 'mix-revoke']);
// El músico (enlace ?m=…) puede mover el fader y el ON de su propio auxiliar, aunque no tenga la clave de control.
const musicianSet = (ws, msg) => msg.type === 'set' && ws.mixLock != null && msg.g === 'bus' && msg.i === ws.mixLock && (msg.key === 'fader' || msg.key === 'on');
// La clave solo se le muestra al propio ordenador (para el QR de control).
const roleMsg = (ws) => ({ type: 'role', role: ws.canControl ? 'control' : 'viewer', ...(ws.local ? { key: prefs.controlKey } : {}), ...(ws.mixLock != null ? { mix: ws.mixLock } : {}) });
const infoMsg = () => ({ type: 'config', config: state.config, urls: lanUrls(), ifaces: lanAddresses().map((a) => a.name), version: APP_VERSION });

function startDriver(cfg) {
  if (driver) { driver.removeAllListeners(); driver.stop(); driver = null; }
  state.layout = state.levels = state.raw = state.control = state.meterFall = state.meterRise = state.gr = state.scene = null;
  resetShowLog();
  lcArchive(); if (lc.items.length) lcWrite(); // el line check de la mesa anterior queda en el historial
  Object.assign(lc, { active: false, interrupted: false, items: [], byKey: new Map(), steps: [], cur: -1, startedAt: 0, finishedAt: 0, labels: {} }); lcLast = null;
  broadcast({ type: 'clip-log', events: [] });
  broadcast({ type: 'history-cleared' });
  broadcast({ type: 'reset' });
  state.config = cfg;
  broadcast(infoMsg());
  broadcast(meterPointMsg());
  if (!cfg) return setStatus({ state: 'setup', detail: 'Elige tu mesa para empezar', key: 'st.setup' });
  try { driver = createDriver(cfg.driver, { ...cfg, meterPoint: prefs.meterPoint }); }
  catch (e) { return setStatus({ state: 'error', detail: e.message, key: 'st.driverError', p: { msg: e.message } }); }
  broadcast(meterPointMsg());
  driver.on('status', setStatus);
  driver.on('layout', (l) => { state.layout = l; broadcast({ type: 'layout', ...l }); if (ROLE === 'sala') { if (lcSaved) lcRestore(); lcSend(); } }); // nombres para elegir en el line check; recupera el guardado
  driver.on('levels', (g) => { state.levels = g; dirty = true; if (ROLE === 'sala') { logLevels(g); lcLevels(g); } });
  driver.on('raw', (r) => { state.raw = r; });
  driver.on('meterPoint', (v) => { prefs.meterPoint = v; broadcast(meterPointMsg()); });
  // Control (solo drivers que lo admiten): estado completo y cambios sueltos.
  if (driver.rise != null) state.meterRise = driver.rise; // suavizado de la subida: solo lo pide DiGiCo
  driver.on('meterRise', (v) => { state.meterRise = v; broadcast({ type: 'meter-rise', value: v }); });
  driver.on('meterFall', (v) => { state.meterFall = v; broadcast({ type: 'meter-fall', value: v }); }); // caída del medidor ajustada desde el diagnóstico
  driver.on('control', (c) => { state.control = c; broadcast({ type: 'control', ...enc(c) }); for (const ws of wss.clients) if (ws.readyState === 1) ws.send(JSON.stringify(mixesMsg(ws))); });
  driver.on('gr', (g) => { state.gr = g; grDirty = true; }); // reducción de ganancia de compresor y puerta de las entradas (dB)
  driver.on('scene', (sc) => { const changed = !!state.scene && (state.scene.num !== sc.num || state.scene.name !== sc.name); state.scene = sc; broadcast({ type: 'scene', ...sc, changed }); });
  driver.on('send', (p) => broadcast({ type: 'send', ...p, value: encVal(p.value) }, (ws) => ws.mixBus === p.bus));
  driver.on('param', (p) => {
    const c = state.control && state.control[p.g] && state.control[p.g][p.i];
    if (c) c[p.key] = p.value;
    broadcast({ type: 'param', ...p, value: encVal(p.value) }, (ws) => ws !== p.origin);
  });
  driver.start();
}

linkWss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'msgs', list: messages.slice(-30) }));
  ws.send(JSON.stringify(lcPayload()));
  ws.on('message', (m) => {
    let msg;
    try { msg = JSON.parse(m); } catch { return; }
    handleShared(ws, msg); // cualquier otra cosa se ignora
  });
});

wss.on('connection', (ws, req) => {
  // Si se conecta un móvil (no este mismo ordenador), apuntamos por qué dirección ha llegado.
  const localAddr = String(req.socket.localAddress || '').replace(/^::ffff:/, '');
  const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (net.isIPv4(localAddr) && !localAddr.startsWith('127.') && remote !== localAddr && localAddr !== provenAddress) {
    provenAddress = localAddr;
    setImmediate(() => broadcast(infoMsg()));
  }
  const local = isLoopback(req.socket);
  ws.local = local;
  ws.canControl = local || sameKey(new URL(req.url, 'http://x').searchParams.get('k'), prefs.controlKey);
  ws.mixLock = ws.canControl ? null : mixBusOf(new URL(req.url, 'http://x').searchParams.get('m')); // enlace de músico
  ws.send(JSON.stringify(roleMsg(ws)));
  ws.send(JSON.stringify(infoMsg()));
  ws.send(JSON.stringify({ type: 'status', ...state.status }));
  if (state.layout) ws.send(JSON.stringify({ type: 'layout', ...state.layout }));
  if (state.control) ws.send(JSON.stringify({ type: 'control', ...enc(state.control) }));
  if (state.meterFall) ws.send(JSON.stringify({ type: 'meter-fall', value: state.meterFall }));
  if (state.meterRise != null) ws.send(JSON.stringify({ type: 'meter-rise', value: state.meterRise }));
  ws.send(JSON.stringify(shureMsg()));
  ws.send(JSON.stringify(iemMsg()));
  ws.send(JSON.stringify(meterPointMsg()));
  ws.send(JSON.stringify({ type: 'clip-log', events: clipLog.slice(-300) }));
  if (state.scene) ws.send(JSON.stringify({ type: 'scene', ...state.scene, changed: false }));
  ws.send(JSON.stringify(mixesMsg(ws)));
  ws.send(JSON.stringify(wlMsg()));
  if (ws.mixLock == null) ws.send(JSON.stringify(alertsMsg()));
  if (ws.canControl) ws.send(JSON.stringify(profilesMsg()));
  if (ROLE === 'sala') {
    ws.send(JSON.stringify({ type: 'msgs', list: messages.slice(-30) }));
    ws.send(JSON.stringify(lcPayload()));
  }
  ws.on('message', (m) => {
    let msg;
    try { msg = JSON.parse(m); } catch { return; }
    if (msg.type === 'raw') ws.wantsRaw = !!msg.on;
    if (msg.type === 'nics') return ws.send(JSON.stringify(nicsMsg()));
    if (ROLE === 'sala' && handleShared(ws, msg)) return;
    // Quien no tiene la clave solo puede medir: nada de lo que modifica la mesa o los ajustes compartidos.
    if (!ws.canControl && CONTROL_ONLY.has(msg.type) && !musicianSet(ws, msg)) return;
    if (msg.type === 'mix-open') { // abrir la mezcla de un auxiliar: estado de todos los envíos y, después, sus cambios
      if (!canMix(ws, msg.bus)) return;
      ws.mixBus = msg.bus;
      if (typeof driver.watchSends === 'function') driver.watchSends(msg.bus);
      return ws.send(JSON.stringify({ type: 'sends', bus: msg.bus, list: encSends(driver.sendsOf(msg.bus)) }));
    }
    if (msg.type === 'mix-close') { ws.mixBus = null; return; }
    if (msg.type === 'send-set') {
      if (!canMix(ws, msg.bus) || !Number.isInteger(msg.i) || !['level', 'on'].includes(msg.key)) return;
      let value = msg.value === '-inf' ? -Infinity : msg.value;
      if (msg.key === 'on') value = !!value; else if (!(value === -Infinity || Number.isFinite(value))) return;
      value = driver.setSend(msg.bus, msg.i, msg.key, value);
      if (value === undefined) return;
      return broadcast({ type: 'send', bus: msg.bus, i: msg.i, key: msg.key, value: encVal(value) }, (other) => other !== ws && other.mixBus === msg.bus);
    }
    if (msg.type === 'mix-link' || msg.type === 'mix-revoke') { // enlaces de músico: solo desde el propio ordenador
      const bus = msg.bus;
      if (!ws.local || !Number.isInteger(bus) || bus < 0 || bus > 63) return;
      prefs.mixes = { ...(prefs.mixes || {}) };
      if (msg.type === 'mix-link') prefs.mixes[bus] = prefs.mixes[bus] || newControlKey();
      else { delete prefs.mixes[bus]; for (const c of wss.clients) if (c.mixLock === bus) { c.mixLock = null; c.close(); } }
      savePrefs();
      for (const c of wss.clients) if (c.readyState === 1) c.send(JSON.stringify(mixesMsg(c)));
      return;
    }
    if (msg.type === 'alert-prefs') { setAlertPrefs(msg.prefs); return broadcast(alertsMsg()); }
    if (msg.type === 'alerts-clear') { alerts = []; return broadcast(alertsMsg()); }
    if (msg.type === 'profile-save' || msg.type === 'profile-load' || msg.type === 'profile-del') {
      const name = profileName(msg.name);
      if (!name) return;
      if (msg.type === 'profile-save') profileSave(name);
      else if (msg.type === 'profile-del') { profiles = profiles.filter((x) => x.name !== name); profilesWrite(); }
      else if (!profileLoad(name)) return;
      broadcast(profilesMsg(), (c) => c.canControl);
      return ws.send(JSON.stringify({ type: 'profile-done', action: msg.type.slice(8), name }));
    }
    if (msg.type === 'control-key-regen' && ws.local) {
      prefs.controlKey = newControlKey(); savePrefs();
      for (const c of wss.clients) if (!c.local) { c.canControl = false; c.send(JSON.stringify(roleMsg(c))); c.close(); }
      return ws.send(JSON.stringify(roleMsg(ws)));
    }
    if (msg.type === 'lc-prefs') { setLcPrefs(msg.prefs); return lcSend(); } // umbrales del line check (ajuste compartido: solo con control)
    if (msg.type === 'shure-scan') { // buscar equipos Shure en la red de un adaptador
      const nic = typeof msg.nic === 'string' && /^[A-Za-z0-9_.:-]{1,16}$/.test(msg.nic) ? msg.nic : '';
      return shureScan(nic).then((r) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'shure-scan', nic, ...r })));
    }
    if (msg.type === 'iem-detect') { // leer del emisor su modelo, canales, modo y nombres
      const ip = String(msg.ip || '').trim();
      return (net.isIPv4(ip) ? iemDetect(ip).catch(() => null) : Promise.resolve(null))
        .then((info) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'iem-detect', ip, info })));
    }
    if (msg.type === 'iem-set') { // emisores de IEM: qué bus llega a cada canal
      const list = sanitizeIem(msg.list);
      if (!list) return ws.send(JSON.stringify({ type: 'shure-error', error: 'Revisa la IP del emisor.', key: 'err.shureIp' }));
      iemList = list;
      try { fs.writeFileSync(IEM_FILE, JSON.stringify(list, null, 2)); } catch (e) { console.error('No se pudo guardar iem.json:', e.message); }
      syncIemTx(); broadcast(iemMsg()); return lcSend();
    }
    if (msg.type === 'history-get') {
      const keys = validKeys(msg.keys);
      return ws.send(JSON.stringify({ type: 'history', keys, ...historyFor(keys, 1200) }));
    }
    if (msg.type === 'clip-log-clear') {
      clipLog = []; lastClip.clear();
      return broadcast({ type: 'clip-log', events: [] });
    }
    if (msg.type === 'history-clear') {
      histClear();
      return broadcast({ type: 'history-cleared' });
    }
    if (msg.type === 'clear-peaks') {
      // Un móvil ha borrado picos: se reenvía a los demás (todo, o un canal concreto).
      const out = { type: 'clear-peaks' };
      if (typeof msg.g === 'string' && Number.isInteger(msg.i)) { out.g = msg.g.slice(0, 16); out.i = msg.i; }
      return broadcast(out, (other) => other !== ws);
    }
    if (msg.type === 'meter-point') {
      if (!METER_POINTS.includes(msg.value)) return;
      prefs.meterPoint = msg.value;
      savePrefs();
      if (driver && typeof driver.setMeterPoint === 'function') driver.setMeterPoint(msg.value);
      return broadcast(meterPointMsg());
    }
    if (msg.type === 'shure-set') {
      const list = sanitizeShure(msg.list);
      if (!list) return ws.send(JSON.stringify({ type: 'shure-error', error: 'Revisa la IP del receptor.', key: 'err.shureIp' }));
      shureList = list;
      try { fs.writeFileSync(SHURE_FILE, JSON.stringify(list, null, 2)); } catch (e) { console.error('No se pudo guardar shure.json:', e.message); }
      return startShure();
    }
    if (msg.type === 'set' && msg.key === 'ext') {
      const i = msg.i;
      if (msg.g !== 'ch' || !Number.isInteger(i) || !Number.isFinite(msg.value)) return;
      // Solo en canales sin ganancia HA.
      if (state.control && state.control.ch[i] && state.control.ch[i].gain != null && state.control.ch[i].gainKind !== 'trim') return; // con previo propio manda el de la mesa
      const r = receivers.find((x) => Object.values(x.map).some((l) => l.includes(i)));
      const value = r && r.setGain(i, msg.value);
      if (value === undefined || !ext[i]) return;
      // La misma entrada del receptor puede llegar a varios canales de la mesa: todos muestran el valor nuevo.
      for (const j of r.linked(i)) {
        if (!ext[j]) continue;
        ext[j] = { ...ext[j], gain: value };
        broadcast({ type: 'param', g: 'ch', i: j, key: 'ext', value: ext[j] }, j === i ? (other) => other !== ws : undefined);
      }
      return;
    }
    if (msg.type === 'set' && driver && typeof driver.set === 'function' && state.control) {
      const { g, i, key } = msg;
      if (!['ch', 'main', 'bus', 'mtx', 'vca'].includes(g) || !Number.isInteger(i) || !['fader', 'on', 'gain'].includes(key)) return;
      if (key === 'gain' && g !== 'ch') return; // Mix, Matrices y Stereo no tienen previo
      let value = msg.value === '-inf' ? -Infinity : msg.value;
      if (key === 'on') value = !!value;
      else if (!(value === -Infinity || Number.isFinite(value))) return;
      value = driver.set(g, i, key, value);
      if (value === undefined) return;
      // Los demás móviles se enteran enseguida; la mesa lo confirma después.
      const c = state.control[g] && state.control[g][i];
      if (c) { c[key] = value; broadcast({ type: 'param', g, i, key, value: encVal(value) }, (other) => other !== ws); }
    }
    if (msg.type === 'connect') {
      const { cfg, error } = sanitize(msg);
      if (error) return ws.send(JSON.stringify({ type: 'connect-error', error, key: sanitize(msg).key, p: sanitize(msg).p }));
      saveConfig(cfg);
      startDriver(cfg);
    }
  });
});

setInterval(() => {
  if (!dirty || !state.levels) return;
  dirty = false;
  broadcast({ type: 'meters', g: state.levels.map((a) => a.map(q)) });
}, 60);
setInterval(() => { if (state.raw) broadcast({ type: 'raw', raw: state.raw }, (c) => c.wantsRaw); }, 500);
// Reducción de ganancia: como mucho 10 veces por segundo, en medios dB
let grDirty = false;
setInterval(() => {
  if (!grDirty || !state.gr) return;
  grDirty = false;
  const qq = (a) => (a || []).map((v) => Math.round(Math.min(60, Math.max(0, Number(v) || 0)) * 2) / 2);
  broadcast({ type: 'gr', comp: qq(state.gr.comp), gate: qq(state.gr.gate) });
}, 100);

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`\nEl puerto ${PORT} ya está en uso: probablemente Medidores ya está abierto. Ciérralo o usa --port 3001.\n`);
  else console.error(e.message);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\nMedidores en marcha. No cierres esta ventana mientras lo uses.');
  console.log(`En este ordenador: http://localhost:${PORT}`);
  lanUrls().forEach((u) => console.log(`En el móvil (misma wifi): ${u}`));
  console.log('');
  startDriver(loadConfig());
  startShure();
  syncIemTx();
});

const quit = () => { server.close(); if (driver) driver.stop(); receivers.forEach((r) => r.stop()); iemTx.forEach((tx) => tx.stop()); setTimeout(() => process.exit(0), iemTx.size ? 300 : 0); }; // los emisores dejan la medición apagada
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
