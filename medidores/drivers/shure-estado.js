// Estado de los receptores Shure para el panel de inalámbricos: batería, nivel de RF y nombre de cada canal.
// Amplía ShureReceiver (shure.js, que no se toca) con más consultas en la misma conexión TCP 2202. Comandos del protocolo
// publicado por Shure para Axient Digital, ULX-D y QLX-D:
//   < GET 1 BATT_BARS >      -> < REP 1 BATT_BARS 004 >        0-5 rayas; 255 = desconocido (sin petaca)
//   < GET 1 BATT_RUN_TIME >  -> < REP 1 BATT_RUN_TIME 00185 >  minutos que le quedan; 65535/65534 = desconocido o calculando
//                                                              (con pilas alcalinas, BATT_TYPE ALKA, siempre 65535: solo rayas)
//   < GET 1 CHAN_NAME >      -> < REP 1 CHAN_NAME {Voz      } >
//   < GET 1 RX_RF_LVL >      -> < REP 1 RX_RF_LVL 080 >        ULX-D/QLX-D: dBm = valor − 144 (calibrado con un ULXD4D y petacas ULXD1
//                                                                 contra Wireless Workbench 6.15, 22-12-2026: 74 → −70 y 54 → −90 dBm en el
//                                                                 mismo canal; Workbench no enseña más de −70. Sin petaca da 020–024.)
//   < GET 1 RSSI 1 >         -> < REP 1 RSSI 1 080 >           Axient Digital, por antena: dBm = valor − 124 (calibrado con un AD4D y petacas
//                                                              ADX1 contra Wireless Workbench 6.15, 22-12-2026: con −120 la app marcaba 4 dB
//                                                              más que Workbench en los dos canales, con −81 y −76 dBm)
//   Axient Digital no entiende BATT_BARS, BATT_RUN_TIME ni RX_RF_LVL (verificado con un AD4D): la batería es
//   < GET 1 TX_BATT_BARS >   -> < REP 1 TX_BATT_BARS 255 >     y   < GET 1 TX_BATT_MINS > -> < REP 1 TX_BATT_MINS 65535 >  (mismas escalas)
// Un modelo que no conozca un comando contesta con un error que se ignora.
const { ShureReceiver } = require('./shure');

const UNKNOWN_BARS = 255;

class ShureStatusReceiver extends ShureReceiver {
  constructor(ip, map, nic) {
    super(ip, map, nic);
    this.stat = {}; // canal del receptor -> { name, bars, mins, rf }
    this.lastRx = 0;
  }

  // Con el cable de red quitado, la conexión TCP no se corta sola en minutos (se sigue escribiendo cada 10 s y el
  // sistema lo guarda para reenviar): el receptor parecía conectado y con los últimos valores. Si en 25 s (dos
  // consultas) no contesta nada, se corta la conexión: se da por desconectado (aviso) y se vuelve a intentar.
  // Comprobado con un ULXD4D quitando el cable (22-12-2026).
  start() {
    super.start();
    this.dog = setInterval(() => {
      if (this.online && this.sock && Date.now() - this.lastRx > 25000) this.sock.destroy();
    }, 5000);
  }

  stop() { clearInterval(this.dog); super.stop(); }

  setOnline(v) { if (v) this.lastRx = Date.now(); super.setOnline(v); }

  ask() {
    super.ask();
    for (const ch of Object.keys(this.map)) {
      // ULX-D/QLX-D: BATT_BARS, BATT_RUN_TIME, RX_RF_LVL · Axient Digital: TX_BATT_BARS, TX_BATT_MINS, RSSI (lo que no entiende cada uno da error)
      for (const key of ['BATT_BARS', 'BATT_RUN_TIME', 'TX_BATT_BARS', 'TX_BATT_MINS', 'CHAN_NAME', 'RX_RF_LVL']) this.send(`GET ${ch} ${key}`);
      this.send(`GET ${ch} RSSI 1`); this.send(`GET ${ch} RSSI 2`);
    }
  }

  onMessage(msg) {
    this.lastRx = Date.now();
    super.onMessage(msg);
    const m = /^(?:REP|REPORT)\s+(\d)\s+([A-Z_]+)\s+(.*)$/.exec(msg.trim());
    if (!m || !(m[1] in this.map)) return;
    const [, ch, key, rest] = m;
    const s = (this.stat[ch] = this.stat[ch] || { name: '', bars: null, mins: null, rf: null, rssi: {} });
    const num = parseInt(rest, 10);
    let changed = false;
    const put = (k, v) => { if (s[k] !== v) { s[k] = v; changed = true; } };
    if ((key === 'BATT_BARS' || key === 'TX_BATT_BARS') && Number.isFinite(num)) put('bars', num === UNKNOWN_BARS || num > 5 ? null : num);
    else if ((key === 'BATT_RUN_TIME' || key === 'TX_BATT_MINS') && Number.isFinite(num)) put('mins', num >= 65534 ? null : num);
    else if (key === 'CHAN_NAME') put('name', rest.replace(/^\{|\}$/g, '').trim());
    else if (key === 'RX_RF_LVL' && Number.isFinite(num)) put('rf', num - 144);
    else if (key === 'RSSI') { // "1 080": antena y valor; se muestra la mejor antena
      const [ant, val] = rest.split(/\s+/).map((x) => parseInt(x, 10));
      if (Number.isFinite(ant) && Number.isFinite(val)) { s.rssi[ant] = val - 124; put('rf', Math.max(...Object.values(s.rssi))); }
    }
    if (changed) this.emit('wstat', { ch, ...s });
  }
}

module.exports = { ShureStatusReceiver };
