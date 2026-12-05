/*
 * SW4-VEST · Lógica de borde (edge) – máquina de estados térmica
 * Espejo en JavaScript de la lógica V1 descripta para el ESP32-S3 (Design Baseline v0.3).
 * Se usa en el navegador (emulador de chaleco) y en Node (pruebas unitarias).
 *
 * Reglas implementadas (Architecture & Data Flows / Iteration & Decision Log):
 *  - Muestra cada ~1 s de dos SHT40 (externo = aire ambiente, interno = microclima dentro de la prenda).
 *  - Validación de cada lectura: lectura inválida → SENSOR_FAULT (nunca NORMAL).
 *  - Escalamiento solo con 3 lecturas consecutivas confirmadas (WARNING / CRITICAL).
 *  - Histéresis de 1 °C al desescalar.
 *  - Salida de falla solo con 3 muestras válidas consecutivas (evita mostrar NORMAL transitorio).
 *  - Ninguna decisión depende del servidor ni de la red.
 * Umbrales: SOLO DEMOSTRACIÓN. La política de umbrales es responsabilidad del Gerente HSE.
 * Ningún sensor mide temperatura corporal central.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.EstadoChaleco = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const NIVELES = ['NORMAL', 'WARNING', 'CRITICAL'];
  const SENSORES = ['externo', 'interno'];
  const DEFECTO = {
    confirmaciones: 3,
    recuperacion: 3,
    histeresis: 1,
    bateriaBaja: 20,
    rango: { tMin: -40, tMax: 125, hMin: 0, hMax: 100 }, // rango de operación del SHT40
    umbrales: {
      externo: { advertencia: 35, critico: 40 },
      interno: { advertencia: 34, critico: 37 }
    }
  };
  const HAPTICA = {
    WARNING: { patron: [300, 200, 300], repetirSeg: 30 },
    CRITICAL: { patron: [800, 200, 800, 200, 800], repetirSeg: 5 },
    SENSOR_FAULT: { patron: [150, 100, 150, 100, 150], repetirSeg: 15 },
    BATTERY_LOW: { patron: [100, 100, 100], repetirSeg: 0 }
  };

  function combinar(c) {
    c = c || {};
    const u = c.umbrales || {};
    return {
      confirmaciones: c.confirmaciones ?? DEFECTO.confirmaciones,
      recuperacion: c.recuperacion ?? DEFECTO.recuperacion,
      histeresis: c.histeresis ?? DEFECTO.histeresis,
      bateriaBaja: c.bateriaBaja ?? DEFECTO.bateriaBaja,
      rango: Object.assign({}, DEFECTO.rango, c.rango),
      umbrales: {
        externo: Object.assign({}, DEFECTO.umbrales.externo, u.externo),
        interno: Object.assign({}, DEFECTO.umbrales.interno, u.interno)
      }
    };
  }

  function esValida(m, r) {
    return !!m && !m.error &&
      Number.isFinite(m.t) && Number.isFinite(m.h) &&
      m.t >= r.tMin && m.t <= r.tMax && m.h >= r.hMin && m.h <= r.hMax;
  }

  // Nivel de una temperatura contra los umbrales, bajados "desplazamiento" grados (histéresis)
  function nivelDe(t, u, desplazamiento) {
    if (t >= u.critico - desplazamiento) return 2;
    if (t >= u.advertencia - desplazamiento) return 1;
    return 0;
  }

  // Peor nivel entre ambos sensores y el sensor que lo determina
  function evaluar(lect, cfg, desplazamiento) {
    let r = { nivel: -1, sensor: null, valor: null };
    for (const s of SENSORES) {
      const n = nivelDe(lect[s].t, cfg.umbrales[s], desplazamiento);
      if (n > r.nivel) r = { nivel: n, sensor: s, valor: lect[s].t };
    }
    return r;
  }

  function menorNivel(lista) {
    return lista.reduce((a, b) => (b.nivel < a.nivel ? b : a));
  }

  function autotest(lect, chequeos, cfgIn) {
    const cfg = combinar(cfgIn);
    const fallas = [];
    if (!esValida(lect.externo, cfg.rango)) fallas.push('SHT40 externo sin lectura válida');
    if (!esValida(lect.interno, cfg.rango)) fallas.push('SHT40 interno sin lectura válida');
    if (chequeos && chequeos.pantallaOk === false) fallas.push('Pantalla OLED');
    if (chequeos && chequeos.hapticaOk === false) fallas.push('Driver háptico / motor');
    if (chequeos && chequeos.ledsOk === false) fallas.push('LEDs de estado');
    if (!(lect.bateria > 0)) fallas.push('Alimentación');
    return { ok: fallas.length === 0, fallas };
  }

  function crear(cfgIn) {
    const cfg = combinar(cfgIn);
    const s = {
      estado: 'NORMAL', nivel: 0,
      subida: [], desdeSubida: null,
      recuperacion: [], sensorFalla: null,
      bateriaAvisada: false,
      muestras: 0, invalidas: 0,
      ultima: null
    };

    function paso(lect, ahora) {
      ahora = ahora ?? Date.now();
      s.muestras++;
      s.ultima = lect;
      const eventos = [];
      const vExt = esValida(lect.externo, cfg.rango);
      const vInt = esValida(lect.interno, cfg.rango);

      if (!vExt || !vInt) {
        // Lectura inválida → FAULT inmediato; se descartan confirmaciones en curso
        s.invalidas++;
        s.subida = []; s.recuperacion = [];
        s.sensorFalla = !vExt && !vInt ? 'ambos' : (!vExt ? 'externo' : 'interno');
        if (s.estado !== 'SENSOR_FAULT') {
          const anterior = s.estado;
          s.estado = 'SENSOR_FAULT';
          eventos.push({ type: 'SENSOR_FAULT', sensor: s.sensorFalla, measured_value: null, validity: false, anterior });
        }
      } else if (s.estado === 'SENSOR_FAULT') {
        // Recuperación: hacen falta N muestras válidas consecutivas
        s.recuperacion.push(evaluar(lect, cfg, 0));
        if (s.recuperacion.length >= cfg.recuperacion) {
          const m = menorNivel(s.recuperacion);
          s.nivel = m.nivel; s.estado = NIVELES[m.nivel];
          s.recuperacion = []; s.sensorFalla = null;
          eventos.push({ type: s.estado, sensor: m.sensor, measured_value: m.valor, validity: true, anterior: 'SENSOR_FAULT', recuperacion: true });
        }
      } else {
        const crudo = evaluar(lect, cfg, 0);
        if (crudo.nivel > s.nivel) {
          if (!s.subida.length) s.desdeSubida = ahora;
          s.subida.push(crudo);
          if (s.subida.length >= cfg.confirmaciones) {
            const m = menorNivel(s.subida);
            const anterior = s.estado;
            s.nivel = m.nivel; s.estado = NIVELES[m.nivel];
            eventos.push({ type: s.estado, sensor: crudo.sensor, measured_value: crudo.valor, validity: true, anterior, latencia_local_ms: ahora - s.desdeSubida });
            s.subida = [];
          }
        } else {
          s.subida = [];
          const conH = evaluar(lect, cfg, cfg.histeresis);
          if (conH.nivel < s.nivel) {
            const anterior = s.estado;
            s.nivel = conH.nivel; s.estado = NIVELES[conH.nivel];
            eventos.push({ type: s.estado, sensor: crudo.sensor, measured_value: crudo.valor, validity: true, anterior });
          }
        }
      }

      // Batería baja (aviso único, se rearma al superar umbral + 5 %)
      if (Number.isFinite(lect.bateria)) {
        if (lect.bateria <= cfg.bateriaBaja && !s.bateriaAvisada) {
          s.bateriaAvisada = true;
          eventos.push({ type: 'BATTERY_LOW', sensor: 'bateria', measured_value: lect.bateria, validity: true });
        } else if (lect.bateria > cfg.bateriaBaja + 5) s.bateriaAvisada = false;
      }
      return { estado: s.estado, eventos };
    }

    function snapshot() {
      return {
        estado: s.estado,
        confirmando: s.subida.length, confirmacionesRequeridas: cfg.confirmaciones,
        recuperando: s.recuperacion.length, recuperacionRequerida: cfg.recuperacion,
        sensorFalla: s.sensorFalla, bateriaBaja: s.bateriaAvisada,
        muestras: s.muestras, invalidas: s.invalidas
      };
    }

    return { paso, snapshot, cfg, estado: () => s.estado };
  }

  return { crear, autotest, combinar, esValida, HAPTICA, NIVELES, DEFECTO };
});
