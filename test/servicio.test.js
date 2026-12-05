'use strict';
// Pruebas del servidor local: asignación, eventos, heartbeat, HSE e indicadores. Ejecutar: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { Servicio } = require('../lib/servicio');
const cfg = require('../config.json');

function nuevo() {
  let t = 1_000_000;
  const reloj = { avanzar: s => { t += s * 1000; } };
  const svc = new Servicio(cfg, { ahora: () => t });
  return { svc, reloj, ahora: () => t };
}
const hb = (svc, vest, extra = {}) => svc.heartbeat({ vest_id: vest, boot_id: 'b1', estado: 'NORMAL', bateria: 90, firmware_version: 'test', muestras: 10, invalidas: 0, autotest: { ok: true, fallas: [] }, ...extra });
const checkin = (svc, emp = 'E-1001', vest = 'SW4-001') => svc.shiftStarted({ employee_id: emp, vest_id: vest, shift_id: 'S1' });

test('Check-in rechazado si el chaleco no reporta ni tiene autotest', () => {
  const { svc } = nuevo();
  const r = checkin(svc);
  assert.equal(r.ok, false);
  assert.match(r.error, /no está reportando/);
});

test('Check-in correcto vincula empleado, chaleco y turno', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001');
  const r = checkin(svc);
  assert.equal(r.ok, true);
  assert.equal(svc.chalecos.get('SW4-001').registro, 'asignado');
  assert.equal(r.asignacion.shift_id, 'S1');
});

test('Rechaza asignaciones duplicadas (empleado y chaleco)', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001'); hb(svc, 'SW4-002');
  checkin(svc, 'E-1001', 'SW4-001');
  assert.equal(checkin(svc, 'E-1001', 'SW4-002').ok, false);
  assert.equal(checkin(svc, 'E-1002', 'SW4-001').ok, false);
  const k = svc.indicadores();
  assert.equal(k.duplicadosRechazados, 2);
  assert.equal(k.asignacionesDuplicadasActivas, 0);
});

test('Rechaza inicio con batería por debajo del mínimo', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001', { bateria: 30 });
  assert.equal(checkin(svc).ok, false);
  assert.equal(svc.indicadores().iniciosBajaCarga, 1);
});

test('Autotest fallido → cuarentena y evento SELF_TEST_FAIL; no se puede entregar', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001', { autotest: { ok: false, fallas: ['Pantalla OLED'] } });
  assert.equal(svc.chalecos.get('SW4-001').registro, 'cuarentena');
  assert.equal(svc.eventos[0].type, 'SELF_TEST_FAIL');
  assert.equal(checkin(svc).ok, false);
});

test('Check-out pasa a inspección; inspección fallida → cuarentena; liberar exige documentación', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.shiftEnded({ employee_id: 'E-1001' });
  assert.equal(svc.chalecos.get('SW4-001').registro, 'inspeccion');
  svc.inspeccion({ vest_id: 'SW4-001', ok: false, observacion: 'cable dañado' });
  assert.equal(svc.chalecos.get('SW4-001').registro, 'cuarentena');
  assert.equal(svc.inspeccion({ vest_id: 'SW4-001', ok: true }).ok, false);
  assert.equal(svc.inspeccion({ vest_id: 'SW4-001', ok: true, observacion: 'arnés reemplazado y probado' }).ok, true);
  assert.equal(svc.chalecos.get('SW4-001').registro, 'disponible');
});

