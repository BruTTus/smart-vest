'use strict';
/*
 * SW4-VEST · Servidor local (V3 propuesto): registro de asignaciones, almacén de eventos,
 * vista HSE, heartbeats y KPI/KRI. Sin dependencias de HTTP para poder probarlo.
 *
 * Reglas tomadas de la documentación del proyecto (Design Baseline v0.3):
 *  - Asignación = employee_id + vest_id + shift_id, con control de duplicados. Nunca se infiere por presencia.
 *  - Check-out cierra la asignación; el chaleco pasa a inspección. Falla → cuarentena.
 *  - Un chaleco que no pasó el autotest no se entrega como equipo monitoreado.
 *  - Heartbeat vencido (> 60 s) → enlace OFFLINE: incidente IT/OT y aviso HSE de turno.
 *    El aviso local del chaleco sigue activo (modo degradado controlado).
 *  - Eventos idempotentes por event_id; los demorados (buffer) se reconcilian.
 *  - El reconocimiento y el cierre de eventos son decisiones humanas (HSE); el cierre exige acción documentada.
 */

const TIPOS_COLA = new Set(['WARNING', 'CRITICAL', 'SENSOR_FAULT', 'BATTERY_LOW', 'SELF_TEST_FAIL', 'LINK_LOST']);
const TIPOS_ESCALAN = new Set(['CRITICAL', 'SENSOR_FAULT', 'SELF_TEST_FAIL', 'LINK_LOST']);
const ESTADOS_EDGE = new Set(['NORMAL', 'WARNING', 'CRITICAL', 'SENSOR_FAULT']);

class Servicio {
  constructor(cfg, opciones = {}) {
    this.cfg = cfg;
    this.ahora = opciones.ahora || (() => Date.now());
    this.alGuardar = opciones.alGuardar || (() => {});
    this.alAuditar = opciones.alAuditar || (() => {});
    this.reiniciar(false);
    if (opciones.datos) this.cargar(opciones.datos);
  }

  reiniciar(auditar = true) {
    this.chalecos = new Map();
    for (const c of this.cfg.chalecos) {
      this.chalecos.set(c.vest_id, {
        vest_id: c.vest_id, descripcion: c.descripcion || '', registro: 'disponible',
        autotest: null, enlace: 'sin datos', ultimoHeartbeat: null, offlineDesde: null,
        estadoEdge: null, detalle: null, lecturas: null, bateria: null, firmware_version: null,
        bufferPendiente: 0, boot: null, contMuestras: 0, contInvalidas: 0
      });
    }
    this.asignaciones = [];
    this.eventos = [];
    this.idx = new Map();
    this.auditoria = [];
    this.secAsig = 0; this.secSrv = 0;
    this.kpi = {
      muestras: 0, invalidas: 0,
      eventosRecibidos: 0, eventosDuplicados: 0, eventosDemorados: 0,
      checkinIntentos: 0, checkinAceptados: 0, duplicadosRechazados: 0, iniciosBajaCarga: 0,
      inspecciones: 0, inspeccionesFallidas: 0, autotestsFallidos: 0,
      caidasEnlace: 0, tiempoCaidaMs: 0
    };
    if (auditar) this.auditar('Demo reiniciada: registro, eventos e indicadores en cero', 'demo');
    this.guardar();
  }

  /* ---------- utilitarios ---------- */
  auditar(texto, actor = 'sistema') {
    const r = { ts: this.ahora(), actor, texto };
    this.auditoria.unshift(r);
    if (this.auditoria.length > 1000) this.auditoria.pop();
    this.alAuditar(r);
  }
  guardar() { this.alGuardar(this.serializar()); }
  empleado(id) { return this.cfg.empleados.find(e => e.employee_id === id); }
  activaDeEmpleado(id) { return this.asignaciones.find(a => a.employee_id === id && !a.fin); }
  activaDeChaleco(id) { return this.asignaciones.find(a => a.vest_id === id && !a.fin); }
  asignacionEn(vestId, ts) {
    return this.asignaciones.find(a => a.vest_id === vestId && a.inicio <= ts && (!a.fin || a.fin >= ts));
  }
  rechazo(texto, actor, extra = {}) {
    this.auditar(`Check-in RECHAZADO: ${texto}`, actor);
    this.guardar();
    return { ok: false, error: texto, ...extra };
  }

