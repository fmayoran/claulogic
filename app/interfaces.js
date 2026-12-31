// Corre a pedido las interfaces que necesitan salir por la PC de Argentina (Fer, 31/12/2026: el portal de Pago24 corta las conexiones
// de afuera). Lo lanza el script de la PC (scripts/pc/interfaces-claulogic.cmd) por SSH, con el túnel abierto en la misma conexión,
// a través de scripts/interfaces.sh: cuando termina, la PC cierra el túnel sola. Hace lo mismo que el programador, en orden:
//   1. las ventas de los puntos de venta por API (lo pendiente hasta ayer, como "Traer ahora"),
//   2. el extracto de cada procesador con portal (Pago24) hasta el último día de ventas traídas, y lo concilia,
//   3. lo acreditado hoy en esos portales (como la corrida de media mañana), para que el disponible lo muestre.
// Lo firma el usuario de sistema, como lo automático. Cada paso que falla se informa y se sigue con el próximo.
//   docker exec $(docker ps -q -f name=claulogic_app.1.) node interfaces.js
const { pool, contexto } = require('./db');
const pos = require('./pos');
const tes = require('./tesoreria');

const SISTEMA = { usuario: 'sistema', nombre: 'Proceso automático', es_admin: false, finanzas: true, roles: [] };
const req = { usuario: SISTEMA };
const dmy = iso => (iso || '').split('-').reverse().join('/');
const n = v => Number(v || 0).toLocaleString('es-AR');
let fallas = 0;
const mal = (quien, e) => { fallas++; console.log(`  ${quien}: NO SE PUDO. ${String(e.message || e)}`); };

async function ventas() {
  console.log('\n1. Ventas de los puntos de venta por API');
  const { rows } = await pool.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.activa AND s.activa AND i.modo = 'api' AND i.credenciales IS NOT NULL ORDER BY s.nombre`);
  for (const integ of rows) {
    try {
      const o = await pos.correr(req, integ, false);
      if (!o) { console.log(`  ${integ.sede}: ya se estaba trayendo en otro proceso.`); continue; }
      const c = o.cobros || { procesados: [], revisar: [] }, ab = Array.isArray(o.abiertas) ? o.abiertas.length : o.abiertas;
      console.log(`  ${integ.sede}: del ${dmy(o.desde)} al ${dmy(o.hasta)}, ${n(o.nuevos)} ventas nuevas`
        + `${c.procesados.length ? `, ${c.procesados.length} día(s) cobrado(s)` : ''}`
        + `${c.revisar.length ? `, ${c.revisar.length} día(s) para revisar en Ingresos` : ''}`
        + `${ab ? `, ${ab} venta(s) todavía abierta(s)` : ''}.`);
    } catch (e) {
      if (/posterior a "hasta"/.test(e.message)) console.log(`  ${integ.sede}: al día.`);
      else mal(integ.sede, e);
    }
  }
}

async function portales() {
  console.log('\n2. Extractos de los portales (Pago24)');
  const { rows } = await pool.query(
    `SELECT p.* FROM fin.procesador p WHERE p.activo AND p.portal_credenciales IS NOT NULL AND p.cuenta_acredita_id IS NOT NULL ORDER BY p.nombre`);
  for (const pr of rows) {
    try {
      const o = await tes.traerPortal(req, pr, false);
      if (!o) { console.log(`  ${pr.nombre}: ya se estaba trayendo en otro proceso.`); continue; }
      console.log(`  ${pr.nombre}: del ${dmy(o.desde)} al ${dmy(o.hasta)}, ${n(o.nuevas)} líneas nuevas, ${n(o.acreditadas)} cobros acreditados`
        + `${o.quedan ? `, quedan ${n(o.quedan)} líneas para resolver en Ingresos` : ', todo conciliado'}.`);
    } catch (e) {
      if (/ya llega hasta el/.test(e.message)) console.log(`  ${pr.nombre}: al día (${e.message.split(':')[0].replace('El extracto ya llega', 'llega')}).`);
      else mal(pr.nombre, e);
    }
  }
  console.log('\n3. Lo acreditado hoy en los portales');
  for (const pr of rows) {
    try {
      const o = await tes.traerPortal(req, pr, false, null, null, true);
      if (o) console.log(`  ${pr.nombre}: ${n(o.nuevas)} líneas nuevas de hoy.`);
    } catch (e) { mal(`${pr.nombre} (hoy)`, e); }
  }
}

(async () => {
  const t = Date.now();
  try {
    await contexto.run({ usuario: SISTEMA.usuario }, async () => { await ventas(); await portales(); });
  } catch (e) { mal('Proceso', e); }
  console.log(`\n${fallas ? `Terminó con ${fallas} problema(s): revisalos en Ingresos.` : 'Terminó bien.'} (${Math.round((Date.now() - t) / 1000)} s)`);
  await pool.end();
  process.exit(fallas ? 1 : 0);
})();
