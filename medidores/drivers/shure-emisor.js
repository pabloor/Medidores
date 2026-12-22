// Emisores de IEM Shure en red: nivel de audio que reciben (para el line check) y búsqueda de equipos Shure.
//
// PSM 1000 (P10T), verificado con uno real el 22-12-2026 (tools/shure-pruebas):
//   TCP 2202, mensajes "< GET 1 CLAVE >\r\n" · contesta "< REPORT 1 CLAVE valor >" (no "REP").
//   No contesta a GET MODEL ni a GET DEVICE_ID: el modelo se sabe por su anuncio en la red (ver discover) o por iem.json.
//   < SET x METER_RATE 200 >      -> manda "< REPORT x AUDIO_IN_LVL_L valor >" y "_R" ~5 veces por segundo (x = canal)
//   AUDIO_IN_LVL_L/R              lineal en amplitud, 24 bits: dB = 20·log10(valor / 16777216). En reposo 200–800 (≈ −90 dB);
//                                 con tono a −38 / −28 dB → 187044 / 615130. Por encima de ≈ −23 dB lo comprime su limitador.
//   < GET x CHAN_NAME >           -> "< REPORT x CHAN_NAME Sax >"
//   < GET x AUDIO_TX_MODE >       -> 3 = Stereo (verificado). 1 y 2 (Mono / MixMode) SIN VERIFICAR.
// Axient Digital PSM (ADTD/ADTQ): Shure no publica sus comandos; se intenta lo mismo. SIN VERIFICAR.
//
// Al conectar se activa la medición (METER_RATE) en cada canal y al parar se deja en 0, el valor de fábrica.
// No se toca nada más del emisor (ni frecuencias, ni niveles, ni RF).
//
// Búsqueda: los equipos Shure se anuncian cada ~4 s por multicast 239.255.254.253:8427 (un paquete SLP con
// "(acn-fctn=PSM1000_TX),(acn-uacn=P10T G10E),(csl-esta.dmp=esta.sdt/169.254.170.144:…)"). Verificado con un P10T,
// un AD4D y un ULXD4D.
const net = require('net');
const os = require('os');
const dgram = require('dgram');
const EventEmitter = require('events');

const PORT = 2202;
const FULL_SCALE = 16777216; // 2^24
const RATE_MS = 200;
const FRESH_MS = 1500;       // un nivel más viejo que esto ya no vale (el emisor ha dejado de mandar)
const MODE = { 1: 'mono', 2: 'stereo', 3: 'stereo' }; // AUDIO_TX_MODE (3 verificado; MixMode usa las dos entradas)

const toDb = (v) => (v > 0 ? Math.max(-90, Math.round(20 * Math.log10(v / FULL_SCALE) * 10) / 10) : -90);

// Adaptador del ordenador por el que se llega a una IP: el que tiene esa IP en su red (el de máscara más estrecha).
// Hace falta con varias redes 169.254 a la vez (Dante, mesa, Shure): sin indicarlo, macOS manda esas IPs por la wifi.
function localFor(ip) {
  const toN = (s) => s.split('.').reduce((n, o) => n * 256 + Number(o), 0) >>> 0;
  const n = toN(ip);
  let best = null;
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
    if (!(a.family === 'IPv4' || a.family === 4) || a.internal) continue;
    const mask = toN(a.netmask || '255.255.255.0');
    if (((toN(a.address) & mask) >>> 0) === ((n & mask) >>> 0) && (!best || mask > best.mask)) best = { address: a.address, mask };
  }
  return best ? best.address : undefined;
}

class ShureTransmitter extends EventEmitter {
  // channels: número de canales del modelo (P10T: 2, ADTD: 2, ADTQ: 4)
  constructor(ip, model = 'P10T', channels = 2) {
    super();
    this.ip = ip; this.model = model; this.channels = channels;
    this.online = false; this.stopped = false;
    this.lvl = {};    // canal -> { L: { db, t }, R: { db, t } }
    this.info = {};   // canal -> { name, mode }
    this.buf = '';
  }

  start() { this.stopped = false; this.connect(); return this; }

  connect() {
    clearTimeout(this.retry);
    const localAddress = localFor(this.ip);
    const sock = (this.sock = net.connect({ host: this.ip, port: PORT, ...(localAddress ? { localAddress } : {}) }));
    sock.setNoDelay(true);
    sock.on('connect', () => {
      this.lastRx = Date.now();
      for (let c = 1; c <= this.channels; c++) { this.send(`GET ${c} CHAN_NAME`); this.send(`GET ${c} AUDIO_TX_MODE`); this.send(`SET ${c} METER_RATE ${RATE_MS}`); }
      // Vigilancia: si deja de mandar niveles, se vuelve a conectar; cada 30 s se renueva la medición y se releen nombres
      this.watch = setInterval(() => {
        if (Date.now() - this.lastRx > 5000) return sock.destroy();
        for (let c = 1; c <= this.channels; c++) this.send(`GET ${c} CHAN_NAME`);
      }, 30000);
      this.check = setInterval(() => { if (Date.now() - this.lastRx > 5000) sock.destroy(); }, 2000);
    });
    sock.on('data', (d) => {
      this.buf += d.toString('latin1');
      let k;
      while ((k = this.buf.indexOf('>')) >= 0) { const msg = this.buf.slice(0, k); this.buf = this.buf.slice(k + 1); const j = msg.indexOf('<'); if (j >= 0) this.onMessage(msg.slice(j + 1).trim()); }
      if (this.buf.length > 4096) this.buf = '';
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      clearInterval(this.watch); clearInterval(this.check);
      this.setOnline(false);
      if (!this.stopped) this.retry = setTimeout(() => this.connect(), 3000);
    });
    sock.setTimeout(4000, () => { if (!this.online) sock.destroy(); });
  }

