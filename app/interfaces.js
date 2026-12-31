// Corre a pedido las interfaces que necesitan salir por la PC de Argentina (Fer, 31/12/2026: el portal de Pago24 corta las conexiones
// de afuera). Lo lanza el script de la PC (scripts/pc/interfaces-claulogic.cmd) por SSH, con el túnel abierto en la misma conexión,
// a través de scripts/interfaces.sh: cuando termina, la PC cierra el túnel sola. Hace lo mismo que el programador, en orden:
//   1. las ventas de los puntos de venta por API (lo pendiente hasta ayer, como "Traer ahora"),
//   2. el extracto de cada procesador con portal (Pago24) hasta el último día de ventas traídas, y lo concilia,
//   3. lo acreditado hoy en esos portales (como la corrida de media mañana), para que el disponible lo muestre.
// Lo firma el usuario de sistema, como lo automático. Cada paso que falla se informa y se sigue con el próximo.
//   docker exec $(docker ps -q -f name=claulogic_app.1.) node interfaces.js
// PedidosYa (Fer, 31/12/2026): el portal tiene PerimeterX y sólo responde a un navegador de verdad, así que el reporte lo baja la PC
// (scripts/pc/peya.js, con Chrome y la sesión del portal) y lo manda por acá, como el marcador "Mandar a ClauLogic":
//   node interfaces.js peya-rango <tienda,tienda…>   → {"desde","hasta"}: del primer día sin importar de los locales de esa sociedad a ayer
//   node interfaces.js peya-importar <archivo>       ← el orderDetails.csv por la entrada; lo importa como el paso 1 de Ingresos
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

// Los locales de PedidosYa de la sociedad de esas tiendas (si no se reconoce ninguna, todos): lo que falta empieza el día siguiente al
// último traído del más atrasado; hasta 62 días atrás y, sin nada pendiente, ayer (reimportar no duplica y completa las cancelaciones).
async function peyaRango(tiendas) {
  const { rows: [r] } = await pool.query(
    `WITH p AS (SELECT i.id, s.sociedad_id, i.tiendas FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
                 WHERE i.activa AND s.activa AND i.sistema = 'pedidosya'),
          g AS (SELECT * FROM p WHERE NOT EXISTS (SELECT 1 FROM p WHERE tiendas && $1::text[])
                 OR sociedad_id IN (SELECT sociedad_id FROM p WHERE tiendas && $1::text[])),
          u AS (SELECT GREATEST((SELECT MAX(dia) FROM pos.sincronizacion_dia x WHERE x.integracion_id = g.id),
                                (SELECT MAX(dia) FROM pos.ticket t WHERE t.integracion_id = g.id)) AS ultimo FROM g)
     SELECT to_char(LEAST(current_date - 1, GREATEST(current_date - 62, COALESCE(MIN(ultimo) + 1, current_date - 1))), 'YYYY-MM-DD') AS desde,
            to_char(current_date - 1, 'YYYY-MM-DD') AS hasta FROM u`, [tiendas]);
  process.stdout.write(JSON.stringify(r) + '\n');
}

