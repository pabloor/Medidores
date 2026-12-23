// Emula una DiGiCo con el protocolo de iPad tal como lo ha descrito la comunidad.
// Uso: node tools/digico-falsa.js   y luego: node server.js --driver digico --ip 127.0.0.1
const dgram = require('dgram');
const osc = require('../drivers/osc');
const sock = dgram.createSocket('udp4');
const subs = new Set();
const paths = new Map(); // id -> ruta pedida (para dar señal a un lado concreto de una salida)
let lastReq = 0;
const initial = new Set(); // ids recién pedidos: se les manda su valor actual una vez, como hace la mesa
const ctl = new Map(); // valores de control (fader, mute, ganancia) que ha fijado la app
// Canal 7: tono que sube y baja despacio entre −40 y −10 dB, con el trim a TRIM7 dB (por defecto 1,5). Como la mesa real,
// post_meter y pre_meter llegan en escalones de 3 dB (redondeando hacia 0 dB) y post = pre + trim.
const TRIM7 = Number(process.env.TRIM7 || 1.5);
// OVER=1: el tono sube hasta pasar de 0 dB (de −6 a +2). Como la mesa real, el valor 0 (pico y nivel a 0 dB) solo se manda
// una vez al pedir el medidor; después ya no.
const level7 = process.env.OVER ? (t) => -2 + 4 * Math.sin(t / 3) : (t) => -25 + 15 * Math.sin(t / 3); // nivel real (dB) en post_meter
const steps3 = (db) => Math.min(126, Math.max(0, 3 * Math.floor(-db / 3)));
const HOST = process.env.HOST || '127.0.0.1'; // HOST=192.0.2.2 para probar con una IP de la red
const PORT = Number(process.env.PORT || 9000); // PORT=9100 (con --listen-port 9100) para probar sin que interfiera una mesa real en la red
const bundle = (msg) => { const h = Buffer.alloc(16); h.write('#bundle\0', 0, 'ascii'); h.writeUInt32BE(0, 8); h.writeUInt32BE(1, 12); const s = Buffer.alloc(4); s.writeUInt32BE(msg.length); return Buffer.concat([h, s, msg]); };
const reply = (a, args) => { const m = osc.encode(a, args); sock.send(process.env.BUNDLE ? bundle(m) : m, PORT, HOST); }; // BUNDLE=1: como con "Bundles" activado en la mesa
// ECHO=<ms>: devuelve cada cambio que recibe, con ese retraso, como hace una SD7 Quantum.
sock.on('message', (b) => {
  const m = osc.decode(b);
  if (process.env.ECHO && m.args.length && /\/(fader|mute|send_level|send_on|analog_gain|trim)$/.test(m.address)) setTimeout(() => reply(m.address, [osc.float(m.args[0])]), Number(process.env.ECHO));
  if (m.address === '/Console/Name/?') reply('/Console/Name', ['SD12 12345']);
  else if (m.address === '/Console/Input_Channels/?') reply('/Console/Input_Channels', [24]);
  else if (m.address === '/Console/Channels/?') { reply('/Console/Aux_Outputs', [6]); reply('/Console/Group_Outputs', [6]); reply('/Console/Matrix_Outputs', [8]); reply('/Console/Control_Groups', [12]); } // la Quantum real dice cuántas salidas tiene
  else if (process.env.METERQ && /meter.*\/\?$/.test(m.address)) {
    // METERQ=1: contesta a la consulta de medidor con un OSC "sin etiquetas" (dirección + float), como DiGiCo
    const addr = Buffer.from(m.address.slice(0, -2) + '\0'); const pad = (x) => Buffer.concat([x, Buffer.alloc((4 - (x.length % 4)) % 4)]);
    const f = Buffer.alloc(4); f.writeFloatBE(Math.round((0.5 + 0.5 * Math.sin(Date.now() / 700)) * 100) / 100); // valor que cambia con el tiempo
    sock.send(Buffer.concat([pad(addr), f]), PORT, HOST);
  }
  // Snapshots como en una SD7 Quantum: Current_Snapshot es la posición desde 0; los nombres llegan con /Snapshots/Names/?.
  // NOSNAP=1: sesión sin snapshots (se enseña el nombre de la sesión). Cambia de snapshot cada 30 s.
  else if (m.address === '/Snapshots/Current_Snapshot/?') { if (!process.env.NOSNAP) reply('/Snapshots/Current_Snapshot', [Math.floor(Date.now() / 30000) % 4]); }
  // Compresor activado (Dynamics/comp_in) en los canales 1-4, los que tienen reducción; la SD7 real manda la reducción
  // aunque esté apagado, así que el driver solo la enseña con comp_in = 1.
  else if (/^\/Input_Channels\/\d+\/Dynamics\/comp_in\/\?$/.test(m.address)) reply(m.address.slice(0, -2), [osc.float(Number(m.address.split('/')[2]) <= 4 ? 1 : 0)]);
  else if (m.address === '/Snapshots/Count/?') reply('/Snapshots/count', [process.env.NOSNAP ? 0 : 4]);
  else if (m.address === '/Snapshots/Names/?') { if (!process.env.NOSNAP) ['Intro', 'Verso', 'Estribillo', 'Puente'].forEach((n, k) => reply('/Snapshots/name', [k, (k + 1) * 100, 0, n])); }
  else if (m.address === '/Console/Session/Filename/?') reply('/Console/Session/Filename', ['bolo prueba.ses']);
  else if (/^\/Input_Channels\/\d+\/Aux_Send\/\d+\/(send_level|send_on)\/\?$/.test(m.address)) { // envíos a auxiliares (rutas supuestas, como en el driver)
    const a = m.address.slice(0, -2), ch = Number(a.split('/')[2]);
    reply(a, [osc.float(ctl.has(a) ? ctl.get(a) : /send_on$/.test(a) ? 1 : ch % 3 === 0 ? -150 : -10 + (ch % 7))]);
  }
  else if (/^\/Input_Channels\/\d+\/Aux_Send\/\d+\/(send_level|send_on)$/.test(m.address) && m.args.length) { ctl.set(m.address, m.args[0]); console.log(`[set] ${m.address} = ${m.args[0]}`); }
  else if (m.address === '/Input_Channels/7/Channel_Input/trim/?') reply('/Input_Channels/7/Channel_Input/trim', [osc.float(TRIM7)]);
  else if (/^\/(Input_Channels|Aux_Outputs|Group_Outputs|Matrix_Outputs|Control_Groups)\/\d+\/(fader|mute|Channel_Input\/(analog_gain|trim|phantom))\/\?$/.test(m.address)) {
    // consulta de un parámetro de control: responde con el valor guardado (o uno por defecto).
    // Las entradas 17–24 son «Dante» (sin previo: analog_gain 0, como en la mesa real) y se ajustan con el trim.
    const a = m.address.slice(0, -2), ch = Number(a.split('/')[2]), dante = /^\/Input_Channels\//.test(a) && ch > 16;
    const v = ctl.has(a) ? ctl.get(a) : /fader$/.test(a) ? 0 : /mute$/.test(a) ? 0 : /trim$/.test(a) ? (dante ? 3 : 0) : /phantom$/.test(a) ? 0 : dante ? 0 : 20;
    reply(a, [osc.float(v)]);
  }
  else if (/^\/(Input_Channels|Aux_Outputs|Group_Outputs|Matrix_Outputs|Control_Groups)\/\d+\/(fader|mute|Channel_Input\/(analog_gain|trim))$/.test(m.address) && m.args.length) {
    ctl.set(m.address, m.args[0]); console.log(`[set] ${m.address} = ${m.args[0]}`);
  }
  else if (m.address === '/Meters/clear') subs.clear();
  else if (/^\/Meters\/request\/\d+$/.test(m.address) && typeof m.args[0] === 'string') {
    // NOMETERS=1: no manda medidores. EXPIRE=<s>: la suscripción caduca a los <s> segundos de la última petición.
    if (!process.env.NOMETERS) { subs.add(Number(m.address.split('/').pop())); paths.set(Number(m.address.split('/').pop()), m.args[0]); lastReq = Date.now(); initial.add(Number(m.address.split('/').pop())); }
  }
  else if (/^\/(Aux_Outputs|Group_Outputs|Matrix_Outputs)\/\d+\/Buss_Trim\/name\/\?$/.test(m.address)) {
    const [, kind, n] = m.address.split('/'); reply(m.address.slice(0, -2), [`${kind === 'Aux_Outputs' ? 'Aux' : kind === 'Group_Outputs' ? 'Grp' : 'Mtx'} ${n}`]);
  }
  else if (/^\/Control_Groups\/\d+\/name\/\?$/.test(m.address)) reply(m.address.slice(0, -2), [`VCA ${m.address.split('/')[2]}`]);
  else if (m.address.endsWith('/name/?')) { const n = Number(m.address.split('/')[2]); reply(m.address.slice(0, -2), [n > 16 ? `4:Dante ${n - 16}` : `Canal ${n}`]); }
});
// Medidores como los envía la mesa real: /Meters/values con pares (id 0-based, entero con dos mitades de 16 bits:
// pico retenido arriba, nivel abajo, en −dB; 126 = silencio). Unas veces por lotes de 24 pares y otras de un solo canal.
setInterval(() => {
  if (process.env.EXPIRE && subs.size && Date.now() - lastReq > Number(process.env.EXPIRE) * 1000) subs.clear();
  if (!subs.size) return;
  // QUIET=1: solo se manda el valor inicial tras cada petición; si nadie cambia nada, la mesa no manda más
  const t = Date.now() / 1000, ids = process.env.QUIET ? [...initial].sort((a, b) => a - b) : [...subs].sort((a, b) => a - b);
  const sentInitial = [...initial];
  if (!ids.length) return;
  const packed = (id) => {
    const pm = /^\/Input_Channels\/7\/Channel_Input\/(post|pre)_meter\/left$/.exec(paths.get(id) || '');
    if (pm) { const v = steps3(level7(t) - (pm[1] === 'pre' ? TRIM7 : 0)); return (v << 16) | v; }
    if (id === 26) {
      // la tira 26 tiene una señal con dinámica: nivel (mitad baja) que sube y baja rápido; pico retenido (mitad alta) que cae despacio
      const lvl = Math.round(30 + 12 * Math.abs(Math.sin(t * 7)) * Math.abs(Math.sin(t * 1.3)));
      const hold = Math.max(18, Math.round(18 + ((t * 4) % 12)));
      return (hold << 16) | lvl;
    }
    // reducción del compresor (Dynamics/GR_meter_1) de los canales 1-4: sube y baja entre 0 y 12 dB
    const gm = /^\/Input_Channels\/(\d+)\/Dynamics\/GR_meter_1$/.exec(paths.get(id) || '');
    if (gm) { const n = Number(gm[1]); const g = n <= 4 ? Math.round(6 + 6 * Math.sin(t * 2 + n)) : 0; return (g << 16) | g; }
    // CRUCE=<s>: el grupo 2 calla hasta los <s> segundos y la auxiliar 3 empieza a sonar 6 s después (cruces del line check en buses)
    if (process.env.CRUCE) {
      const up = process.uptime() - Number(process.env.CRUCE);
      if (/^\/Group_Outputs\/2\//.test(paths.get(id) || '')) return up > 0 ? (20 << 16) | 20 : (126 << 16) | 126;
      if (/^\/Aux_Outputs\/3\//.test(paths.get(id) || '')) return up > 6 ? (20 << 16) | 20 : (126 << 16) | 126;
    }
    // el grupo 2 tiene señal solo por la derecha (-20 dB): Medidores debe mostrar el lado más alto
    if (/^\/Group_Outputs\/2\/.*\/right$/.test(paths.get(id) || '')) return (20 << 16) | 20;
    return (126 << 16) | 126;
  };
  for (let i = 0; i < ids.length; i += 24) {
    const args = [];
    for (const id of ids.slice(i, i + 24)) { const v = packed(id); if (v !== 0 || initial.has(id)) args.push(id, v); }
    if (!args.length) continue;
    sock.send(osc.encode('/Meters/values', args), PORT, HOST);
  }
  for (const id of sentInitial) initial.delete(id);
  if (!process.env.QUIET && subs.has(6) && packed(6) !== 0) sock.send(osc.encode('/Meters/values', [6, packed(6)]), PORT, HOST);
}, 50);

// Cada 2 s "alguien" toca la mesa: fader, mute y ganancia (trim) de algunos canales, como llegan de una mesa real.
let k = 0;
setInterval(() => {
  k++;
  sock.send(osc.encode('/Input_Channels/3/fader', [osc.float(k % 2 ? -10 : 0)]), PORT, HOST);
  sock.send(osc.encode('/Input_Channels/5/mute', [k % 2]), PORT, HOST);
  sock.send(osc.encode('/Input_Channels/2/Channel_Input/trim', [osc.float(0.6315789222717285)]), PORT, HOST);
}, 2000);

sock.bind(8000, () => console.log(`DiGiCo falsa escuchando en UDP 8000 (responde a ${PORT})`));
