// Programador de los procesos automáticos: la sincronización diaria de los puntos de venta que van por API (decisión de Fer,
// 26/10/2026; a las 6:00 desde el 02/12/2026, antes a las 5:00), que trae el día anterior, y a las 8:00 una segunda vuelta para los
// artículos que Maxirest todavía no tenía a las 6 (`segunda`). Cada minuto se fija la hora de la cocina y corre lo que falte de hoy:
// si la app estuvo caída a esa hora, corre al volver. Una corrida
// automática por punto de venta y por día (lo garantiza la base), así que dos instancias no la duplican.
//
// Lo firma el usuario de sistema ("sistema", con permiso de finanzas y sin clave): la base exige un usuario para
// asentar cobros y lotes, y así queda claro en el historial qué hizo el proceso automático.
const { pool, contexto } = require('./db');

// HORA_HOY (Fer, 22/12/2026): los extractos de los portales con lo acreditado en el día en curso, para que el disponible lo muestre
// sin esperar a la corrida del día siguiente (`delDia`).
const HORA = 6, HORA_SEGUNDA = 8, HORA_HOY = 10;
let segundaHecha = null;   // el día en que ya corrió la segunda vuelta (una por día)
let delDiaHecho = null;
const SISTEMA = { usuario: 'sistema', nombre: 'Proceso automático', es_admin: false, finanzas: true, roles: [] };
let corriendo = false;

async function tick(correrAutomaticas, segunda, delDia) {
  if (corriendo) return;
  corriendo = true;
  try {
    const { rows: [{ hora, hoy }] } = await pool.query(`SELECT extract(hour FROM now())::int AS hora, current_date::text AS hoy`);
    if (hora < HORA) return;
    await contexto.run({ usuario: SISTEMA.usuario }, () => correrAutomaticas({ usuario: SISTEMA }));
    if (segunda && hora >= HORA_SEGUNDA && segundaHecha !== hoy) {
      segundaHecha = hoy;
      await contexto.run({ usuario: SISTEMA.usuario }, () => segunda({ usuario: SISTEMA }));
    }
    if (delDia && hora >= HORA_HOY && delDiaHecho !== hoy) {
      delDiaHecho = hoy;
      await contexto.run({ usuario: SISTEMA.usuario }, () => delDia({ usuario: SISTEMA }));
    }
  } catch (e) {
    console.error('programador:', e.message);
  } finally { corriendo = false; }
}

function iniciar(correrAutomaticas, segunda, delDia) {
  if (process.env.PROGRAMADOR === 'no') return;   // en las pruebas se corre a mano
  setTimeout(() => tick(correrAutomaticas, segunda, delDia), 20000);
  setInterval(() => tick(correrAutomaticas, segunda, delDia), 60000).unref();
}

module.exports = { iniciar, tick };
