'use strict';
/*
 * SW4-VEST · Smart Workwear 4.0 – Servidor local de demostración (Node.js 18+, sin dependencias)
 * Rutas de pantalla:  /sala (vista HSE) · /turno (check-in/out y mantenimiento) · /chaleco (emulador del chaleco)
 * Contrato de API (el mismo que podría usar el ESP32-S3 vía gateway Wi-Fi):
 *   POST /api/vest/heartbeat   POST /api/vest/event   POST /api/shift (shift_started / shift_ended)
 * Prototipo conceptual: no es EPP certificado ni dispositivo médico. Umbrales solo de demostración.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Servicio } = require('./lib/servicio');

const DIR = process.env.VERCEL ? process.cwd() : __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const PORT = Number(process.env.PORT || cfg.puerto || 3000);
const GKEY = (process.env.GOOGLE_WEATHER_KEY || '').trim();
const DATA = process.env.SW4_DATA || path.join(DIR, 'data');
const REG = path.join(DATA, 'registro.json');
const AUD = path.join(DATA, 'auditoria.csv');
const EN_VERCEL = !!process.env.VERCEL;
const auditoriaMemoria = [];
if (!EN_VERCEL) {
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);
  if (!fs.existsSync(AUD)) fs.writeFileSync(AUD, '\ufefffecha_hora;actor;detalle\n');
}

/* ---------- Persistencia ---------- */
let guardarPend = null;
const clientes = new Set();
let avisoPend = false;
const csv = s => `"${String(s).replace(/"/g, '""')}"`;
const svc = new Servicio(cfg, {
  datos: !EN_VERCEL && fs.existsSync(REG) ? JSON.parse(fs.readFileSync(REG, 'utf8')) : null,
  alGuardar: datos => {
    if (EN_VERCEL) return;
    clearTimeout(guardarPend);
    guardarPend = setTimeout(() => fs.writeFile(REG, JSON.stringify(datos), () => {}), 300);
    avisar();
  },
  alAuditar: r => {
    console.log(`[${new Date(r.ts).toLocaleTimeString('es-AR')}] (${r.actor}) ${r.texto}`);
    const linea = `${csv(new Date(r.ts).toLocaleString('es-AR'))};${csv(r.actor)};${csv(r.texto)}\n`;
    if (EN_VERCEL) auditoriaMemoria.push(linea);
    else fs.appendFile(AUD, linea, () => {});
  }
});

