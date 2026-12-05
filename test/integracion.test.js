'use strict';
// Prueba de punta a punta por HTTP: chaleco → gateway → API → vista HSE. Ejecutar: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
const get = p => fetch(BASE + p).then(r => r.json());

test('Flujo completo: autotest → check-in → evento crítico → HSE reconoce y cierra → check-out', async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sw4-'));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, SW4_DATA: data }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(data, { recursive: true, force: true }); });
  for (let i = 0; i < 50; i++) { try { await get('/api/config'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }

  assert.equal((await post('/api/vest/heartbeat', { vest_id: 'SW4-001', boot_id: 'x', estado: 'NORMAL', bateria: 90, muestras: 5, invalidas: 0, autotest: { ok: true, fallas: [] } })).ok, true);
  const ci = await post('/api/shift', { type: 'shift_started', employee_id: 'E-1001', vest_id: 'SW4-001', shift_id: '2026-12-05-T1' });
  assert.equal(ci.ok, true);
  assert.equal((await post('/api/shift', { type: 'shift_started', employee_id: 'E-1002', vest_id: 'SW4-001', shift_id: '2026-12-05-T1' })).ok, false);
  assert.equal((await post('/api/vest/event', { vest_id: 'SW4-001', event_id: 'i1', type: 'CRITICAL', measured_value: 41, sensor: 'externo', timestamp: Date.now(), validity: true, firmware_version: 't' })).ok, true);
  assert.equal((await post('/api/vest/event', { vest_id: 'SW4-999', event_id: 'i2', type: 'CRITICAL', timestamp: Date.now() })).ok, false);
  let s = await get('/api/estado');
  assert.equal(s.eventos[0].employee_id, 'E-1001');
  assert.equal((await post('/api/hse/reconocer', { event_id: 'i1', actor: 'Supervisor HSE de turno' })).ok, true);
  assert.equal((await post('/api/hse/cerrar', { event_id: 'i1', actor: 'Supervisor HSE de turno', accion: 'Retiro a zona fresca' })).ok, true);
  assert.equal((await post('/api/shift', { type: 'shift_ended', employee_id: 'E-1001' })).ok, true);
  s = await get('/api/estado');
  assert.equal(s.chalecos.find(v => v.vest_id === 'SW4-001').registro, 'inspeccion');
  const csv = await fetch(BASE + '/api/eventos.csv').then(r => r.text());
  assert.match(csv, /i1/);
  const logic = await fetch(BASE + '/lib/estado-chaleco.js');
  assert.equal(logic.status, 200);
  assert.match(await logic.text(), /EstadoChaleco/);
});