test('Evento atribuido al trabajador asignado en ese momento', () => {
  const { svc, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.evento({ vest_id: 'SW4-001', event_id: 'e1', type: 'WARNING', measured_value: 36, sensor: 'externo', timestamp: ahora() });
  assert.equal(svc.eventos[0].employee_id, 'E-1001');
  assert.equal(svc.eventos[0].estadoHSE, 'pendiente');
});

test('Evento de chaleco sin asignación queda marcado (no se infiere por presencia)', () => {
  const { svc, ahora } = nuevo();
  hb(svc, 'SW4-002');
  svc.evento({ vest_id: 'SW4-002', event_id: 'e2', type: 'WARNING', timestamp: ahora() });
  assert.equal(svc.eventos[0].sinAsignacion, true);
  assert.equal(svc.eventos[0].employee_id, null);
});

test('Eventos idempotentes por event_id', () => {
  const { svc, ahora } = nuevo();
  hb(svc, 'SW4-001');
  const ev = { vest_id: 'SW4-001', event_id: 'dup', type: 'CRITICAL', timestamp: ahora() };
  svc.evento(ev);
  const r = svc.evento(ev);
  assert.equal(r.duplicado, true);
  assert.equal(svc.eventos.length, 1);
});

test('Evento del buffer recibido con demora se marca como reconciliado', () => {
  const { svc, reloj, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  const ts = ahora();
  reloj.avanzar(90);
  svc.evento({ vest_id: 'SW4-001', event_id: 'tarde', type: 'CRITICAL', timestamp: ts });
  assert.equal(svc.eventos[0].demorado, true);
  assert.equal(svc.eventos[0].employee_id, 'E-1001');
});

test('Heartbeat vencido > 60 s en chaleco asignado → LINK_LOST; al volver → LINK_RESTORED', () => {
  const { svc, reloj } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  reloj.avanzar(59); svc.tick();
  assert.equal(svc.chalecos.get('SW4-001').enlace, 'online');
  reloj.avanzar(2); svc.tick();
  assert.equal(svc.chalecos.get('SW4-001').enlace, 'offline');
  assert.equal(svc.eventos[0].type, 'LINK_LOST');
  hb(svc, 'SW4-001');
  assert.equal(svc.eventos[0].type, 'LINK_RESTORED');
  assert.ok(svc.indicadores().tiempoCaidaSeg >= 61);
});

test('HSE: reconocer y luego cerrar con acción documentada', () => {
  const { svc, reloj, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.evento({ vest_id: 'SW4-001', event_id: 'c1', type: 'CRITICAL', timestamp: ahora() });
  assert.equal(svc.cerrar('c1', 'HSE', 'x').ok, false); // sin reconocer
  reloj.avanzar(12);
  assert.equal(svc.reconocer('c1', 'Supervisor HSE de turno').ok, true);
  assert.equal(svc.cerrar('c1', 'HSE', '').ok, false);  // sin acción
  assert.equal(svc.cerrar('c1', 'HSE', 'Trabajador retirado a zona fresca, hidratación').ok, true);
  assert.equal(svc.indicadores().reconocimientoPromSeg, 12);
});

test('Escalamiento de evento crítico sin reconocer', () => {
  const { svc, reloj, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.evento({ vest_id: 'SW4-001', event_id: 'c2', type: 'CRITICAL', timestamp: ahora() });
  reloj.avanzar(cfg.servidor.escalarSinReconocerSeg + 1); hb(svc, 'SW4-001'); svc.tick();
  assert.equal(svc.idx.get('c2').nivel, 2);
  reloj.avanzar(cfg.servidor.escalarSinReconocerSeg + 1); hb(svc, 'SW4-001'); svc.tick();
  assert.equal(svc.idx.get('c2').nivel, 3);
});

test('WARNING no escala automáticamente', () => {
  const { svc, reloj, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.evento({ vest_id: 'SW4-001', event_id: 'w1', type: 'WARNING', timestamp: ahora() });
  reloj.avanzar(cfg.servidor.escalarSinReconocerSeg + 1); hb(svc, 'SW4-001'); svc.tick();
  assert.equal(svc.idx.get('w1').nivel, 1);
});

test('KRI de lecturas inválidas > 1 %', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001', { muestras: 100, invalidas: 2 });
  const k = svc.indicadores();
  assert.equal(k.invalidasPct, 2);
  assert.equal(k.kriInvalidas, true);
});

test('Persistencia: serializar y cargar conserva registro y eventos', () => {
  const { svc, ahora } = nuevo();
  hb(svc, 'SW4-001'); checkin(svc);
  svc.evento({ vest_id: 'SW4-001', event_id: 'p1', type: 'WARNING', timestamp: ahora() });
  const otro = new Servicio(cfg, { datos: JSON.parse(JSON.stringify(svc.serializar())) });
  assert.equal(otro.chalecos.get('SW4-001').registro, 'asignado');
  assert.ok(otro.idx.has('p1'));
});

test('Chalecos listos al inicio no cuenta rechazos por duplicado', () => {
  const { svc } = nuevo();
  hb(svc, 'SW4-001'); hb(svc, 'SW4-002', { bateria: 10 });
  checkin(svc, 'E-1001', 'SW4-001');          // aceptado
  checkin(svc, 'E-1002', 'SW4-001');          // duplicado: no cuenta
  checkin(svc, 'E-1002', 'SW4-002');          // baja carga: cuenta como no listo
  assert.equal(svc.indicadores().chalecosListosPct, 50);
});