  /* ---------- Asignación de turno (fuente de fichado o emulador) ---------- */
  shiftStarted({ employee_id, vest_id, shift_id, actor = 'turno' }) {
    const emp = this.empleado(employee_id);
    const v = this.chalecos.get(vest_id);
    if (!emp) return { ok: false, error: 'Empleado inexistente en el registro' };
    if (!v) return { ok: false, error: 'Chaleco inexistente en el registro' };
    if (!shift_id) return { ok: false, error: 'Falta shift_id' };
    const ae = this.activaDeEmpleado(employee_id);
    if (ae) { this.kpi.duplicadosRechazados++; return this.rechazo(`${emp.nombre} ya tiene asignado ${ae.vest_id}`, actor); }
    const av = this.activaDeChaleco(vest_id);
    if (av) { this.kpi.duplicadosRechazados++; return this.rechazo(`${vest_id} ya está asignado a ${av.nombre}`, actor); }
    this.kpi.checkinIntentos++; // intentos que evalúan la condición del chaleco (sin contar duplicados)
    if (v.registro !== 'disponible') return this.rechazo(`${vest_id} en estado "${v.registro}": no se puede entregar`, actor);
    if (v.enlace !== 'online') return this.rechazo(`${vest_id} no está reportando: encenderlo y verificar el autotest antes de entregar`, actor);
    if (!v.autotest || !v.autotest.ok) return this.rechazo(`${vest_id} sin autotest aprobado`, actor);
    if (!(v.bateria >= this.cfg.servidor.bateriaMinimaInicio)) {
      this.kpi.iniciosBajaCarga++;
      return this.rechazo(`${vest_id} con batería ${v.bateria ?? '?'} % (mínimo para iniciar turno ${this.cfg.servidor.bateriaMinimaInicio} %)`, actor);
    }
    const a = {
      id: ++this.secAsig, employee_id, nombre: emp.nombre, vest_id, shift_id,
      inicio: this.ahora(), fin: null
    };
    this.asignaciones.unshift(a);
    v.registro = 'asignado';
    this.kpi.checkinAceptados++;
    this.auditar(`shift_started: ${emp.nombre} (${employee_id}) ↔ ${vest_id} · turno ${shift_id}`, actor);
    this.guardar();
    return { ok: true, asignacion: a };
  }

  shiftEnded({ employee_id, vest_id, actor = 'turno' }) {
    const a = employee_id ? this.activaDeEmpleado(employee_id) : this.activaDeChaleco(vest_id);
    if (!a) return { ok: false, error: 'No hay asignación activa para cerrar' };
    a.fin = this.ahora();
    const v = this.chalecos.get(a.vest_id);
    v.registro = 'inspeccion';
    const abiertos = this.eventos.filter(e => e.vest_id === a.vest_id && (e.estadoHSE === 'pendiente' || e.estadoHSE === 'reconocido')).length;
    this.auditar(`shift_ended: ${a.nombre} devuelve ${a.vest_id} · pasa a inspección${abiertos ? ` · ATENCIÓN: ${abiertos} evento(s) sin cerrar` : ''}`, actor);
    this.guardar();
    return { ok: true, asignacion: a, eventosAbiertos: abiertos };
  }

  /* ---------- Mantenimiento ---------- */
  inspeccion({ vest_id, ok, observacion = '', actor = 'mantenimiento' }) {
    const v = this.chalecos.get(vest_id);
    if (!v) return { ok: false, error: 'Chaleco inexistente' };
    if (!['inspeccion', 'cuarentena'].includes(v.registro)) return { ok: false, error: `${vest_id} está "${v.registro}": la inspección aplica a chalecos devueltos o en cuarentena` };
    if (v.registro === 'cuarentena' && ok && observacion.trim().length < 5) return { ok: false, error: 'Para liberar de cuarentena hay que documentar la reparación o verificación' };
    this.kpi.inspecciones++;
    if (ok) {
      v.registro = 'disponible';
      if (v.autotest && !v.autotest.ok) v.autotest = null; // exige nuevo autotest antes de entregar
      this.auditar(`Inspección OK de ${vest_id} → disponible${observacion ? ' · ' + observacion : ''}`, actor);
    } else {
      v.registro = 'cuarentena';
      this.kpi.inspeccionesFallidas++;
      this.auditar(`Inspección FALLIDA de ${vest_id} → cuarentena${observacion ? ' · ' + observacion : ''}`, actor);
    }
    this.guardar();
    return { ok: true, registro: v.registro };
  }

