# SW4-VEST · Smart Workwear 4.0 — PoC de chaleco conectado a un SaaS

Alineado con *Design Baseline v0.3* (Technical sheet, Architecture & Data Flows, Operations & Delivery Model,
Risk & Governance, Iteration & Decision Log).

> **Prototipo conceptual.** No es EPP certificado ni dispositivo médico. El SHT40 externo mide aire ambiente y el
> interno aire dentro de la prenda: **ninguno mide temperatura corporal central**. Umbrales **solo de demostración**.
> Las entradas de sensores de esta demo son **simuladas**: el software no reemplaza la prueba funcional del hardware.

## Qué incluye

| Pantalla | Rol en la arquitectura | Qué muestra |
|---|---|---|
| `/chaleco` | Emulador de la lógica de borde del **ESP32-S3** (V1) | 2 SHT40 (banco de pruebas), OLED, LEDs verde/amarillo/rojo, háptica (DRV2605L + ERM), autotest, buffer local, corte de gateway |
| `/turno` | Emulador de la **fuente de fichado** + Mantenimiento (V3) | `shift_started` / `shift_ended`, control de duplicados, inspección, cuarentena |
| `/sala` | **Vista HSE** del servicio SaaS de demostración (V3) | Estado de chalecos, cola de eventos, reconocer y cerrar con acción, escalamiento, indicadores y KRI, auditoría |

Se pueden abrir varias pestañas de `/chaleco` (una por chaleco) en la misma PC o en celulares de la misma red.
No hace falta HTTPS: ya no se usan GPS ni acelerómetro.

## Reglas implementadas (con su origen)

| Regla | Documento |
|---|---|
| Muestra cada ~1 s de los dos SHT40; decisión térmica local, independiente del servidor | Architecture & Data Flows |
| Escalamiento solo con **3 lecturas consecutivas**; **histéresis de 1 °C** al desescalar | Architecture & Data Flows |
| Lectura inválida → **SENSOR_FAULT**, nunca NORMAL | Architecture & Data Flows |
| Salida de falla solo con **3 muestras válidas** (evita NORMAL transitorio) | Iteration & Decision Log (V1 firmware review) |
| Autotest fallido → **cuarentena**; no se entrega como equipo monitoreado | Risk & Governance |
| Asignación = `employee_id + vest_id + shift_id`, control de duplicados, **nunca por presencia**; check-out cierra | Architecture & Data Flows / Risk R5 |
| Evento = `vest_id, event_id, type, measured_value, sensor, timestamp, validity, firmware_version` | Architecture & Data Flows |
| **Heartbeat vencido > 60 s** → OFFLINE, incidente IT/OT y aviso HSE; el aviso local sigue activo | Risk R3 / Operations (stress test) |
| Eventos en buffer y reconciliación al reconectar (idempotentes por `event_id`) | Operations (stress test) |
| Reconocimiento y **cierre humano** de HSE con acción documentada | Risk-informed decisions / RACI |
| Check-out → inspección; falla → cuarentena | Operations (etapa 6) |
| Indicadores: lecturas válidas, latencia local, chalecos listos, entrega remota, reconocimiento HSE, duplicados, baja carga, caídas de gateway, inspecciones | Operations (service indicators) / KRI de Risk |
| UWB, IMU (caídas), sensor de contacto y pulsera cardíaca: **no incluidos** (capacidades futuras) | Technical sheet / Decision log v0.3 |

### Propuestas de esta demo (no están en los documentos; a validar)
- Valores de umbral de `config.json` (demo).
- Escalamiento si nadie reconoce en 60 s: Supervisor HSE de turno → Jefe de Turno → Gerente HSE (WARNING no escala).
- Batería mínima para iniciar turno: 50 %; aviso de batería baja: 20 %.
- Patrones de vibración por estado.
- Clima real (Open-Meteo / Google) como **sustituto opcional** del SHT40 externo, solo para la demo.

## Instalación y arranque
1. Instalar **Node.js LTS** (18 o superior). No requiere `npm install`.
2. Doble clic en `iniciar.bat` (o `node server.js`). Se abre la Vista HSE.
3. Pruebas automáticas: `npm test` (33 pruebas: máquina de estados, servidor, flujo HTTP y función Vercel).

Para usar Google Weather como fuente del clima: `set GOOGLE_WEATHER_KEY=tu_clave` antes de `node server.js`.

### Despliegue en Vercel

1. Subir este repositorio a GitHub e importarlo desde Vercel; seleccionar **Other** como framework (también está fijado en `vercel.json`).
2. Dejar vacíos los comandos de instalación y build; el sitio estático sale de `public/` y todas las rutas `/api/*` se enrutan a una función Node.js.
3. Desplegar. Las rutas `/`, `/chaleco`, `/turno` y `/sala` quedan disponibles; `/api/health` comprueba la API.