// El CSV como lo arma el navegador (parsearCSV de comun.js): separador deducido de la primera línea, comillas dobles.
function parsearCSV(texto) {
  texto = texto.replace(/^\uFEFF/, '');
  const primera = texto.split(/\r?\n/)[0];
  const sep = ['\t', ';', ','].map(x => [x, primera.split(x).length]).sort((a, b) => b[1] - a[1])[0][0];
  const filas = []; let fila = [], campo = '', comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (comillas) {
      if (ch === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (ch === '"') comillas = false;
      else campo += ch;
    } else if (ch === '"') comillas = true;
    else if (ch === sep) { fila.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i++;
      fila.push(campo); campo = '';
      if (fila.some(x => x.trim())) filas.push(fila);
      fila = [];
    } else campo += ch;
  }
  fila.push(campo); if (fila.some(x => x.trim())) filas.push(fila);
  return filas;
}
const normCol = c => String(c || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

async function peyaImportar(nombre) {
  const buf = await new Promise((ok, err) => { const b = []; process.stdin.on('data', d => b.push(d)).on('end', () => ok(Buffer.concat(b))).on('error', err); });
  let texto = buf.toString('utf8');
  if (texto.includes('\ufffd')) texto = buf.toString('latin1');
  const filas = parsearCSV(texto), enc = filas[0] || [];
  const pedidos = filas.slice(1).filter(f => f.some(x => String(x).trim())).map(f => Object.fromEntries(enc.map((c, i) => [c, f[i] ?? ''])));
  console.log(`\nPedidosYa: ${pedidos.length} pedido(s) en ${nombre}`);
  if (!pedidos.length) return;
  // El local que recibe el archivo: el de PedidosYa que tiene alguna de sus tiendas (como el bloque de la sociedad en Ingresos).
  const iT = enc.findIndex(c => ['id de tienda', 'store id'].includes(normCol(c)));
  const ts = iT < 0 ? [] : [...new Set(filas.slice(1).map(f => String(f[iT] || '').trim()).filter(Boolean))];
  const { rows: [integ] } = await pool.query(
    `SELECT i.id FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.activa AND s.activa AND i.sistema = 'pedidosya' AND i.tiendas && $1::text[] ORDER BY s.nombre LIMIT 1`, [ts]);
  if (!integ) throw new Error(`Las tiendas del archivo (${ts.join(', ') || 'ninguna'}) no tienen local: elegilo una vez importando el archivo en Ingresos.`);
  // Importar exige rol de operador en el local (como el operador que importa en Ingresos); el usuario de sistema no tiene roles
  // guardados, así que para esto opera en los locales activos (la base no pide rol para los tickets, y los cobros piden finanzas).
  const { rows: sedes } = await pool.query(`SELECT id AS sede_id, 'operador' AS rol FROM org.sede WHERE activa AND tipo = 'local'`);
  let salida = null;
  const res = { status() { return this; }, json(d) { salida = d; return this; } };
  await pos.importarPedidosYa({ usuario: { ...SISTEMA, roles: sedes }, params: { id: integ.id }, body: { archivo: nombre, pedidos, tiendas: {} } }, res);
  const d = salida || {}, c = d.cobros || {};
  const pr = d.principal;
  console.log(`  ${d.desde && d.hasta ? `Del ${dmy(d.desde)} al ${dmy(d.hasta)}: ` : ''}${n(d.nuevos)} nuevo(s), ${n(d.repetidos)} ya estaban`
    + (pr ? `; ${n(pr.emparejados)} emparejado(s) ahora con su venta del sistema${pr.ya ? `, ${n(pr.ya)} ya lo estaban` : ''}${pr.pendientes ? `, ${n(pr.pendientes)} sin venta (revisalos en Ingresos)` : ''}` : '')
    + (d.completados ? `; a ${n(d.completados)} cancelado(s) se les sumó el cargo` : '')
    + (c.procesados ? `; ${c.procesados.length} día(s) cobrado(s)` : '') + (c.revisar && c.revisar.length ? `, ${c.revisar.length} para revisar` : '') + '.');
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'peya-rango' || cmd === 'peya-importar') {
    try {
      await contexto.run({ usuario: SISTEMA.usuario }, () => cmd === 'peya-rango'
        ? peyaRango(String(arg || '').split(',').map(x => x.trim()).filter(Boolean)) : peyaImportar(arg || 'orderDetails.csv'));
    } catch (e) { mal('PedidosYa', e); }
    await pool.end();
    process.exit(fallas ? 1 : 0);
  }
  const t = Date.now();
  try {
    await contexto.run({ usuario: SISTEMA.usuario }, async () => { await ventas(); await portales(); });
  } catch (e) { mal('Proceso', e); }
  console.log(`\n${fallas ? `Terminó con ${fallas} problema(s): revisalos en Ingresos.` : 'Terminó bien.'} (${Math.round((Date.now() - t) / 1000)} s)`);
  await pool.end();
  process.exit(fallas ? 1 : 0);
})();