/* ---------- Clima (opcional: sustituto del SHT40 externo en la demo) ---------- */
let clima = { t: null, h: null, fuente: null, real: false, hora: null, error: 'sin consultar' };
async function actualizarClima() {
  const { lat, lon } = cfg.planta;
  try {
    let t, h, fuente;
    if (GKEY) {
      const r = await fetch(`https://weather.googleapis.com/v1/currentConditions:lookup?key=${encodeURIComponent(GKEY)}&location.latitude=${lat}&location.longitude=${lon}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json(); t = j.temperature.degrees; h = j.relativeHumidity; fuente = 'Google Weather API';
    } else {
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m&timezone=auto`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const c = (await r.json()).current; t = c.temperature_2m; h = c.relative_humidity_2m; fuente = 'Open-Meteo';
    }
    clima = { t, h, fuente, real: true, hora: Date.now(), error: null };
    console.log(`Clima exterior (${fuente}): ${t} °C, HR ${h} %`);
  } catch (e) {
    clima = { ...clima, error: e.message };
    console.log(`Clima no disponible (${e.message})`);
  }
}

/* ---------- Vista en vivo (Server-Sent Events) ---------- */
function avisar() {
  if (avisoPend) return;
  avisoPend = true;
  setImmediate(() => {
    avisoPend = false;
    if (!clientes.size) return;
    const data = `data: ${JSON.stringify(svc.snapshot())}\n\n`;
    for (const res of clientes) res.write(data);
  });
}
/* ---------- HTTP ---------- */
function leerJSON(req) {
  let cuerpo;
  try { cuerpo = req.body; }
  catch { return Promise.reject(Object.assign(new Error('JSON inválido'), { statusCode: 400 })); }
  if (cuerpo !== undefined) {
    if (typeof cuerpo === 'string') {
      try { return Promise.resolve(cuerpo ? JSON.parse(cuerpo) : {}); }
      catch { return Promise.reject(Object.assign(new Error('JSON inválido'), { statusCode: 400 })); }
    }
    if (cuerpo && typeof cuerpo === 'object') return Promise.resolve(cuerpo);
  }
  return new Promise((ok, mal) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { ok(s ? JSON.parse(s) : {}); }
      catch { mal(Object.assign(new Error('JSON inválido'), { statusCode: 400 })); }
    });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const resp = (res, r) => json(res, r.ok ? 200 : 400, r);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

function enviarCSV(res, nombre, filas) {
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${nombre}"` });
  res.end('\ufeff' + filas.map(f => f.map(csv).join(';')).join('\n'));
}

async function manejar(req, res) {
  if (EN_VERCEL) svc.tick();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/api/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`retry: 2000\ndata: ${JSON.stringify(svc.snapshot())}\n\n`);
        if (EN_VERCEL) return res.end();
        clientes.add(res);
        req.on('close', () => clientes.delete(res));
        return;
      }
      if (p === '/api/config') return json(res, 200, {
        edge: cfg.edge, servidor: cfg.servidor, roles: cfg.roles, turnos: cfg.turnos,
        chalecos: cfg.chalecos, empleados: cfg.empleados, tokenRequerido: !!cfg.apiToken,
        serverless: EN_VERCEL
      });
      if (p === '/api/health') return json(res, 200, {
        ok: true, mode: EN_VERCEL ? 'demo-temporal' : 'local', ahora: Date.now()
      });
      if (p === '/api/estado') return json(res, 200, svc.snapshot());
      if (p === '/api/clima') {
        if (EN_VERCEL) await actualizarClima();
        return json(res, 200, clima);
      }
      if (p === '/api/auditoria.csv') {
        if (EN_VERCEL) {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="sw4_auditoria.csv"' });
          return res.end('\ufefffecha_hora;actor;detalle\n' + auditoriaMemoria.join(''));
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="sw4_auditoria.csv"' });
        return fs.createReadStream(AUD).pipe(res);
      }
      if (p === '/api/eventos.csv') {
        const f = d => (d ? new Date(d).toLocaleString('es-AR') : '');
        return enviarCSV(res, 'sw4_eventos.csv', [
          ['event_id', 'vest_id', 'type', 'measured_value', 'sensor', 'timestamp', 'validity', 'firmware_version', 'origen', 'employee_id', 'trabajador', 'shift_id', 'sin_asignacion', 'recibido', 'demora_seg', 'estado_hse', 'nivel_escalamiento', 'reconocido_por', 'seg_reconocimiento', 'cerrado_por', 'cerrado', 'accion'],
          ...svc.eventos.map(e => [e.event_id, e.vest_id, e.type, e.measured_value ?? '', e.sensor ?? '', f(e.timestamp), e.validity, e.firmware_version ?? '', e.origen, e.employee_id ?? '', e.nombre ?? '', e.shift_id ?? '', e.sinAsignacion, f(e.recibido), e.demoraSeg, e.estadoHSE, e.nivel, e.reconocidoPor ?? '', e.segReconocimiento ?? '', e.cerradoPor ?? '', f(e.cerradoEn), e.accion ?? ''])
        ]);
      }
      // Archivos estáticos (public/ y la lógica compartida del chaleco)
      let archivo;
      if (p === '/lib/estado-chaleco.js' || p === '/api/lib/estado-chaleco.js') archivo = path.join(DIR, 'lib', 'estado-chaleco.js');
      else {
        let f = p === '/' ? '/index.html' : p;
        if (!path.extname(f)) f += '.html';
        archivo = path.normalize(path.join(DIR, 'public', f));
        if (!archivo.startsWith(path.join(DIR, 'public'))) { res.writeHead(403); return res.end(); }
      }
      return fs.readFile(archivo, (err, data) => {
        if (err) { res.writeHead(404); return res.end('No encontrado'); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(archivo)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
      });
    }

    if (req.method === 'POST') {
      const d = await leerJSON(req);
      // Rutas del chaleco: token opcional (autenticación real pendiente de diseño)
      if (p.startsWith('/api/vest/') && cfg.apiToken && req.headers['x-api-token'] !== cfg.apiToken)
        return json(res, 401, { ok: false, error: 'Token inválido' });
      switch (p) {
        case '/api/vest/heartbeat': return resp(res, svc.heartbeat(d));
        case '/api/vest/event': return resp(res, svc.evento(d));
        case '/api/shift':
          if (d.type === 'shift_started') return resp(res, svc.shiftStarted(d));
          if (d.type === 'shift_ended') return resp(res, svc.shiftEnded(d));
          return json(res, 400, { ok: false, error: 'type debe ser shift_started o shift_ended' });
        case '/api/inspeccion': return resp(res, svc.inspeccion(d));
        case '/api/hse/reconocer': return resp(res, svc.reconocer(d.event_id, d.actor));
        case '/api/hse/cerrar': return resp(res, svc.cerrar(d.event_id, d.actor, d.accion));
        case '/api/clima': await actualizarClima(); return json(res, 200, clima);
        case '/api/demo/reiniciar': svc.reiniciar(); return json(res, 200, { ok: true });
      }
      return json(res, 404, { ok: false, error: 'Ruta inexistente' });
    }
    res.writeHead(405); res.end();
  } catch (e) {
    json(res, e.statusCode || 500, { ok: false, error: e.message });
  }
}

if (require.main === module) {
  http.createServer(manejar).listen(PORT, () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
    console.log('\n=== SW4-VEST · Smart Workwear 4.0 · Servidor local de demostración ===');
    console.log('PROTOTIPO CONCEPTUAL · no es EPP certificado · no es dispositivo médico · umbrales solo de demostración\n');
    console.log(`Vista HSE:           http://localhost:${PORT}/sala`);
    console.log(`Turno / Mantenim.:   http://localhost:${PORT}/turno`);
    console.log(`Emulador de chaleco: http://localhost:${PORT}/chaleco`);
    ips.forEach(ip => console.log(`Desde otro equipo:   http://${ip}:${PORT}/`));
    console.log(`\nHeartbeat vencido: ${cfg.servidor.heartbeatVencidoSeg} s · Escalamiento sin reconocer: ${cfg.servidor.escalarSinReconocerSeg} s`);
    console.log(`Registro: data/registro.json · Auditoría: data/auditoria.csv\n`);
    actualizarClima();
    setInterval(actualizarClima, cfg.clima.intervaloMin * 60 * 1000);
    setInterval(() => { svc.tick(); avisar(); }, 1000);
  });
}

module.exports = { handler: manejar };