`vercel.json` configura los archivos estáticos, las rutas limpias, el rewrite a la función API y los archivos que
debe incluirla. La lógica compartida del emulador se sirve como archivo estático desde `public/lib/estado-chaleco.js`.

En Vercel, la demo usa memoria temporal en lugar de escribir en disco. Los datos pueden perderse al reiniciar una
función y no se garantizan compartidos entre instancias; por eso esta modalidad es solo para demostración, no para
operación real ni para una demostración que requiera consistencia entre instancias. La vista consulta el estado
periódicamente. Para persistencia fiable y uso multiusuario, conectar una base de datos externa antes de desplegar.

## Guion de demostración (≈ 10 min)
1. **Preparar:** abrir `/sala`, `/turno` y `/chaleco` en tres pestañas o pantallas.
2. **Autotest:** en `/chaleco` elegir SW4-001 → *Encender y autotest* → OLED en NORMAL, LED verde.
3. **Check-in:** en `/turno` vincular *Operador de Recorrida A* ↔ SW4-001. Intentar asignar el mismo chaleco a otro operador → rechazo por duplicado.
4. **Advertencia:** *Preset advertencia* → el OLED muestra "Confirmando 1/3, 2/3" → ADVERTENCIA, LED amarillo, vibración. En `/sala` aparece el evento atribuido al trabajador.
5. **Crítico:** *Preset crítico* → CRÍTICO, LED rojo. En `/sala`: *Reconocer* → *Cerrar con acción*.
6. **Histéresis:** bajar la T interna a 32 °C y la T externa a 39,5 °C → sigue CRÍTICO; a 38,9 °C → ADVERTENCIA.
7. **Falla de sensor:** *Falla I²C SHT40 externo* → FALLA SENSOR inmediata. Reparar → "Recuperando 1/3…3/3".
8. **Gateway caído:** *Cortar gateway* → el chaleco sigue avisando y guarda eventos en el buffer. A los 60 s la Sala muestra **modo degradado** y el evento LINK_LOST. *Restablecer* → se reconcilian los eventos con su hora original.
9. **Autotest fallido:** en otra pestaña, SW4-002 con "Simular falla de pantalla" → queda en cuarentena; el check-in se rechaza.
10. **Cierre:** check-out → inspección → *Inspección OK*. Descargar los CSV de eventos y auditoría.

## Contrato de API (para el firmware real del ESP32-S3)
Si `config.json` tiene `apiToken`, enviar el encabezado `x-api-token`. (Autenticación, integridad, control de acceso y retención: pendientes de diseño.)

**POST /api/vest/heartbeat** (cada 5 s)
```json
{ "vest_id": "SW4-001", "boot_id": "a1b2", "firmware_version": "0.3.0", "estado": "NORMAL",
  "lecturas": { "externo": {"t": 27.1, "h": 55}, "interno": {"t": 31.0, "h": 60} },
  "bateria": 88, "muestras": 1200, "invalidas": 2, "buffer_pendiente": 0,
  "autotest": { "ok": true, "fallas": [] } }
```
**POST /api/vest/event**
```json
{ "vest_id": "SW4-001", "event_id": "SW4-001-a1b2-7", "type": "CRITICAL", "measured_value": 41.0,
  "sensor": "externo", "timestamp": 1764950000000, "validity": true, "firmware_version": "0.3.0" }
```
`type`: NORMAL · WARNING · CRITICAL · SENSOR_FAULT · BATTERY_LOW

**POST /api/shift** (fuente de fichado)
```json
{ "type": "shift_started", "employee_id": "E-1001", "vest_id": "SW4-001", "shift_id": "2026-12-05-T1" }
{ "type": "shift_ended", "employee_id": "E-1001" }
```

## Archivos
- `public/lib/estado-chaleco.js` — máquina de estados compartida por el navegador y las pruebas.
- `lib/estado-chaleco.js` — adaptador CommonJS para las pruebas de Node.js.
- `lib/servicio.js` — registro de asignaciones, eventos, heartbeat, HSE e indicadores.
- `server.js` — HTTP, vista en vivo, persistencia y clima.
- `config.json` — umbrales, tiempos, roles, chalecos y empleados.
- `data/registro.json`, `data/auditoria.csv` — se generan al usar.
- `test/` — pruebas automáticas.

## Alcance de la evidencia
Las pruebas verifican la **lógica en PC**. Siguen pendientes las evidencias del *Validation backlog*: compilación y
grabación ESP-IDF, lectura real de ambos SHT40 con TCA9548A, transiciones de LED/pantalla/vibración filmadas,
trazas de conectividad, prueba uno a uno de asignación y check-out, y UWB.