  /* ---------- Telemetría del chaleco ---------- */
  heartbeat(p) {
    const v = this.chalecos.get(p.vest_id);
    if (!v) return { ok: false, error: 'vest_id no registrado' };
    const ahora = this.ahora();
    if (v.enlace === 'offline') {
      const caida = ahora - v.offlineDesde;
      this.kpi.tiempoCaidaMs += caida;
      this.auditar(`${v.vest_id}: enlace restablecido tras ${Math.round(caida / 1000)} s sin heartbeat`, 'gateway');
      this.eventoServidor(v, 'LINK_RESTORED', Math.round(caida / 1000));
      v.offlineDesde = null;
    }
    v.enlace = 'online';
    v.ultimoHeartbeat = ahora;
    if (ESTADOS_EDGE.has(p.estado)) v.estadoEdge = p.estado;
    v.detalle = p.detalle || null;
    v.lecturas = p.lecturas || v.lecturas;
    if (Number.isFinite(p.bateria)) v.bateria = p.bateria;
    v.firmware_version = p.firmware_version || v.firmware_version;
    v.bufferPendiente = p.buffer_pendiente || 0;
    // Contadores de muestras (acumulados por arranque)
    if (Number.isFinite(p.muestras) && Number.isFinite(p.invalidas)) {
      const mismoBoot = v.boot === p.boot_id;
      const dm = mismoBoot ? Math.max(0, p.muestras - v.contMuestras) : p.muestras;
      const di = mismoBoot ? Math.max(0, p.invalidas - v.contInvalidas) : p.invalidas;
      this.kpi.muestras += dm; this.kpi.invalidas += di;
      v.contMuestras = p.muestras; v.contInvalidas = p.invalidas;
    }
    if (p.autotest && v.boot !== p.boot_id) {
      v.autotest = { ok: !!p.autotest.ok, fallas: p.autotest.fallas || [], ts: ahora };
      if (p.autotest.ok) this.auditar(`${v.vest_id}: autotest aprobado (firmware ${v.firmware_version})`, v.vest_id);
      else {
        this.kpi.autotestsFallidos++;
        v.registro = 'cuarentena';
        this.auditar(`${v.vest_id}: AUTOTEST FALLIDO (${v.autotest.fallas.join(', ')}) → cuarentena. No entregar como equipo monitoreado`, v.vest_id);
        this.eventoServidor(v, 'SELF_TEST_FAIL', null, v.autotest.fallas.join(', '));
      }
    }
    v.boot = p.boot_id ?? v.boot;
    this.guardar();
    return { ok: true };
  }

  evento(p) {
    const v = this.chalecos.get(p.vest_id);
    if (!v) return { ok: false, error: 'vest_id no registrado' };
    if (!p.event_id || !p.type || !Number.isFinite(p.timestamp)) return { ok: false, error: 'Faltan campos obligatorios (event_id, type, timestamp)' };
    if (this.idx.has(p.event_id)) { this.kpi.eventosDuplicados++; return { ok: true, duplicado: true }; }
    const ahora = this.ahora();
    const demoraSeg = Math.max(0, Math.round((ahora - p.timestamp) / 1000));
    const asig = this.asignacionEn(p.vest_id, p.timestamp);
    const e = {
      event_id: p.event_id, vest_id: p.vest_id, type: p.type,
      measured_value: p.measured_value ?? null, sensor: p.sensor ?? null,
      timestamp: p.timestamp, validity: p.validity !== false,
      firmware_version: p.firmware_version || null,
      lecturas: p.lecturas || null, latencia_local_ms: p.latencia_local_ms ?? null,
      anterior: p.anterior || null, recuperacion: !!p.recuperacion,
      origen: 'chaleco', recibido: ahora, demoraSeg,
      demorado: demoraSeg > this.cfg.servidor.demoraEventoSeg,
      employee_id: asig ? asig.employee_id : null, nombre: asig ? asig.nombre : null,
      shift_id: asig ? asig.shift_id : null, sinAsignacion: !asig,
      estadoHSE: TIPOS_COLA.has(p.type) ? 'pendiente' : 'informativo',
      nivel: 1, nivelDesde: ahora
    };
    this.agregarEvento(e);
    this.kpi.eventosRecibidos++;
    if (e.demorado) this.kpi.eventosDemorados++;
    this.auditar(`Evento ${e.type} de ${e.vest_id}${e.nombre ? ' · ' + e.nombre : ' · SIN ASIGNACIÓN ACTIVA'}` +
      (e.measured_value != null ? ` · ${e.sensor} ${e.measured_value}` : e.sensor ? ` · ${e.sensor}` : '') +
      (e.demorado ? ` · recibido con ${demoraSeg} s de demora (buffer reconciliado)` : ''), e.vest_id);
    this.guardar();
    return { ok: true };
  }