  send(cmd) { if (this.sock && !this.sock.destroyed) this.sock.write(`< ${cmd} >\r\n`); }

  setOnline(v) { if (this.online !== v) { this.online = v; this.emit('status', v); } }

  onMessage(msg) {
    const m = /^(?:REP|REPORT)\s+(\d)\s+([A-Z_]+)\s*(.*)$/.exec(msg);
    if (!m) return;
    this.lastRx = Date.now();
    this.setOnline(true);
    const ch = Number(m[1]), key = m[2], rest = m[3].trim();
    if (key === 'AUDIO_IN_LVL_L' || key === 'AUDIO_IN_LVL_R') {
      const v = parseInt(rest, 10);
      if (!Number.isFinite(v)) return;
      (this.lvl[ch] = this.lvl[ch] || {})[key.slice(-1)] = { db: toDb(v), t: Date.now() };
    } else if (key === 'CHAN_NAME') this.setInfo(ch, 'name', rest.replace(/^\{|\}$/g, '').trim());
    else if (key === 'AUDIO_TX_MODE') { const n = parseInt(rest, 10); if (MODE[n]) this.setInfo(ch, 'mode', MODE[n]); }
  }

  setInfo(ch, k, v) {
    const i = (this.info[ch] = this.info[ch] || {});
    if (i[k] !== v) { i[k] = v; this.emit('info', this.detected()); }
  }

  // Nivel (dB) que recibe el canal ch por su entrada 'L', 'R' o, con side null (mezcla mono), la más alta de las dos.
  // null si no hay datos recientes.
  level(ch, side) {
    const l = this.lvl[ch];
    if (!l || !this.online) return null;
    const get = (s) => (l[s] && Date.now() - l[s].t < FRESH_MS ? l[s].db : null);
    if (side === 'L' || side === 'R') return get(side);
    const a = get('L'), b = get('R');
    return a == null && b == null ? null : Math.max(a ?? -90, b ?? -90);
  }

  // Lo que dice el emisor de sí mismo, como lo usa la ficha de emisores: { model, channels: [{ ch, mode, name }] }
  detected() {
    const channels = [];
    for (let c = 1; c <= this.channels; c++) {
      const i = this.info[c] || {};
      channels.push({ ch: c, mode: i.mode || 'mono', name: i.name || '' });
    }
    return { model: this.model, channels };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry); clearInterval(this.watch); clearInterval(this.check);
    const sock = this.sock;
    if (!sock || sock.destroyed) return;
    for (let c = 1; c <= this.channels; c++) this.send(`SET ${c} METER_RATE 0`); // como venía de fábrica
    setTimeout(() => sock.destroy(), 200);
  }
}

// Lee la configuración de un emisor (nombres y modo de cada canal) con una conexión breve. Devuelve detected() o null.
function readTransmitter(ip, model, channels, ms = 1500) {
  return new Promise((resolve) => {
    const tx = new ShureTransmitter(ip, model, channels);
    let done = false;
    const end = () => { if (done) return; done = true; const ok = tx.online; const d = tx.detected(); tx.stop(); resolve(ok ? d : null); };
    tx.on('info', (d) => { if (d.channels.every((c) => c.name && (tx.info[c.ch] || {}).mode)) end(); });
    tx.start();
    setTimeout(end, ms);
  });
}

// Modelo a partir del anuncio: acn-fctn (función) y acn-uacn (nombre, que empieza por el modelo)
const FCTN = { PSM1000_TX: 'P10T', AD4D_RX: 'AD4D', AD4Q_RX: 'AD4Q', ULXD2_RX: 'ULXD4', ULXD4D_RX: 'ULXD4D', ULXD4Q_RX: 'ULXD4Q', QLXD4_RX: 'QLXD4' };
function parseAnnounce(buf) {
  const s = buf.toString('latin1');
  const get = (k) => { const m = new RegExp(`\\(${k}=([^)]*)\\)`).exec(s); return m ? m[1].trim() : ''; };
  const fctn = get('acn-fctn'), uacn = get('acn-uacn');
  const ipm = /esta\.sdt\/(\d{1,3}(?:\.\d{1,3}){3}):/.exec(s);
  if (!fctn || !ipm) return null;
  const first = uacn.split(/\s+/)[0] || '';
  let model = /^(P10T|ADTD|ADTQ|AD4D|AD4Q|ULXD4[DQ]?|QLXD4|SLXD4[DQ]?)$/.test(first) ? first : FCTN[fctn] || fctn.replace(/_(TX|RX)$/, '');
  if (/^(ADTD|ADTQ)/.test(fctn)) model = fctn.slice(0, 4);
  return { ip: ipm[1], model, name: uacn, fctn };
}

// Escucha los anuncios de los equipos Shure por el adaptador de esa dirección durante ms. [{ ip, model, name }]
function discover(address, ms = 4500) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); // Wireless Workbench escucha en el mismo puerto
    const end = () => { try { sock.close(); } catch {} resolve([...found.values()]); };
    sock.on('error', end);
    sock.on('message', (msg) => { const d = parseAnnounce(msg); if (d && d.ip !== address) found.set(d.ip, { ip: d.ip, model: d.model, name: d.name }); });
    sock.bind(8427, () => {
      try { sock.addMembership('239.255.254.253', address); } catch { return end(); }
      setTimeout(end, ms);
    });
  });
}

module.exports = { ShureTransmitter, readTransmitter, discover, parseAnnounce, localFor, toDb };
