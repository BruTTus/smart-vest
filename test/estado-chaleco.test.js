'use strict';
// Pruebas de la máquina de estados del chaleco (lógica V1 en PC). Ejecutar: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const EC = require('../lib/estado-chaleco');

const L = (te, ti, extra = {}) => ({ externo: { t: te, h: 50 }, interno: { t: ti, h: 60 }, bateria: 90, ...extra });
const correr = (m, lista) => lista.map((l, i) => m.paso(l, i * 1000));

test('Arranca en NORMAL con lecturas normales', () => {
  const m = EC.crear();
  correr(m, [L(25, 30), L(25, 30), L(25, 30)]);
  assert.equal(m.estado(), 'NORMAL');
});

test('WARNING solo después de 3 lecturas consecutivas sobre el umbral', () => {
  const m = EC.crear();
  const r = correr(m, [L(36, 30), L(36, 30)]);
  assert.equal(m.estado(), 'NORMAL');
  assert.equal(r.flatMap(x => x.eventos).length, 0);
  const r3 = m.paso(L(36, 30), 2000);
  assert.equal(m.estado(), 'WARNING');
  assert.equal(r3.eventos[0].type, 'WARNING');
  assert.equal(r3.eventos[0].sensor, 'externo');
  assert.equal(r3.eventos[0].latencia_local_ms, 2000);
});

test('Una lectura normal en medio reinicia la confirmación', () => {
  const m = EC.crear();
  correr(m, [L(36, 30), L(36, 30), L(30, 30), L(36, 30), L(36, 30)]);
  assert.equal(m.estado(), 'NORMAL');
});

test('CRITICAL confirmado por el sensor interno', () => {
  const m = EC.crear();
  correr(m, [L(25, 38), L(25, 38), L(25, 38)]);
  assert.equal(m.estado(), 'CRITICAL');
});

test('Escala al menor nivel confirmado en la ventana (36, 41, 41 → WARNING)', () => {
  const m = EC.crear();
  correr(m, [L(36, 30), L(41, 30), L(41, 30)]);
  assert.equal(m.estado(), 'WARNING');
});

test('Histéresis de 1 °C al desescalar', () => {
  const m = EC.crear();
  correr(m, [L(36, 30), L(36, 30), L(36, 30)]);
  m.paso(L(34.5, 30));               // por debajo de 35 pero dentro de la histéresis
  assert.equal(m.estado(), 'WARNING');
  const r = m.paso(L(33.9, 30));     // por debajo de 34 → NORMAL
  assert.equal(m.estado(), 'NORMAL');
  assert.equal(r.eventos[0].type, 'NORMAL');
});

test('De CRITICAL baja a WARNING con histéresis', () => {
  const m = EC.crear();
  correr(m, [L(41, 30), L(41, 30), L(41, 30)]);
  assert.equal(m.estado(), 'CRITICAL');
  m.paso(L(39.5, 30));
  assert.equal(m.estado(), 'CRITICAL');
  m.paso(L(38.9, 30));
  assert.equal(m.estado(), 'WARNING');
});

test('Lectura inválida → SENSOR_FAULT inmediato, nunca NORMAL', () => {
  const m = EC.crear();
  const r = m.paso({ externo: { error: 'I2C' }, interno: { t: 30, h: 60 }, bateria: 90 });
  assert.equal(m.estado(), 'SENSOR_FAULT');
  assert.equal(r.eventos[0].type, 'SENSOR_FAULT');
  assert.equal(r.eventos[0].sensor, 'externo');
  assert.equal(r.eventos[0].validity, false);
});

test('Valores fuera de rango o no numéricos son inválidos', () => {
  for (const ext of [{ t: NaN, h: 50 }, { t: 200, h: 50 }, { t: 25, h: 120 }, null]) {
    const m = EC.crear();
    m.paso({ externo: ext, interno: { t: 30, h: 60 }, bateria: 90 });
    assert.equal(m.estado(), 'SENSOR_FAULT');
  }
});

test('Recuperación de falla exige 3 muestras válidas consecutivas', () => {
  const m = EC.crear();
  m.paso({ externo: { error: 'I2C' }, interno: { t: 30, h: 60 }, bateria: 90 });
  m.paso(L(25, 30)); m.paso(L(25, 30));
  assert.equal(m.estado(), 'SENSOR_FAULT');
  m.paso({ externo: { error: 'I2C' }, interno: { t: 30, h: 60 }, bateria: 90 }); // vuelve a fallar: reinicia
  m.paso(L(25, 30)); m.paso(L(25, 30));
  assert.equal(m.estado(), 'SENSOR_FAULT');
  const r = m.paso(L(25, 30));
  assert.equal(m.estado(), 'NORMAL');
  assert.equal(r.eventos[0].recuperacion, true);
});

test('Al recuperarse con temperatura alta no muestra NORMAL transitorio', () => {
  const m = EC.crear();
  m.paso({ externo: { error: 'I2C' }, interno: { t: 30, h: 60 }, bateria: 90 });
  const estados = [];
  for (let i = 0; i < 3; i++) { m.paso(L(41, 30)); estados.push(m.estado()); }
  assert.deepEqual(estados, ['SENSOR_FAULT', 'SENSOR_FAULT', 'CRITICAL']);
  assert.ok(!estados.includes('NORMAL'));
});

test('Batería baja: un solo aviso hasta recargar', () => {
  const m = EC.crear();
  const r1 = m.paso(L(25, 30, { bateria: 19 }));
  const r2 = m.paso(L(25, 30, { bateria: 18 }));
  assert.equal(r1.eventos.filter(e => e.type === 'BATTERY_LOW').length, 1);
  assert.equal(r2.eventos.length, 0);
  m.paso(L(25, 30, { bateria: 80 }));
  const r3 = m.paso(L(25, 30, { bateria: 15 }));
  assert.equal(r3.eventos.filter(e => e.type === 'BATTERY_LOW').length, 1);
});

test('Autotest detecta sensor, pantalla y háptica', () => {
  assert.equal(EC.autotest(L(25, 30), { pantallaOk: true, hapticaOk: true }).ok, true);
  const f = EC.autotest({ externo: { error: 'I2C' }, interno: { t: 30, h: 60 }, bateria: 90 }, { pantallaOk: false, hapticaOk: true });
  assert.equal(f.ok, false);
  assert.equal(f.fallas.length, 2);
});

test('Umbrales configurables', () => {
  const m = EC.crear({ umbrales: { externo: { advertencia: 30, critico: 33 } } });
  correr(m, [L(31, 25), L(31, 25), L(31, 25)]);
  assert.equal(m.estado(), 'WARNING');
});