  eventoServidor(v, type, valor, nota) {
    const ahora = this.ahora();
    const asig = this.activaDeChaleco(v.vest_id);
    const e = {
      event_id: `SRV-${ahora}-${++this.secSrv}`, vest_id: v.vest_id, type,
      measured_value: valor, sensor: type.startsWith('LINK') ? 'heartbeat' : 'autotest',
      timestamp: ahora, validity: true, firmware_version: v.firmware_version, nota: nota || null,
      origen: 'servidor', recibido: ahora, demoraSeg: 0, demorado: false,
      employee_id: asig ? asig.employee_id : null, nombre: asig ? asig.nombre : null,
      shift_id: asig ? asig.shift_id : null, sinAsignacion: !asig,
      estadoHSE: TIPOS_COLA.has(type) ? 'pendiente' : 'informativo',
      nivel: 1, nivelDesde: ahora
    };
    this.agregarEvento(e);
    return e;
  }

  agregarEvento(e) {
    this.eventos.unshift(e);
    this.idx.set(e.event_id, e);
    if (this.eventos.length > 1000) this.idx.delete(this.eventos.pop().event_id);
  }

  /* ---------- Gestión HSE (decisión humana) ---------- */
  reconocer(event_id, actor) {
    const e = this.idx.get(event_id);
    if (!e) return { ok: false, error: 'Evento inexistente' };
    if (e.estadoHSE !== 'pendiente') return { ok: false, error: `El evento está "${e.estadoHSE}"` };
    e.estadoHSE = 'reconocido';
    e.reconocidoPor = actor || this.cfg.roles[e.nivel - 1];
    e.reconocidoEn = this.ahora();
    e.segReconocimiento = Math.round((e.reconocidoEn - e.recibido) / 1000);
    this.auditar(`Evento ${e.type} de ${e.vest_id} RECONOCIDO por ${e.reconocidoPor} en ${e.segReconocimiento} s`, e.reconocidoPor);
    this.guardar();
    return { ok: true };
  }

  cerrar(event_id, actor, accion) {
    const e = this.idx.get(event_id);
    if (!e) return { ok: false, error: 'Evento inexistente' };
    if (e.estadoHSE !== 'reconocido') return { ok: false, error: 'Primero hay que reconocer el evento' };
    if (!accion || accion.trim().length < 5) return { ok: false, error: 'El cierre requiere documentar la acción tomada' };
    e.estadoHSE = 'cerrado';
    e.cerradoPor = actor || this.cfg.roles[0];
    e.cerradoEn = this.ahora();
    e.accion = accion.trim();
    this.auditar(`Evento ${e.type} de ${e.vest_id} CERRADO por ${e.cerradoPor}: ${e.accion}`, e.cerradoPor);
    this.guardar();
    return { ok: true };
  }

  /* ---------- Ciclo periódico ---------- */
  tick() {
    const ahora = this.ahora();
    const S = this.cfg.servidor;
    let cambio = false;
    for (const v of this.chalecos.values()) {
      if (v.enlace === 'online' && ahora - v.ultimoHeartbeat > S.heartbeatVencidoSeg * 1000) {
        v.enlace = 'offline';
        v.offlineDesde = v.ultimoHeartbeat;
        this.kpi.caidasEnlace++;
        cambio = true;
        if (v.registro === 'asignado') {
          this.eventoServidor(v, 'LINK_LOST', Math.round((ahora - v.ultimoHeartbeat) / 1000));
          this.auditar(`${v.vest_id}: heartbeat vencido (> ${S.heartbeatVencidoSeg} s) → incidente IT/OT y aviso a HSE de turno. Visibilidad remota no disponible; el aviso local del chaleco sigue activo. Aplicar comunicación manual/radio`, 'servidor');
        } else {
          this.auditar(`${v.vest_id}: sin heartbeat (chaleco no asignado)`, 'servidor');
        }
      }
    }
    for (const e of this.eventos) {
      if (e.estadoHSE !== 'pendiente' || !TIPOS_ESCALAN.has(e.type) || e.nivel >= this.cfg.roles.length) continue;
      if (ahora - e.nivelDesde > S.escalarSinReconocerSeg * 1000) {
        e.nivel++; e.nivelDesde = ahora; cambio = true;
        this.auditar(`Evento ${e.type} de ${e.vest_id} sin reconocer → escala a ${this.cfg.roles[e.nivel - 1]}`, 'servidor');
      }
    }
    if (cambio) this.guardar();
    return cambio;
  }

  /* ---------- Indicadores (metas, no resultados) ---------- */
  indicadores() {
    const k = this.kpi;
    const ahora = this.ahora();
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
    const reconocidos = this.eventos.filter(e => e.segReconocimiento != null);
    const latencias = this.eventos.filter(e => e.latencia_local_ms != null);
    let caidaActual = 0;
    for (const v of this.chalecos.values()) if (v.enlace === 'offline') caidaActual += ahora - v.offlineDesde;
    const cuenta = new Map();
    for (const a of this.asignaciones.filter(x => !x.fin)) {
      cuenta.set('e' + a.employee_id, (cuenta.get('e' + a.employee_id) || 0) + 1);
      cuenta.set('v' + a.vest_id, (cuenta.get('v' + a.vest_id) || 0) + 1);
    }
    const invalidPct = pct(k.invalidas, k.muestras);
    return {
      lecturaValidaPct: k.muestras ? Math.round((100 - invalidPct) * 10) / 10 : null,
      invalidasPct: invalidPct,
      kriInvalidas: invalidPct != null && invalidPct > 1,
      muestras: k.muestras,
      latenciaLocalSeg: latencias.length ? Math.round(latencias.reduce((a, e) => a + e.latencia_local_ms, 0) / latencias.length / 100) / 10 : null,
      chalecosListosPct: pct(k.checkinAceptados, k.checkinIntentos),
      checkinIntentos: k.checkinIntentos,
      entregaEnTiempoPct: pct(k.eventosRecibidos - k.eventosDemorados, k.eventosRecibidos),
      eventosRecibidos: k.eventosRecibidos, eventosDemorados: k.eventosDemorados, eventosDuplicados: k.eventosDuplicados,
      reconocimientoPromSeg: reconocidos.length ? Math.round(reconocidos.reduce((a, e) => a + e.segReconocimiento, 0) / reconocidos.length) : null,
      asignacionesDuplicadasActivas: [...cuenta.values()].filter(n => n > 1).length,
      duplicadosRechazados: k.duplicadosRechazados,
      iniciosBajaCarga: k.iniciosBajaCarga,
      heartbeatVencidos: [...this.chalecos.values()].filter(v => v.enlace === 'offline' && v.registro === 'asignado').length,
      caidasEnlace: k.caidasEnlace,
      tiempoCaidaSeg: Math.round((k.tiempoCaidaMs + caidaActual) / 1000),
      inspecciones: k.inspecciones, inspeccionesFallidas: k.inspeccionesFallidas,
      autotestsFallidos: k.autotestsFallidos,
      eventosAbiertos: this.eventos.filter(e => e.estadoHSE === 'pendiente' || e.estadoHSE === 'reconocido').length
    };
  }

  snapshot() {
    const ahora = this.ahora();
    return {
      ahora,
      roles: this.cfg.roles,
      chalecos: [...this.chalecos.values()].map(v => ({
        ...v,
        segDesdeHeartbeat: v.ultimoHeartbeat ? Math.round((ahora - v.ultimoHeartbeat) / 1000) : null,
        asignacion: this.activaDeChaleco(v.vest_id) || null
      })),
      asignacionesActivas: this.asignaciones.filter(a => !a.fin),
      asignaciones: this.asignaciones.slice(0, 50),
      eventos: this.eventos.slice(0, 60),
      auditoria: this.auditoria.slice(0, 120),
      indicadores: this.indicadores()
    };
  }

  /* ---------- Persistencia ---------- */
  serializar() {
    return {
      chalecos: [...this.chalecos.values()].map(v => ({ vest_id: v.vest_id, registro: v.registro, autotest: v.autotest })),
      asignaciones: this.asignaciones, eventos: this.eventos.slice(0, 500),
      kpi: this.kpi, secAsig: this.secAsig, secSrv: this.secSrv
    };
  }
  cargar(d) {
    for (const c of d.chalecos || []) {
      const v = this.chalecos.get(c.vest_id);
      if (v) { v.registro = c.registro; v.autotest = c.autotest; }
    }
    this.asignaciones = d.asignaciones || [];
    this.eventos = d.eventos || [];
    this.idx = new Map(this.eventos.map(e => [e.event_id, e]));
    Object.assign(this.kpi, d.kpi || {});
    this.secAsig = d.secAsig || 0; this.secSrv = d.secSrv || 0;
  }
}

module.exports = { Servicio, TIPOS_COLA, TIPOS_ESCALAN };
