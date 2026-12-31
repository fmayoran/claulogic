// API de integración con los puntos de venta: recetas de venta (platos), integraciones por local,
// importación de tickets (Fudo por API; Maxirest y otros por archivo), equivalencias de artículos y
// medios de cobro, y el procesamiento de lo importado.
//
// Importar sólo guarda los tickets (idempotente por id del POS). Procesar es aparte y en dos partes:
//   · consumo: descuenta del stock del local lo que llevan los platos vendidos (FEFO; lo que no
//     alcanza queda en negativo, decisión de Fer). Lo hace operación, con permiso en la sede.
//   · cobros: suma lo cobrado a la cuenta de cada medio. Lo hace finanzas.
const express = require('express');
const { pool } = require('./db');
const { ErrorUsuario, numero, monto, texto, fecha, h, enTransaccion, aBase } = require('./util');
// Plata exacta en centavos (BigInt), para repartir importes en texto sin pasar por float.
const centavos = v => { const s = String(v ?? '0'), neg = s.startsWith('-'), [e, d = ''] = s.replace('-', '').split('.'); const c = BigInt(e || '0') * 100n + BigInt((d + '00').slice(0, 2)); return neg ? -c : c; };
const deCentavos = c => { const a = c < 0n ? -c : c; return (c < 0n ? '-' : '') + String(a / 100n) + '.' + String(a % 100n).padStart(2, '0'); };
const { rolEn, exigirOperarEn, exigirEncargadoDe, filtroSedes, puede } = require('./auth');
const crypto = require('./crypto');
const fudo = require('./fudo');
const maxirest = require('./maxirest');
// Sistemas que se traen por API (el resto, por archivo).
const POR_API = ['fudo', 'maxirest'];
const { MEDIOS_SQL, acreditarLotes, conciliarTrasCobrar } = require('./tesoreria');

const r = express.Router();
const esCero = v => /^-?0+(\.0+)?$/.test(String(v));
// Finanzas es central: ve las integraciones e importaciones de todos los locales (para asignar
// cuentas a los medios y procesar los cobros). El resto, sólo las de sus sedes.
const sedesPos = req => puede(req.usuario, 'finanzas') && !req.query.sede ? null : filtroSedes(req);
const accede = (req, sedeId) => !!rolEn(req.usuario, sedeId) || puede(req.usuario, 'finanzas');
// Importe para los mensajes, al peso como en pantalla: "$2.500".
const $p = v => (Number(v) < 0 ? '-$' : '$') + Math.round(Math.abs(Number(v))).toLocaleString('es-AR');
const limpiar = v => v == null ? null : String(v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

// ── Recetas de venta ─────────────────────────────────────────────────────────────────────────
r.get('/platos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT pl.id, pl.nombre, pl.activo, pl.notas, COUNT(pi.id)::int AS ingredientes,
            (SELECT COUNT(*)::int FROM pos.articulo a WHERE a.plato_id = pl.id) AS articulos
       FROM logic.plato pl LEFT JOIN logic.plato_item pi ON pi.plato_id = pl.id
      WHERE ($1 OR pl.activo) GROUP BY pl.id ORDER BY pl.activo DESC, pl.nombre`, [req.query.todos === '1']);
  res.json({ ok: true, platos: rows });
}));

r.get('/platos/:id', h(async (req, res) => {
  const { rows: [pl] } = await pool.query('SELECT id, nombre, notas, activo FROM logic.plato WHERE id = $1::uuid', [req.params.id]);
  if (!pl) throw new ErrorUsuario('No existe ese plato.', 404);
  const [{ rows: items }, { rows: articulos }] = await Promise.all([
    pool.query(`SELECT pi.producto_id, p.nombre AS producto, p.unidad_base, trim_scale(pi.cantidad_base)::text AS cantidad,
                       trim_scale(pi.merma_pct)::text AS merma_pct,
                       trim_scale((pi.cantidad_base / (1 - pi.merma_pct / 100) * p.costo_base)::numeric(16,2))::text AS costo
                  FROM logic.plato_item pi JOIN logic.producto p ON p.id = pi.producto_id WHERE pi.plato_id = $1 ORDER BY p.nombre`, [pl.id]),
    pool.query(`SELECT a.id, a.nombre, a.codigo_externo, i.nombre AS integracion FROM pos.articulo a
                  JOIN pos.integracion i ON i.id = a.integracion_id WHERE a.plato_id = $1 ORDER BY i.nombre, a.nombre`, [pl.id]),
  ]);
  // Costo teórico de una porción con el costo vigente de cada ingrediente: el dato del food cost.
  const { rows: [{ costo }] } = await pool.query(
    `SELECT trim_scale(SUM(pi.cantidad_base / (1 - pi.merma_pct / 100) * p.costo_base)::numeric(16,2))::text AS costo,
            bool_or(p.costo_base IS NULL) AS incompleto
       FROM logic.plato_item pi JOIN logic.producto p ON p.id = pi.producto_id WHERE pi.plato_id = $1`, [pl.id]);
  res.json({ ok: true, plato: { ...pl, items, articulos, costo } });
}));

async function guardarPlato(c, id, b) {
  const nombre = texto(b.nombre, { campo: 'el nombre del plato', requerido: true });
  const items = (Array.isArray(b.items) ? b.items : []).filter(x => x.producto_id);
  if (!items.length) throw new ErrorUsuario('El plato no tiene ingredientes.');
  if (id) {
    const { rowCount } = await c.query('UPDATE logic.plato SET nombre=$1, notas=$2, activo=$3 WHERE id=$4::uuid',
      [nombre, texto(b.notas), b.activo === undefined ? true : !!b.activo, id]);
    if (!rowCount) throw new ErrorUsuario('No existe ese plato.', 404);
    await c.query('DELETE FROM logic.plato_item WHERE plato_id = $1', [id]);
  } else {
    ({ rows: [{ id }] } = await c.query('INSERT INTO logic.plato (nombre, notas) VALUES ($1,$2) RETURNING id', [nombre, texto(b.notas)]));
  }
  for (const [i, x] of items.entries()) {
    const { rows: [p] } = await c.query('SELECT unidad_base FROM logic.producto WHERE id = $1::uuid', [x.producto_id]);
    if (!p) throw new ErrorUsuario(`El ingrediente ${i + 1} no existe.`);
    const cant = await aBase(c, numero(x.cantidad, { campo: `Cantidad del ingrediente ${i + 1}`, requerido: true, positivo: true }),
      texto(x.unidad), p.unidad_base, `El ingrediente ${i + 1}`);
    const merma = numero(x.merma_pct, { campo: `Merma del ingrediente ${i + 1}` }) || '0';
    await c.query('INSERT INTO logic.plato_item (plato_id, producto_id, cantidad_base, merma_pct) VALUES ($1,$2,$3,$4)',
      [id, x.producto_id, cant, merma]);
  }
  return id;
}
r.post('/platos', h(async (req, res) => res.status(201).json({ ok: true, id: await enTransaccion(c => guardarPlato(c, null, req.body)) })));
r.put('/platos/:id', h(async (req, res) => res.json({ ok: true, id: await enTransaccion(c => guardarPlato(c, req.params.id, req.body)) })));

// ── Integraciones ────────────────────────────────────────────────────────────────────────────
async function integracion(c, req, id, bloquear = false) {
  const { rows: [i] } = await c.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id WHERE i.id = $1::uuid ${bloquear ? 'FOR UPDATE OF i' : ''}`, [id]);
  if (!i) throw new ErrorUsuario('No existe esa integración.', 404);
  if (!accede(req, i.sede_id)) throw new ErrorUsuario('No tenés acceso a esa sede.', 403);
  return i;
}

r.get('/pos/integraciones', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT i.id, i.nombre, i.sistema, i.modo, i.sede_id, s.nombre AS sede, i.almacen_id, a.nombre AS almacen,
            i.ubicacion_id, u.nombre AS ubicacion, i.activa, i.ultima_sincronizacion, i.mapeo,
            i.credenciales IS NOT NULL AS tiene_credenciales,
            (SELECT COUNT(*)::int FROM pos.articulo_pendiente p WHERE p.integracion_id = i.id) AS articulos_sin_receta,
            (SELECT COUNT(*)::int FROM pos.medio m WHERE m.integracion_id = i.id AND m.cuenta_id IS NULL) AS medios_sin_cuenta,
            i.codigo, i.cuenta_efectivo_id, ce.nombre AS cuenta_efectivo, sce.saldo::text AS efectivo_a_rendir, i.sincroniza_auto, i.tiendas,
            to_char(i.en_principal_desde, 'YYYY-MM-DD') AS en_principal_desde
       FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
       LEFT JOIN fin.cuenta ce ON ce.id = i.cuenta_efectivo_id LEFT JOIN fin.saldo_cuenta sce ON sce.cuenta_id = ce.id
       JOIN logic.almacen a ON a.id = i.almacen_id JOIN logic.ubicacion u ON u.id = i.ubicacion_id
      WHERE $1::uuid[] IS NULL OR i.sede_id = ANY($1)
      ORDER BY s.nombre, i.nombre`, [sedesPos(req)]);
  res.json({ ok: true, integraciones: rows });
}));

function leerIntegracion(b) {
  const i = {
    nombre: texto(b.nombre),
    codigo: texto(b.codigo),
    sede_id: texto(b.sede_id, { campo: 'el local', requerido: true }),
    sistema: texto(b.sistema, { campo: 'el sistema', requerido: true }),
    modo: texto(b.modo, { campo: 'el modo', requerido: true }),
    almacen_id: texto(b.almacen_id),
    ubicacion_id: texto(b.ubicacion_id),
    activa: b.activa === undefined ? true : !!b.activa,
    apiKey: texto(b.apiKey), apiSecret: texto(b.apiSecret),
    // Maxirest: usuario (mail) y clave de Maxirest Cloud, y el código del restaurante si el usuario tiene más de uno.
    mail: texto(b.mail), password: texto(b.password), cliente: texto(b.cliente),
    // Por API se traen solas todos los días a las 6:00 (y a las 8:00 los artículos de Maxirest que faltaban) (se puede pausar); por archivo, siempre a mano.
    sincroniza_auto: !!b.sincroniza_auto,
    // PedidosYa integrado al sistema de venta: desde ese día sus pedidos completan las ventas del sistema principal.
    en_principal_desde: fecha(b.en_principal_desde, { campo: 'Desde cuándo PedidosYa entra por el sistema de venta' }),
  };
  if (!['fudo', 'maxirest', 'otro', 'pedidosya'].includes(i.sistema)) throw new ErrorUsuario('Sistema inválido.');
  if (!['api', 'archivo'].includes(i.modo)) throw new ErrorUsuario('El modo es api o archivo.');
  if (i.sistema === 'pedidosya' && i.modo !== 'archivo') throw new ErrorUsuario('PedidosYa va por archivo: no tiene API para el local.');
  if (i.modo === 'api' && !POR_API.includes(i.sistema)) throw new ErrorUsuario('Por API se traen Fudo y Maxirest; los demás sistemas van por archivo.');
  if ((i.apiKey && !i.apiSecret) || (!i.apiKey && i.apiSecret)) throw new ErrorUsuario('Cargá juntos el apiKey y el apiSecret.');
  if ((i.mail && !i.password) || (!i.mail && i.password)) throw new ErrorUsuario('Cargá juntos el usuario y la clave de Maxirest.');
  return i;
}
// El usuario de Maxirest es un mail: así no se guarda la clave en su lugar (pasó el 30/12/2026).
const mailMaxirest = m => { if (!/^[^@\s]+@[^@\s]+$/.test(m)) throw new ErrorUsuario('El usuario de Maxirest es el mail con el que se entra (lleva @).'); };
// Las credenciales se cifran con la clave propia de ClauLogic y nunca se devuelven. Sin credenciales nuevas, null.
const cifrar = i => {
  if (i.sistema !== 'maxirest') return i.apiKey ? crypto.encrypt(JSON.stringify({ apiKey: i.apiKey, apiSecret: i.apiSecret })) : null;
  if (!i.mail) return null;
  mailMaxirest(i.mail);
  return crypto.encrypt(JSON.stringify({ mail: i.mail, password: i.password, cliente: i.cliente || null }));
};
const faltanCredenciales = i => i.sistema === 'maxirest' ? 'El modo API necesita el usuario y la clave de Maxirest.' : 'El modo API necesita apiKey y apiSecret.';

// Probar la conexión con la API del sistema de venta (botón de la ficha de la sede), con lo que está en la ficha: lo que no se
// volvió a tipear (las credenciales guardadas no se muestran) se toma de lo guardado, si el sistema es el mismo. No guarda nada.
r.post('/pos/integraciones/probar', h(async (req, res) => {
  const b = req.body, sistema = texto(b.sistema, { campo: 'el sistema', requerido: true });
  if (!POR_API.includes(sistema)) throw new ErrorUsuario('Sólo Fudo y Maxirest se conectan por API.');
  let guardadas = {};
  if (b.integracion_id) {
    const { rows: [i] } = await pool.query('SELECT sistema, credenciales FROM pos.integracion WHERE id = $1::uuid', [texto(b.integracion_id)]);
    if (i && i.sistema === sistema && i.credenciales) guardadas = JSON.parse(crypto.decrypt(i.credenciales));
  }
  const de = k => texto(b[k]) || guardadas[k] || null;
  const cred = sistema === 'maxirest' ? { mail: de('mail'), password: de('password'), cliente: de('cliente') } : { apiKey: de('apiKey'), apiSecret: de('apiSecret') };
  if (sistema === 'maxirest' && cred.mail) mailMaxirest(cred.mail);
  if (sistema === 'maxirest' ? !cred.mail || !cred.password : !cred.apiKey || !cred.apiSecret)
    throw new ErrorUsuario(sistema === 'maxirest' ? 'Cargá el usuario y la clave de Maxirest.' : 'Cargá el apiKey y el apiSecret de Fudo.');
  try { res.json({ ok: true, ...await (sistema === 'maxirest' ? maxirest : fudo).probar(cred) }); }
  catch (e) {
    // 424 y no 502: el proxy de EasyPanel reemplaza toda respuesta 502 por su propia página.
    if (!(e instanceof fudo.ErrorFudo) && !(e instanceof maxirest.ErrorMaxirest)) throw e;
    throw new ErrorUsuario(e.message, 424);
  }
}));

// El sistema de venta de una sede punto de venta (uno por sede; se configura desde la ficha de la sede).
// Toma el nombre de la sede y descuenta de su única ubicación. Nace con su cuenta de efectivo
// ("Efectivo · <sede>"): su saldo es lo que tiene pendiente de rendir a la central.
// PedidosYa es un segundo sistema del mismo local (decisión de Fer, 05/11/2026: suma a sus ventas): se llama
// "PedidosYa · <sede>" y usa la cuenta de efectivo del sistema principal, que tiene que existir antes.
const nombrePedidosYa = sede => 'PedidosYa · ' + sede;
async function datosDeSede(c, i) {
  const { rows: [sd] } = await c.query('SELECT nombre, tipo, es_central FROM org.sede WHERE id = $1::uuid', [i.sede_id]);
  if (!sd) throw new ErrorUsuario('No existe esa sede.');
  if (sd.tipo !== 'local' || sd.es_central) throw new ErrorUsuario('Sólo una sede punto de venta tiene sistema de venta.');
  const { rows: [u] } = await c.query(
    `SELECT u.id, u.almacen_id FROM logic.ubicacion u JOIN logic.almacen a ON a.id = u.almacen_id
      WHERE a.sede_id = $1 AND a.activo AND u.activa ORDER BY u.nombre LIMIT 1`, [i.sede_id]);
  if (!u) throw new ErrorUsuario('La sede no tiene su depósito: revisalo en Almacenes.');
  let efectivo = null;
  if (i.sistema === 'pedidosya') {
    const { rows: [pr] } = await c.query(`SELECT cuenta_efectivo_id FROM pos.integracion WHERE sede_id = $1 AND sistema <> 'pedidosya'`, [i.sede_id]);
    if (!pr) throw new ErrorUsuario('Primero guardá el sistema de venta principal del local; PedidosYa se suma a ése.');
    efectivo = pr.cuenta_efectivo_id;
  }
  return { ...i, nombre: i.sistema === 'pedidosya' ? nombrePedidosYa(sd.nombre) : sd.nombre, almacen_id: u.almacen_id, ubicacion_id: u.id, efectivo };
}
r.post('/pos/integraciones', h(async (req, res) => {
  let i = leerIntegracion(req.body);
  if (i.modo === 'api' && !cifrar(i)) throw new ErrorUsuario(faltanCredenciales(i));
  const id = await enTransaccion(async c => {
    i = await datosDeSede(c, i);
    const { rows: [n] } = await c.query(
      `INSERT INTO pos.integracion (nombre, codigo, sede_id, sistema, modo, almacen_id, ubicacion_id, activa, credenciales, sincroniza_auto)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [i.nombre, i.codigo, i.sede_id, i.sistema, i.modo, i.almacen_id, i.ubicacion_id, i.activa, i.modo === 'api' ? cifrar(i) : null, i.sincroniza_auto]);
    const { rows: [cu] } = i.efectivo ? { rows: [{ id: i.efectivo }] }
      : await c.query(`INSERT INTO fin.cuenta (nombre, tipo, sede_id, sociedad_id) VALUES ($1, 'caja', $2, (SELECT sociedad_id FROM org.sede WHERE id = $2::uuid)) RETURNING id`, ['Efectivo · ' + i.nombre, i.sede_id]);
    await c.query('UPDATE pos.integracion SET cuenta_efectivo_id = $1 WHERE id = $2', [cu.id, n.id]);
    return n.id;
  });
  res.status(201).json({ ok: true, id });
}));

r.put('/pos/integraciones/:id', h(async (req, res) => {
  let i = leerIntegracion(req.body);
  await enTransaccion(async c => {
    const ant = await integracion(c, req, req.params.id, true);
    if (ant.sede_id !== i.sede_id) throw new ErrorUsuario('El sistema de venta no cambia de sede.');
    if ((ant.sistema === 'pedidosya') !== (i.sistema === 'pedidosya')) throw new ErrorUsuario('PedidosYa no se convierte en otro sistema de venta (ni al revés).');
    i = await datosDeSede(c, i);
    // Sin credenciales nuevas se conservan las que había (no se muestran, así que no se reenvían).
    // Cambiar de sistema obliga a cargar las credenciales del nuevo (las del otro no le sirven).
    // Campo por campo: lo que no se volvió a tipear se toma de lo guardado (como al probar la conexión).
    const guardadas = ant.sistema === i.sistema && ant.credenciales ? JSON.parse(crypto.decrypt(ant.credenciales)) : {};
    const campos = i.sistema === 'maxirest' ? ['mail', 'password', 'cliente'] : ['apiKey', 'apiSecret'];
    const nuevas = campos.some(k => i[k]) ? cifrar({ sistema: i.sistema, ...Object.fromEntries(campos.map(k => [k, i[k] || guardadas[k] || null])) }) : null;
    const cred = i.modo !== 'api' ? null : nuevas || (ant.sistema === i.sistema ? ant.credenciales : null);
    if (i.modo === 'api' && !cred) throw new ErrorUsuario(faltanCredenciales(i));
    await c.query(`UPDATE pos.integracion SET nombre=$1, sistema=$2, modo=$3, almacen_id=$4, ubicacion_id=$5, activa=$6, credenciales=$7, codigo=$9,
                          sincroniza_auto=$10, en_principal_desde=$11 WHERE id=$8`,
      [i.nombre, i.sistema, i.modo, i.almacen_id, i.ubicacion_id, i.activa, cred, ant.id, i.codigo, i.sincroniza_auto, i.sistema === 'pedidosya' ? i.en_principal_desde : null]);
    // La cuenta de efectivo acompaña el nombre del punto de venta.
    if (ant.cuenta_efectivo_id && ant.nombre !== i.nombre && i.sistema !== 'pedidosya')
      await c.query('UPDATE fin.cuenta SET nombre = $1 WHERE id = $2', ['Efectivo · ' + i.nombre, ant.cuenta_efectivo_id]);
    if (nuevas) { fudo.olvidarToken(ant.id); maxirest.olvidarToken(ant.id); }
  });
  res.json({ ok: true, id: req.params.id });
}));

// ── Recepción de tickets ─────────────────────────────────────────────────────────────────────
// Formato común (de cualquier origen): tickets con items y pagos, importes como texto.
async function recibir(c, integ, origen, { archivo = null, desde = null, hasta = null, tickets }) {
  const { rows: [imp] } = await c.query(
    `INSERT INTO pos.importacion (integracion_id, origen, archivo, desde, hasta) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [integ.id, origen, archivo, desde, hasta]);
  const articulos = new Map(), medios = new Map();
  const idArticulo = async (codigo, nombre, rubro) => {
    if (!articulos.has(codigo)) {
      const { rows: [a] } = await c.query(
        `INSERT INTO pos.articulo (integracion_id, codigo_externo, nombre, rubro) VALUES ($1,$2,$3,$4)
         ON CONFLICT (integracion_id, codigo_externo) DO UPDATE SET nombre = EXCLUDED.nombre, rubro = COALESCE(EXCLUDED.rubro, pos.articulo.rubro)
         RETURNING id`, [integ.id, codigo, nombre || codigo, rubro || null]);
      articulos.set(codigo, a.id);
    }
    return articulos.get(codigo);
  };
  const idMedio = async (codigo, nombre) => {
    if (!medios.has(codigo)) {
      const { rows: [m] } = await c.query(
        `INSERT INTO pos.medio (integracion_id, codigo_externo, nombre) VALUES ($1,$2,$3)
         ON CONFLICT (integracion_id, codigo_externo) DO UPDATE SET nombre = EXCLUDED.nombre RETURNING id`, [integ.id, codigo, nombre || codigo]);
      medios.set(codigo, m.id);
    }
    return medios.get(codigo);
  };
  let nuevos = 0, completados = 0;
  for (const t of tickets) {
    // El id del POS hace idempotente la importación: un ticket que ya está, no se toca.
    const { rows: [nt] } = await c.query(
      // El día de la venta: el de su apertura si el POS la trae (Fudo), si no el de su fecha (archivos).
      `INSERT INTO pos.ticket (integracion_id, importacion_id, id_externo, cerrado_en, estado, total, tipo, mesa, mozo, personas, abierto_en, dia, tienda,
                               aceptado_en, cancelado_motivo, cancelado_por)
       VALUES ($1,$2,$3,$4::timestamptz,$5,$6,$7,$8,$9,$10,$11::timestamptz,
               (COALESCE($11::timestamptz, $4::timestamptz) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date, $12, $13::timestamptz, $14, $15)
       ON CONFLICT (integracion_id, id_externo) DO NOTHING RETURNING id`,
      [integ.id, imp.id, t.id, t.cerrado_en, t.estado, t.total, t.tipo, t.mesa == null ? null : String(t.mesa), t.mozo, t.personas, t.abierto_en || null, t.tienda || null,
       t.aceptado_en || null, t.cancelado_motivo || null, t.cancelado_por || null]);
    // Un ticket que ya estaba no se toca, salvo para completarle lo que no se guardaba cuando se importó (PedidosYa: la tienda,
    // la aceptación y los datos de la cancelación).
    if (!nt && (t.tienda || t.aceptado_en || t.cancelado_motivo || t.cancelado_por))
      await c.query(
        `UPDATE pos.ticket SET tienda = COALESCE(tienda, $3), aceptado_en = COALESCE(aceptado_en, $4::timestamptz),
                cancelado_motivo = COALESCE(cancelado_motivo, $5), cancelado_por = COALESCE(cancelado_por, $6)
          WHERE integracion_id = $1 AND id_externo = $2`, [integ.id, t.id, t.tienda || null, t.aceptado_en || null, t.cancelado_motivo || null, t.cancelado_por || null]);
    // Un cancelado de PedidosYa importado antes de llevar su cargo: se le pone, salvo que el día ya esté en una semana
    // liquidada (el cargo ya quedó adentro de la liquidación) o sea histórico.
    if (!nt && t.estado === 'anulado' && t.tipo === 'pedidosya' && t.pagos.some(p => p.costos)) {
      const { rows: [v] } = await c.query(
        `SELECT t.id FROM pos.ticket t JOIN pos.integracion i ON i.id = t.integracion_id
          WHERE t.integracion_id = $1 AND t.id_externo = $2 AND t.estado = 'anulado' AND t.dia >= COALESCE(i.cobros_desde, t.dia)
            AND NOT EXISTS (SELECT 1 FROM pos.ticket_pago p WHERE p.ticket_id = t.id AND (p.costos IS NOT NULL OR p.cobro_id IS NOT NULL
                              OR EXISTS (SELECT 1 FROM fin.movimiento_tes mt WHERE mt.ticket_pago_id = p.id)))
            AND NOT EXISTS (SELECT 1 FROM fin.liquidacion l JOIN pos.ticket_pago p2 ON p2.lote_id = l.lote_id JOIN pos.ticket t2 ON t2.id = p2.ticket_id
                             WHERE t2.integracion_id = t.integracion_id AND t.dia BETWEEN l.desde AND l.hasta)`, [integ.id, t.id]);
      if (v) {
        await c.query('DELETE FROM pos.ticket_pago WHERE ticket_id = $1', [v.id]);
        for (const p of t.pagos)
          await c.query('INSERT INTO pos.ticket_pago (ticket_id, medio_id, importe, anulado, neto, costos) VALUES ($1,$2,$3,false,$4,$5)',
            [v.id, await idMedio(p.codigo, p.nombre), p.importe, p.neto ?? null, p.costos ? JSON.stringify(p.costos) : null]);
        completados++;
      }
    }
    if (!nt) continue;
    nuevos++;
    for (const it of t.items)
      await c.query('INSERT INTO pos.ticket_item (ticket_id, articulo_id, cantidad, precio, importe, anulado) VALUES ($1,$2,$3,$4,$5,$6)',
        [nt.id, await idArticulo(it.codigo, it.nombre, it.rubro), it.cantidad, it.precio, it.importe ?? null, !!it.anulado]);
    for (const p of t.pagos)
      await c.query('INSERT INTO pos.ticket_pago (ticket_id, medio_id, importe, anulado, id_externo, neto, costos) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [nt.id, await idMedio(p.codigo, p.nombre), p.importe, !!p.anulado, p.id || null, p.neto ?? null, p.costos ? JSON.stringify(p.costos) : null]);
  }
  // Un archivo cubre su rango: los días del medio sin ventas no hubo ventas (el local cerró), no faltan (07/11/2026: el 02/11
  // de CORTAFUEGO en PedidosYa figuraba como "falta importar"). Lo traído por API ya lo registra la sincronización.
  if (origen === 'archivo' && desde && hasta)
    await c.query(
      `INSERT INTO pos.sincronizacion_dia (integracion_id, dia, abiertas)
       SELECT $1, d::date, 0 FROM generate_series($2::date, $3::date, interval '1 day') d
       ON CONFLICT (integracion_id, dia) DO NOTHING`, [integ.id, desde, hasta]);
  // Si no había nada nuevo (el mismo día importado dos veces), no queda una importación vacía.
  if (!nuevos) {
    await c.query('DELETE FROM pos.importacion WHERE id = $1', [imp.id]);
    return { id: null, nuevos: 0, repetidos: tickets.length, completados };
  }
  await c.query('UPDATE pos.importacion SET tickets_nuevos = $1, tickets_repetidos = $2 WHERE id = $3', [nuevos, tickets.length - nuevos, imp.id]);
  return { id: imp.id, nuevos, repetidos: tickets.length - nuevos, completados };
}

// Lo vendido por artículo cada día (Maxirest): se reemplaza entero el rango traído.
async function guardarArticulosDia(c, integracionId, desde, hasta, articulos) {
  await c.query('DELETE FROM pos.articulo_dia WHERE integracion_id = $1 AND dia BETWEEN $2 AND $3', [integracionId, desde, hasta]);
  if (!articulos.length) return;
  await c.query(
    `INSERT INTO pos.articulo_dia (integracion_id, dia, codigo, nombre, rubro, unidades, venta)
     SELECT $1, x.dia, x.codigo, x.nombre, x.rubro, x.unidades, x.venta
       FROM jsonb_to_recordset($2::jsonb) AS x(dia date, codigo text, nombre text, rubro text, unidades numeric, venta numeric)
     ON CONFLICT (integracion_id, dia, codigo) DO UPDATE SET nombre = EXCLUDED.nombre, rubro = EXCLUDED.rubro,
        unidades = pos.articulo_dia.unidades + EXCLUDED.unidades, venta = pos.articulo_dia.venta + EXCLUDED.venta`,
    [integracionId, JSON.stringify(articulos)]);
}

// Un día sin ventas (el local cerró): queda como traído y deja de figurar como "falta importar" (decisión de Fer, 07/11/2026).
r.post('/pos/integraciones/:id/sin-ventas', h(async (req, res) => {
  const dia = fecha(req.body.dia, { campo: 'El día', requerido: true });
  const integ = await integracion(pool, req, req.params.id);
  exigirOperarEn(req, integ.sede_id, integ.sede);
  const { rows: [v] } = await pool.query(`SELECT COUNT(*)::int AS n FROM pos.ticket WHERE integracion_id = $1 AND dia = $2`, [integ.id, dia]);
  if (v.n) throw new ErrorUsuario(`Ese día tiene ${v.n} venta(s) importada(s).`);
  await pool.query(`INSERT INTO pos.sincronizacion_dia (integracion_id, dia, abiertas) VALUES ($1, $2, 0) ON CONFLICT (integracion_id, dia) DO NOTHING`, [integ.id, dia]);
  res.status(201).json({ ok: true });
}));

// Fudo por API: el rango va en días del local y se pasa a UTC para la consulta.
r.post('/pos/integraciones/:id/sincronizar', h(async (req, res) => {
  const desde = fecha(req.body.desde, { campo: 'Desde', requerido: true });
  const hasta = fecha(req.body.hasta, { campo: 'Hasta' }) || desde;
  const integ = await integracion(pool, req, req.params.id);
  exigirOperarEn(req, integ.sede_id, integ.sede);
  res.status(201).json({ ok: true, ...await sincronizarRango(req, integ, desde, hasta) });
}));

// Trae las ventas de un rango por la API, guarda la liquidación de cada pago, procesa los días sin observaciones y
// liquida los lotes vencidos. La usan la pantalla (un rango elegido) y la corrida diaria (`correr`).
async function sincronizarRango(req, integ, desde, hasta) {
  if (integ.modo !== 'api' || !POR_API.includes(integ.sistema)) throw new ErrorUsuario('Esta integración es por archivo.');
  if (!integ.credenciales) throw new ErrorUsuario('Faltan las credenciales de la API.');
  const { rows: [rango] } = await pool.query(
    `SELECT to_char(($1::date::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS d,
            to_char((($2::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'UTC' - interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS h,
            $2::date - $1::date AS dias, $2::date >= current_date AS hasta_hoy`, [desde, hasta]);
  if (rango.dias < 0) throw new ErrorUsuario('El rango está al revés.');
  // El día en curso no se importa: todavía hay mesas abiertas y cobros por hacer (decisión de Fer).
  if (rango.hasta_hoy) throw new ErrorUsuario('El día de hoy todavía está en curso: se trae a partir de mañana. Elegí hasta ayer.');
  if (rango.dias > 31) throw new ErrorUsuario('Sincronizá de a un mes como máximo.');
  let datos, liq = new Map(), avisoLiquidacion = null;
  try {
    const cred = JSON.parse(crypto.decrypt(integ.credenciales));
    if (integ.sistema === 'maxirest') {
      datos = await maxirest.ventas(integ.id, cred, desde, hasta);   // por días del local
      // Los artículos del día (con su rubro) reparten las ventas entre los comercios del local. Si fallan, las ventas entran igual.
      try {
        datos.articulos = await maxirest.articulos(integ.id, cred, desde, hasta);
        // Maxirest puede devolver las ventas de un día y todavía no sus artículos (13/11/2026: el 12/11 de SORELLE, traído a la
        // madrugada, vino sin artículos y su venta quedó "sin repartir" entre los comercios). Los días de las últimas dos
        // semanas con ventas y sin artículos se vuelven a pedir en cada corrida, hasta que lleguen.
        const { rows: faltan } = await pool.query(
          `SELECT DISTINCT to_char(t.dia, 'YYYY-MM-DD') AS dia FROM pos.ticket t
            WHERE t.integracion_id = $1 AND t.estado = 'cerrado' AND t.dia >= current_date - 14 AND t.dia < $2::date
              AND NOT EXISTS (SELECT 1 FROM pos.articulo_dia a WHERE a.integracion_id = t.integracion_id AND a.dia = t.dia)
            ORDER BY 1`, [integ.id, desde]);
        datos.articulosPrevios = [];
        for (const f of faltan) datos.articulosPrevios.push(...await maxirest.articulos(integ.id, cred, f.dia, f.dia));
        const conArt = new Set([...datos.articulos, ...datos.articulosPrevios].map(a => a.dia));
        const conVentas = new Set([...datos.tickets.filter(t => t.estado === 'cerrado').map(t => String(t.abierto_en).slice(0, 10)), ...faltan.map(f => f.dia)]);
        const sinArt = [...conVentas].filter(d => !conArt.has(d)).sort();
        if (sinArt.length) avisoLiquidacion = `Maxirest todavía no tiene los artículos de ${sinArt.map(d => d.slice(8, 10) + '/' + d.slice(5, 7)).join(', ')}: `
          + 'la venta de esos días queda sin repartir entre los comercios hasta la próxima vez que se traigan las ventas.';
      }
      catch (e) { if (!(e instanceof maxirest.ErrorMaxirest)) throw e; avisoLiquidacion = 'Artículos: ' + e.message; console.error(`Maxirest, artículos (${integ.nombre}):`, e.message); }
    } else {
      datos = await fudo.ventas(integ.id, cred, rango.d, rango.h);
      // La liquidación de cada pago (Fudo Pagos: fecha y neto del lote). Si falla, las ventas entran igual. Los pagos se piden
      // hasta 2 días después del rango (09/11/2026: una mesa abierta antes de medianoche y cobrada después tiene el pago creado al
      // otro día; las ventas 1909 y 1910 del 31/10 quedaron sin liquidación y su depósito no se pareó). Sólo se usan los de las
      // ventas traídas.
      const hastaPagos = new Date(Math.min(new Date(rango.h).getTime() + 2 * 864e5, Date.now())).toISOString().replace(/\.\d{3}Z$/, 'Z');
      try { liq = await fudo.liquidaciones(integ.id, cred, rango.d, hastaPagos); }
      catch (e) { if (!(e instanceof fudo.ErrorFudo)) throw e; avisoLiquidacion = e.message; console.error(`Fudo, liquidaciones (${integ.nombre}):`, e.message); }
    }
  }
  // 424 y no 502: el proxy de EasyPanel reemplaza toda respuesta 502 por su propia página y el detalle se pierde.
  catch (e) {
    if (!(e instanceof fudo.ErrorFudo) && !(e instanceof maxirest.ErrorMaxirest)) throw e;
    console.error(`${integ.sistema === 'maxirest' ? 'Maxirest' : 'Fudo'} (${integ.nombre}):`, e.message);
    throw new ErrorUsuario(e.message, 424);
  }
  const out = await enTransaccion(async c => {
    const o = await recibir(c, integ, 'api', { desde, hasta, tickets: datos.tickets });
    await c.query('UPDATE pos.integracion SET ultima_sincronizacion = now() WHERE id = $1', [integ.id]);
    if (datos.articulos) await guardarArticulosDia(c, integ.id, desde, hasta, datos.articulos);
    for (const d of new Set((datos.articulosPrevios || []).map(a => a.dia)))
      await guardarArticulosDia(c, integ.id, d, d, datos.articulosPrevios.filter(a => a.dia === d));
    // Cada pago queda con su número del POS y, si el procesador la informó, su liquidación (fecha y neto). También
    // los de ventas que ya estaban: los anteriores a esto no tenían el número, y se reconocen por medio e importe.
    // Un pago ya liquidado en un lote no cambia.
    for (const t of datos.tickets) for (const p of t.pagos) {
      if (!p.id) continue;
      const l = liq.get(p.id) || {};
      await c.query(
        `UPDATE pos.ticket_pago tp SET id_externo = $3,
                liquida_el = CASE WHEN tp.lote_id IS NULL THEN COALESCE($4::date, tp.liquida_el) ELSE tp.liquida_el END,
                neto = CASE WHEN tp.lote_id IS NULL THEN COALESCE($5::numeric, tp.neto) ELSE tp.neto END
          WHERE tp.id = (SELECT x.id FROM pos.ticket_pago x JOIN pos.ticket tk ON tk.id = x.ticket_id JOIN pos.medio m ON m.id = x.medio_id
                          WHERE tk.integracion_id = $1 AND tk.id_externo = $2
                            AND (x.id_externo = $3 OR (x.id_externo IS NULL AND m.codigo_externo = $6 AND x.importe = $7::numeric))
                          ORDER BY x.id_externo IS NULL, x.id LIMIT 1)`,
        [integ.id, t.id, p.id, l.liquida_el || null, l.neto || null, p.codigo, p.importe]);
    }
    // Por cada día del rango, cuántas ventas seguían abiertas: ese día todavía no está completo.
    await c.query(
      `INSERT INTO pos.sincronizacion_dia (integracion_id, dia, abiertas, abiertas_detalle)
       SELECT $1, d::date, COALESCE(($4::jsonb ->> to_char(d, 'YYYY-MM-DD'))::int, 0), $5::jsonb -> to_char(d, 'YYYY-MM-DD')
         FROM generate_series($2::date, $3::date, interval '1 day') d
       ON CONFLICT (integracion_id, dia) DO UPDATE SET abiertas = EXCLUDED.abiertas, abiertas_detalle = EXCLUDED.abiertas_detalle, sincronizado_en = now()`,
      [integ.id, desde, hasta, JSON.stringify(datos.abiertas || {}), JSON.stringify(datos.abiertasDetalle || {})]);
    // Los pedidos de PedidosYa que esperaban su venta (PedidosYa integrado al sistema de venta).
    const peya = await reintentarPendientes(c, req, integ);
    return { ...o, abiertas: Object.values(datos.abiertas || {}).reduce((a, n) => a + n, 0), peya };
  });
  const cobros = await procesarListos(req, integ, desde, hasta);
  if (out.peya) { await cobrarDiasPeya(req, out.peya.peya, integ, out.peya); out.peya = { emparejados: out.peya.emparejados, pendientes: out.peya.pendientes }; }
  // Los lotes cuya fecha de liquidación ya llegó se liquidan solos (Fudo Pagos).
  return { ...out, cobros, lotes: await acreditarLotes(req), aviso_liquidacion: avisoLiquidacion };
}

// ── La corrida diaria ────────────────────────────────────────────────────────────────────────
// Trae el día anterior y repasa los dos de antes (mesas que cerraron tarde, liquidaciones que Fudo completa
// después); si la última corrida buena es más vieja, desde el día siguiente a lo que trajo (hasta un mes). Queda
// registrada con su resultado o su error. La automática corre una vez por día y por punto de venta.
// Desde dónde trae una corrida: el día siguiente a la última buena (al menos los 3 últimos días, para que lleguen las mesas
// que seguían abiertas); sin ninguna corrida buena, desde el 1 del mes de ayer. Nunca más de 31 días atrás.
const DESDE_CORRIDA = `GREATEST(LEAST(current_date - 3, COALESCE((SELECT MAX(hasta) + 1 FROM pos.corrida WHERE integracion_id = $1 AND ok),
                                                         date_trunc('month', current_date - 1)::date)), current_date - 31)`;
async function correr(req, integ, automatica, desdePedido = null, hastaPedido = null) {
  if (integ.modo !== 'api' || !POR_API.includes(integ.sistema)) throw new ErrorUsuario('Este punto de venta es por archivo: las ventas se importan desde Procesar ventas.');
  if (!integ.credenciales) throw new ErrorUsuario('Faltan las credenciales de la API en la ficha de la sede.');
  // A mano se puede pedir desde y hasta cuándo (por ejemplo, volver a traer un mes entero, o cortar antes de ayer),
  // hasta 120 días atrás (para traer ventas históricas, como septiembre) y nunca el día en curso.
  const { rows: [r] } = await pool.query(
    `SELECT to_char(x.desde, 'YYYY-MM-DD') AS desde, to_char(x.hasta, 'YYYY-MM-DD') AS hasta,
            x.desde < current_date - 120 AS muy_atras, x.hasta > current_date - 1 AS adelante, x.desde > x.hasta AS al_reves
       FROM (SELECT COALESCE($2::date, ${DESDE_CORRIDA}) AS desde, COALESCE($3::date, current_date - 1) AS hasta) x`, [integ.id, desdePedido, hastaPedido]);
  if (r.muy_atras) throw new ErrorUsuario('Se puede traer hasta 120 días atrás.');
  if (r.adelante) throw new ErrorUsuario('El día en curso no se trae: elegí una fecha hasta ayer.');
  if (r.al_reves) throw new ErrorUsuario('"Desde" es posterior a "hasta".');
  const { rows: [co] } = await pool.query(
    `INSERT INTO pos.corrida (integracion_id, automatica, desde, hasta) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
    [integ.id, automatica, r.desde, r.hasta]);
  if (!co) return null;   // la automática de hoy ya corrió (u otro proceso la está corriendo)
  try {
    const o = await sincronizarRango(req, integ, r.desde, r.hasta);
    const resumen = { nuevos: o.nuevos, repetidos: o.repetidos, abiertas: o.abiertas,
      cobros: o.cobros && { procesados: o.cobros.procesados.length, revisar: o.cobros.revisar.length },
      lotes: o.lotes && o.lotes.lotes.length, aviso: o.aviso_liquidacion || null };
    await pool.query('UPDATE pos.corrida SET terminada_en = now(), ok = true, resultado = $2 WHERE id = $1', [co.id, JSON.stringify(resumen)]);
    return { ...o, desde: r.desde, hasta: r.hasta };
  } catch (e) {
    await pool.query('UPDATE pos.corrida SET terminada_en = now(), ok = false, error = $2 WHERE id = $1', [co.id, String(e.message || e).slice(0, 500)]);
    if (!automatica) throw e;
    console.error(`Corrida automática (${integ.nombre}):`, e.message);
    return null;
  }
}

// Segunda vuelta para los artículos de Maxirest (pedido de Fer, 02/12/2026): a las 6:00 Maxirest suele tener las ventas del día
// anterior pero no su informe de artículos, y sin él la venta de un local con varios stores queda sin repartir. A las 8:00 el
// programador vuelve a traer ayer en los Maxirest con traída automática a los que les falten artículos de las últimas dos semanas
// (`correr` ya repide esos días). Es una corrida más, no la automática del día.
async function reintentarArticulos(req) {
  const { rows } = await pool.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.activa AND s.activa AND i.modo = 'api' AND i.sistema = 'maxirest' AND i.sincroniza_auto AND i.credenciales IS NOT NULL
        AND EXISTS (SELECT 1 FROM pos.ticket t WHERE t.integracion_id = i.id AND t.estado = 'cerrado'
                      AND t.dia >= current_date - 14 AND t.dia < current_date
                      AND NOT EXISTS (SELECT 1 FROM pos.articulo_dia a WHERE a.integracion_id = i.id AND a.dia = t.dia))`);
  const { rows: [{ ayer }] } = await pool.query(`SELECT to_char(current_date - 1, 'YYYY-MM-DD') AS ayer`);
  for (const integ of rows) {
    try { await correr(req, integ, false, ayer, ayer); }
    catch (e) { console.error(`Reintento de artículos (${integ.nombre}):`, e.message); }
  }
  return rows.length;
}

// "Traer ahora": la misma corrida, pedida a mano (no consume la automática del día).
r.post('/pos/integraciones/:id/correr', h(async (req, res) => {
  const integ = await integracion(pool, req, req.params.id);
  exigirOperarEn(req, integ.sede_id, integ.sede);
  res.status(201).json({ ok: true, ...await correr(req, integ, false, fecha(req.body.desde, { campo: 'Desde' }), fecha(req.body.hasta, { campo: 'Hasta' })) });
}));

// Las corridas automáticas pendientes de hoy (las llama el programador, firmadas por el usuario de sistema).
async function correrAutomaticas(req) {
  const { rows } = await pool.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.activa AND s.activa AND i.modo = 'api' AND i.sincroniza_auto AND i.credenciales IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pos.corrida c WHERE c.integracion_id = i.id AND c.automatica AND c.fecha = current_date)`);
  for (const integ of rows) await correr(req, integ, true);
  return rows.length;
}

// Por archivo: renglones de venta (uno por artículo de cada ticket) y, opcionalmente, pagos. Las
// columnas las elige el usuario en la pantalla y se recuerdan por integración.
function importeArchivo(v, decimal, campo) {
  let s = String(v ?? '').trim().replace(/[$\s]/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  s = decimal === ',' ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ErrorUsuario(`${campo}: "${v}" no es un número.`);
  return (neg ? '-' : '') + s;
}
function fechaHoraArchivo(v, campo) {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${(m[4] || '0').padStart(2, '0')}:${m[5] || '00'}:${m[6] || '00'}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) throw new ErrorUsuario(`${campo}: "${v}" no es una fecha (se espera DD/MM/AAAA HH:MM).`);
  const anio = m[3].length === 2 ? '20' + m[3] : m[3];
  if (+m[2] < 1 || +m[2] > 12 || +m[1] < 1 || +m[1] > 31) throw new ErrorUsuario(`${campo}: "${v}" no es una fecha válida.`);
  return `${anio}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')} ${(m[4] || '0').padStart(2, '0')}:${m[5] || '00'}:${m[6] || '00'}`;
}
const ANULADO = /^(s[ií]|si|true|1|anulad[oa]|cancelad[oa]|x)$/i;

r.post('/pos/integraciones/:id/importar', h(async (req, res) => {
  const b = req.body, decimal = b.decimal === '.' ? '.' : ',';
  if (Array.isArray(b.pedidos)) return importarPedidosYa(req, res);
  const ventas = Array.isArray(b.ventas) ? b.ventas : [], pagos = Array.isArray(b.pagos) ? b.pagos : [];
  if (!ventas.length) throw new ErrorUsuario('El archivo de ventas no tiene filas.');
  if (ventas.length > 50000) throw new ErrorUsuario('Demasiadas filas: importá por día o por semana.');
  const integ = await integracion(pool, req, req.params.id);
  exigirOperarEn(req, integ.sede_id, integ.sede);
  const tickets = new Map();
  const ticket = (id, f, fila) => {
    if (!id) throw new ErrorUsuario(`Fila ${fila}: falta el número de ticket.`);
    if (!tickets.has(id)) tickets.set(id, { id, cerrado_en: f, estado: 'cerrado', total: null, items: [], pagos: [] });
    return tickets.get(id);
  };
  ventas.forEach((v, i) => {
    const n = i + 1, id = String(v.ticket ?? '').trim();
    const t = ticket(id, v.fecha ? fechaHoraArchivo(v.fecha, `Fila ${n}`) : null, n);
    if (!t.cerrado_en && v.fecha) t.cerrado_en = fechaHoraArchivo(v.fecha, `Fila ${n}`);
    const nombre = String(v.articulo ?? '').trim(), codigo = String(v.codigo ?? '').trim() || nombre;
    if (!codigo) throw new ErrorUsuario(`Fila ${n}: falta el artículo.`);
    const cant = importeArchivo(v.cantidad, decimal, `Fila ${n}, cantidad`) || '1';
    if (cant.startsWith('-') || esCero(cant)) return;   // devoluciones y renglones vacíos no consumen
    t.items.push({ codigo, nombre: nombre || codigo, cantidad: cant, precio: importeArchivo(v.precio, decimal, `Fila ${n}, precio`),
                   importe: importeArchivo(v.importe, decimal, `Fila ${n}, importe`), anulado: ANULADO.test(String(v.anulado ?? '').trim()) });
    if (ANULADO.test(String(v.ticket_anulado ?? '').trim())) t.estado = 'anulado';
  });
  pagos.forEach((p, i) => {
    const n = i + 1, id = String(p.ticket ?? '').trim();
    const t = tickets.get(id);
    if (!t) throw new ErrorUsuario(`Pagos, fila ${n}: el ticket "${id}" no está en el archivo de ventas.`);
    const medio = String(p.medio ?? '').trim();
    if (!medio) throw new ErrorUsuario(`Pagos, fila ${n}: falta el medio de cobro.`);
    t.pagos.push({ codigo: medio, nombre: medio, importe: importeArchivo(p.importe, decimal, `Pagos, fila ${n}`) || '0' });
  });
  for (const t of tickets.values()) if (!t.cerrado_en) throw new ErrorUsuario(`El ticket ${t.id} no tiene fecha.`);
  const lista = [...tickets.values()];
  const out = await enTransaccion(async c => {
    const fechas = lista.map(t => t.cerrado_en.slice(0, 10)).sort();
    // El día en curso no se importa (decisión de Fer): el archivo tiene que terminar ayer.
    const { rows: [hoyDb] } = await c.query(`SELECT to_char(current_date, 'YYYY-MM-DD') AS d`);
    if (fechas.at(-1) >= hoyDb.d) throw new ErrorUsuario('El archivo trae ventas de hoy: el día en curso no se importa. Exportá hasta ayer.');
    const o = await recibir(c, integ, 'archivo', { archivo: texto(b.archivo), desde: fechas[0], hasta: fechas.at(-1), tickets: lista });
    // Se recuerdan las columnas elegidas para la próxima vez.
    if (b.mapeo && typeof b.mapeo === 'object')
      await c.query('UPDATE pos.integracion SET mapeo = $1 WHERE id = $2', [JSON.stringify(b.mapeo).slice(0, 4000), integ.id]);
    return { ...o, desde: fechas[0], hasta: fechas.at(-1) };
  });
  res.status(201).json({ ok: true, ...out, cobros: await procesarListos(req, integ, out.desde, out.hasta) });
}));

// PedidosYa por archivo (decisión de Fer, 05/11/2026): el "orderDetails.csv" que exporta el portal (Partner Portal), una fila por
// pedido con sus importes y la lista de artículos en texto ("1 Chinchulines, 1 Mollejas"). La pantalla manda las filas tal
// cual, por nombre de columna; los importes vienen con coma decimal y punto de miles.
//   · Lo vendido es lo que cobra el local: el subtotal menos los descuentos y vales que financia el local (los que financia
//     PedidosYa no le cuestan nada). Es el total del ticket y el importe del pago.
//   · Venta = total parcial (opción B de Fer, 05/11/2026): el descuento y el vale que financia el local son un costo; lo que
//     financia PedidosYa no se registra.
//   · Lo que se liquida con PedidosYa va a su cuenta "a acreditar" por la venta menos lo cobrado en efectivo, con su neto
//     (el "Ingreso estimado" menos ese efectivo: negativo si el pedido fue en efectivo y el local le debe la comisión) y sus
//     costos desglosados (descuento del local, comisión, comisión por pago en línea, IVA de las comisiones, marketing, otros).
//     Al procesar el cobro del día los costos se asientan como egresos de "a acreditar": queda el neto, que es lo que va a
//     depositar, y el costo cae en el día y el local de la venta.
//   · Efectivo: lo cobra el local y entra en su efectivo a rendir.
//   · Entregado = venta cerrada; cancelado o rechazado = anulada; lo demás (en curso) no se importa todavía. El día en curso
//     no se importa: esos pedidos se dejan afuera y se avisa.
const sinTildes = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// Cada columna con su nombre en castellano y en inglés: el portal exporta en el idioma de la cuenta (SORELLE lo baja en inglés,
// con "20,000.00"; CORTAFUEGO en castellano, con "20.000,00").
const COLUMNAS_PEYA = {
  nro: ['nro de pedido', 'order id'], estado: ['estado del pedido', 'order status'], fecha: ['fecha del pedido', 'order received at'],
  entregado: ['entregado el', 'delivered at'], cancelado: ['cancelado el', 'cancelled at'], entrega: ['tipo de entrega', 'delivery type'],
  forma: ['forma de pago', 'payment type'], subtotal: ['total parcial', 'subtotal'], desc: ['descuento financiado por usted', 'discount funded by you'],
  vale: ['vale financiado por usted', 'voucher funded by you'], ingreso: ['ingreso estimado', 'estimated earnings'],
  efectivo: ['monto en efectivo ya cobrado por el local', 'cash amount already collected by you'],
  adeudado: ['monto adeudado a pedidosya', 'amount owed back to pedidosya'], articulos: ['articulos del pedido', 'order items'],
  comision: ['comision', 'commission'], comision_online: ['comision por pago en linea', 'online payment fee'], impuesto: ['impuesto', 'tax charge'],
  marketing: ['total de costes de marketing', 'marketing fees total'], tienda: ['id de tienda', 'store id'], local: ['nombre del local', 'restaurant name'],
  aceptado: ['aceptado en', 'aceptado el', 'aceptado a las', 'pedido aceptado el', 'accepted at'],
  motivo: ['motivo de rechazo', 'motivo de cancelacion', 'motivo de la cancelacion', 'cancellation reason'],
  responsable: ['responsable del rechazo', 'responsable de la cancelacion', 'responsable de cancelacion', 'cancelado por', 'cancellation owner'] };
// Quién canceló, en castellano (para el KPI de cancelaciones).
const RESPONSABLE_PEYA = [[/vendor|vendedor|local|restaur|tienda|socio|comercio/i, 'local'], [/customer|cliente/i, 'cliente'],
  [/platform|pedidosya|transport|rider|repartidor|logistic/i, 'pedidosya']];
const responsablePeYa = v => { const s = String(v ?? '').trim(); if (!s) return null; return (RESPONSABLE_PEYA.find(([re]) => re.test(s)) || [null, 'otro'])[1]; };
const MEDIO_CANCELACION = 'Cancelaciones · liquidación PedidosYa';
const OBLIGATORIAS_PEYA = ['nro', 'estado', 'fecha', 'forma', 'subtotal', 'ingreso', 'articulos'];
const MEDIO_COMISION_EFECTIVO = 'Pedidos en efectivo · liquidación PedidosYa';
// "1 Lomo a la crema de hongos [1 A punto, 1 Pure], 2 Coca": se corta en ", <número> " sólo fuera de los corchetes (el agregado
// elegido va adentro; antes del 16/11/2026 se cortaba también ahí y quedaban renglones como "Pure]").
function articulosPeYa(txt) {
  const s = String(txt || ''), partes = [];
  let nivel = 0, desde = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '[') nivel++;
    else if (s[i] === ']') nivel = Math.max(0, nivel - 1);
    else if (s[i] === ',' && nivel === 0 && /^,\s*\d+\s/.test(s.slice(i, i + 12))) { partes.push(s.slice(desde, i)); desde = i + 1; }
  }
  partes.push(s.slice(desde));
  return partes.map(x => x.trim()).filter(Boolean).map(x => {
    const m = x.match(/^(\d+)\s+(.+)$/);
    return m ? { cantidad: m[1], nombre: m[2].trim() } : { cantidad: '1', nombre: x };
  });
}
// Una cuenta del portal puede tener varias tiendas (SORELLE: bodegón, sushi y cafetería, en dos sedes) y el archivo las junta:
// cada pedido va al local de su "ID de tienda" (pos.integracion.tiendas). Las tiendas que el navegador asigna (b.tiendas:
// {id de tienda: integración}) quedan guardadas; un archivo de una sola tienda en un local sin tiendas se la queda solo.
async function importarPedidosYa(req, res) {
  const b = req.body, filas = b.pedidos;
  const integ = await integracion(pool, req, req.params.id);
  if (integ.sistema !== 'pedidosya') throw new ErrorUsuario('Este punto de venta no es PedidosYa.');
  if (!filas.length) throw new ErrorUsuario('El archivo no tiene pedidos.');
  if (filas.length > 20000) throw new ErrorUsuario('Demasiados pedidos: importá de a un mes.');
  // Las columnas se buscan por nombre, sin tildes ni mayúsculas (el portal puede cambiar el orden).
  const claves = Object.keys(filas[0] || {}), col = {};
  for (const [k, nombres] of Object.entries(COLUMNAS_PEYA)) col[k] = claves.find(c => nombres.includes(sinTildes(c)));
  // Si el portal en castellano les pone otro nombre: el motivo y el responsable de la cancelación, por lo que dicen.
  col.motivo ||= claves.find(c => /cancel/.test(sinTildes(c)) && /motiv|razon|reason/.test(sinTildes(c)));
  col.responsable ||= claves.find(c => /cancel/.test(sinTildes(c)) && /respons|owner|quien/.test(sinTildes(c)));
  col.aceptado ||= claves.find(c => /acept/.test(sinTildes(c)));
  const faltan = OBLIGATORIAS_PEYA.filter(k => !col[k]).map(k => `"${COLUMNAS_PEYA[k][0]}"`);
  if (faltan.length) throw new ErrorUsuario(`No es el archivo de pedidos de PedidosYa (orderDetails): faltan las columnas ${faltan.join(', ')}.`);
  const { rows: [hoyDb] } = await pool.query(`SELECT to_char(current_date, 'YYYY-MM-DD') AS d`);
  const tickets = [], omitidos = { hoy: 0, en_curso: 0 };
  // El separador decimal se deduce de los importes: con dos decimales detrás de un punto ("20,000.00") es punto; si no, coma.
  const muestras = filas.flatMap(f => ['subtotal', 'ingreso'].map(k => String(f[col[k]] ?? '').trim()));
  const decimal = muestras.some(v => /\d\.\d{2}$/.test(v)) && !muestras.some(v => /\d,\d{2}$/.test(v)) ? '.' : ',';
  const imp = (f, k, n) => col[k] ? importeArchivo(f[col[k]], decimal, `Pedido de la fila ${n}, ${col[k]}`) || '0' : '0';
  const resta = (...xs) => deCentavos(xs.slice(1).reduce((a, x) => a - centavos(x), centavos(xs[0])));
  filas.forEach((f, i) => {
    const n = i + 2, nro = String(f[col.nro] ?? '').trim();
    if (!nro) throw new ErrorUsuario(`Fila ${n}: falta el número de pedido.`);
    const estado = sinTildes(f[col.estado]);
    const anulado = /cancel|rechaz|reject/.test(estado);
    if (!anulado && !/entregad|delivered/.test(estado)) { omitidos.en_curso++; return; }
    // Un pedido que el local no confirmó y se canceló (SORELLE, 11/11/2026: "Unreachable") viene sin fecha de recepción:
    // toma la de la cancelación.
    const recibido = [col.fecha, col.cancelado, col.entregado].map(c => c && String(f[c] ?? '').trim()).find(Boolean);
    if (!recibido) throw new ErrorUsuario(`Fila ${n}: el pedido ${nro} no trae fecha.`);
    const abierto = fechaHoraArchivo(recibido, `Fila ${n}, fecha del pedido`);
    if (abierto.slice(0, 10) >= hoyDb.d) { omitidos.hoy++; return; }
    const cierre = [col.entregado, col.cancelado].map(c => c && String(f[c] ?? '').trim()).find(Boolean);
    const tienda = col.tienda ? String(f[col.tienda] ?? '').trim() : '', local = col.local ? String(f[col.local] ?? '').trim() : '';
    // Opción B de Fer: la venta es el total parcial; el descuento y el vale que financia el local son costos.
    const venta = imp(f, 'subtotal', n), descLocal = deCentavos(centavos(imp(f, 'desc', n)) + centavos(imp(f, 'vale', n)));
    const ingreso = imp(f, 'ingreso', n), forma = String(f[col.forma] ?? '').trim() || 'Sin forma de pago';
    const enEfectivo = /efectivo|cash/i.test(forma);
    // Lo que el local cobró en mano (pedidos en efectivo); el resto de la venta se liquida con PedidosYa, por su neto.
    const efectivo = !enEfectivo ? '0' : (col.efectivo && !esCero(imp(f, 'efectivo', n)) ? imp(f, 'efectivo', n) : resta(venta, descLocal));
    const importe = resta(venta, efectivo), neto = resta(ingreso, efectivo);
    // Los costos que informa PedidosYa; lo que no se explica con ellos (tarifa mínima, reembolsos, cargos al cliente, otros
    // cargos) va como "Otros cargos", así importe − costos = neto exacto.
    const costos = [
      ['descuento', 'Descuentos financiados por el local', descLocal],
      ['comision', 'Comisión PedidosYa', imp(f, 'comision', n)],
      ['comision', 'Comisión por pago en línea PedidosYa', imp(f, 'comision_online', n)],
      ['iva_credito', 'IVA de comisiones PedidosYa', imp(f, 'impuesto', n)],
      ['marketing', 'Marketing PedidosYa', imp(f, 'marketing', n)],
    ].filter(x => !esCero(x[2])).map(([gasto, concepto, importe]) => ({ gasto, concepto, importe }));
    const resto = resta(importe, neto, ...costos.map(x => x.importe));
    if (!esCero(resto)) costos.push({ gasto: 'comision', concepto: 'Otros cargos PedidosYa', importe: resto });
    const pagos = [];
    if (anulado) {
      // Un cancelado no es venta ni cobro, pero puede tener un cargo (el local no lo confirmó: comisión e IVA) o una compensación
      // (lo canceló el cliente con el pedido hecho): un pago en $0 con ese neto y sus costos, que se asientan al procesar el día.
      // En el archivo, el cargo viene como "Operational charges" y el IVA aparte; la comisión, si hubiera, también aparte.
      if (!esCero(ingreso)) {
        const cc = [['comision', 'Comisión por pedidos cancelados PedidosYa', imp(f, 'comision', n)],
                    ['iva_credito', 'IVA de comisiones PedidosYa', imp(f, 'impuesto', n)]]
          .filter(x => !esCero(x[2])).map(([gasto, concepto, importe]) => ({ gasto, concepto, importe }));
        const r = resta('0', ingreso, ...cc.map(x => x.importe));
        if (!esCero(r)) cc.push({ gasto: 'comision', concepto: r.startsWith('-') ? 'Compensación por pedidos cancelados PedidosYa' : 'Cargo por pedidos cancelados PedidosYa', importe: r });
        pagos.push({ codigo: MEDIO_CANCELACION, nombre: MEDIO_CANCELACION, importe: '0', neto: ingreso, costos: cc });
      }
    } else {
      if (enEfectivo) pagos.push({ codigo: forma, nombre: forma, importe: efectivo });
      if (!esCero(importe) || costos.length)
        pagos.push({ codigo: enEfectivo ? MEDIO_COMISION_EFECTIVO : forma, nombre: enEfectivo ? MEDIO_COMISION_EFECTIVO : forma, importe, neto, costos });
    }
    const aceptado = col.aceptado && String(f[col.aceptado] ?? '').trim();
    tickets.push({
      aceptado_en: aceptado ? fechaHoraArchivo(aceptado, `Fila ${n}, aceptado`) : null,
      cancelado_motivo: anulado && col.motivo ? String(f[col.motivo] ?? '').trim() || null : null,
      cancelado_por: anulado && col.responsable ? responsablePeYa(f[col.responsable]) : null,
      tienda, local, id: nro, abierto_en: abierto, cerrado_en: cierre ? fechaHoraArchivo(cierre, `Fila ${n}, cierre`) : abierto,
      estado: anulado ? 'anulado' : 'cerrado', total: venta,
      // PedidosYa es su propio tipo de venta, aparte del delivery propio del local (pedido de Fer, 07/11/2026), retire o no el cliente.
      tipo: 'pedidosya', mesa: null, mozo: null, personas: null,
      items: articulosPeYa(f[col.articulos]).map(a => ({ codigo: a.nombre, nombre: a.nombre, cantidad: a.cantidad, precio: null, importe: null })),
      pagos,
    });
  });
  if (!tickets.length) throw new ErrorUsuario(omitidos.hoy ? 'El archivo sólo trae pedidos de hoy: el día en curso no se importa.' : 'El archivo no tiene pedidos entregados ni cancelados.');
  // A qué local va cada tienda.
  const { rows: peyas } = await pool.query(`SELECT id, tiendas FROM pos.integracion WHERE sistema = 'pedidosya' AND activa`);
  const asignadas = Object.entries(b.tiendas && typeof b.tiendas === 'object' ? b.tiendas : {});
  for (const [t, destino] of asignadas)
    if (!peyas.some(x => x.id === destino)) throw new ErrorUsuario(`La tienda ${t} se asignó a un local que no vende por PedidosYa.`);
  const deTienda = new Map(peyas.flatMap(x => x.tiendas.map(t => [t, x.id])));
  for (const [t, destino] of asignadas) deTienda.set(String(t), destino);
  const enArchivo = [...new Set(tickets.map(t => t.tienda))];
  const sinTienda = enArchivo.filter(t => !deTienda.has(t));
  if (sinTienda.length === 1 && enArchivo.length === 1 && !(peyas.find(x => x.id === integ.id)?.tiendas || []).length) deTienda.set(sinTienda[0], integ.id);
  const faltanTiendas = enArchivo.filter(t => !deTienda.has(t));
  if (faltanTiendas.length) {
    const nombre = t => tickets.find(x => x.tienda === t).local || 'sin nombre';
    throw new ErrorUsuario(`El archivo trae tiendas que no están asignadas a ningún local: ${faltanTiendas.map(t => `${nombre(t)} (${t || 'sin ID'})`).join(', ')}. `
      + 'Elegí el local de cada una antes de importar.', 409);
  }
  const grupos = new Map();
  for (const t of tickets) { const d = deTienda.get(t.tienda); if (!grupos.has(d)) grupos.set(d, []); grupos.get(d).push(t); }
  const destinos = [];
  for (const id of grupos.keys()) {
    const x = await integracion(pool, req, id);
    exigirOperarEn(req, x.sede_id, x.sede);
    destinos.push(x);
  }
  const hechos = await enTransaccion(async c => {
    // Las tiendas nuevas quedan en su local (y salen de cualquier otro).
    for (const [t, d] of deTienda) if (enArchivo.includes(t) && t) {
      await c.query(`UPDATE pos.integracion SET tiendas = array_remove(tiendas, $1) WHERE sistema = 'pedidosya' AND id <> $2 AND $1 = ANY(tiendas)`, [t, d]);
      await c.query(`UPDATE pos.integracion SET tiendas = array_append(tiendas, $1) WHERE id = $2 AND NOT ($1 = ANY(tiendas))`, [t, d]);
    }
    // Los medios se asignan solos: el efectivo, al efectivo del local; el resto, a la cuenta de cobro de PedidosYa del local (la de
    // marca PedidosYa cuya cuenta "a acreditar" es de su sede) o, si no tiene, a la de los otros locales del mismo archivo (es la
    // misma cuenta del portal: la cafetería de SORELLE usa la del bodegón). Si no se puede decidir, quedan para asignar a mano.
    const { rows: cand } = await c.query(
      `SELECT cu.sede_id, mp.id FROM fin.medio_pago mp JOIN fin.procesador p ON p.id = mp.procesador_id JOIN fin.cuenta cu ON cu.id = p.cuenta_id
        WHERE p.marca = 'pedidosya' AND p.activo AND mp.activo AND mp.tipo_operacion = 'online' AND cu.sede_id = ANY($1::uuid[])`, [destinos.map(x => x.sede_id)]);
    const propios = x => cand.filter(k => k.sede_id === x.sede_id).map(k => k.id);
    const delArchivo = [...new Set(destinos.flatMap(x => { const p = propios(x); return p.length === 1 ? p : []; }))];
    const out = [];
    for (const x of destinos) {
      const ts = grupos.get(x.id), fechas = ts.map(t => t.abierto_en.slice(0, 10)).sort();
      // Con PedidosYa integrado al sistema de venta, los entregados desde esa fecha completan las ventas del sistema en lugar de
      // crear las suyas; los cancelados y lo anterior entran como siempre.
      const porPrincipal = x.en_principal_desde ? ts.filter(t => t.estado === 'cerrado' && t.abierto_en.slice(0, 10) >= x.en_principal_desde) : [];
      const o = await recibir(c, x, 'archivo', { archivo: texto(b.archivo), desde: fechas[0], hasta: fechas.at(-1), tickets: ts.filter(t => !porPrincipal.includes(t)) });
      if (porPrincipal.length) {
        const v = await vincularPedidos(c, req, x, porPrincipal, texto(b.archivo));
        o.principal = { emparejados: v.emparejados, ya: v.ya, pendientes: v.pendientes, dias: v.dias, dias_peya: v.dias_peya };
      }
      const p = propios(x), medio = p.length === 1 ? p[0] : p.length === 0 && delArchivo.length === 1 ? delArchivo[0] : null;
      await c.query(
        `WITH ef AS (SELECT id FROM fin.medio_pago WHERE tipo_operacion = 'efectivo' AND procesador_id IS NULL AND activo LIMIT 1)
         UPDATE pos.medio m SET medio_pago_id = CASE WHEN m.codigo_externo ~* 'efectivo|cash' AND m.codigo_externo <> $3 THEN (SELECT id FROM ef) ELSE $2::uuid END
          WHERE m.integracion_id = $1 AND m.medio_pago_id IS NULL`, [x.id, medio, MEDIO_COMISION_EFECTIVO]);
      out.push({ integ: x, ...o, desde: fechas[0], hasta: fechas.at(-1) });
    }
    return out;
  });
  // Los días sin observaciones se cobran solos, local por local.
  const cobros = puede(req.usuario, 'finanzas') ? { procesados: [], revisar: [] } : null;
  for (const hch of hechos) {
    const r = await procesarListos(req, hch.integ, hch.desde, hch.hasta);
    if (r) for (const k of ['procesados', 'revisar']) cobros[k].push(...r[k].map(d => ({ ...d, punto_venta: hch.integ.nombre })));
    // Los días del sistema principal que se completaron con los pedidos.
    if (hch.principal && hch.principal.dias.size) {
      const pr = await principalDe(pool, hch.integ), ds = [...hch.principal.dias].sort();
      const r2 = await procesarListos(req, pr, ds[0], ds.at(-1));
      if (r2) for (const k of ['procesados', 'revisar']) cobros[k].push(...r2[k].map(d => ({ ...d, punto_venta: pr.nombre })));
    }
  }
  const fechas = hechos.flatMap(x => [x.desde, x.hasta]).sort();
  const suma = k => hechos.reduce((t, x) => t + (x.principal ? x.principal[k] : 0), 0);
  res.status(201).json({ ok: true, nuevos: hechos.reduce((t, x) => t + x.nuevos, 0), repetidos: hechos.reduce((t, x) => t + x.repetidos, 0), completados: hechos.reduce((t, x) => t + (x.completados || 0), 0),
    desde: fechas[0], hasta: fechas.at(-1), omitidos, cobros,
    principal: hechos.some(x => x.principal) ? { emparejados: suma('emparejados'), ya: suma('ya'), pendientes: suma('pendientes') } : null,
    locales: hechos.map(x => ({ id: x.integ.id, nombre: x.integ.nombre, nuevos: x.nuevos, repetidos: x.repetidos, principal: x.principal
      ? { emparejados: x.principal.emparejados, ya: x.principal.ya, pendientes: x.principal.pendientes } : null })) });
}

// ── PedidosYa por el sistema principal (CORTAFUEGO desde el 17/11/2026) ─────────────────────
// Con PedidosYa integrado al sistema de venta, cada pedido entra ahí como delivery cobrado con un medio de PedidosYa ("Online
// Pedidos Ya"). Desde `en_principal_desde` el archivo de PedidosYa ya no crea ventas: cada pedido entregado se empareja con su venta
// del sistema principal y la completa (decisión de Fer, 20/11/2026: opción B y emparejamiento automático):
//   · la venta pasa al canal PedidosYa, con el número de pedido, la tienda y la aceptación;
//   · el total es el total parcial de PedidosYa (opción B: el descuento que financia el local es un costo; el sistema lo trae ya
//     restado), y lo que trajo el sistema queda en total_pos;
//   · el pago de PedidosYa toma el importe, el neto y los costos del pedido (lo que trajo queda en importe_pos); en un pedido en
//     efectivo, el sistema tiene el efectivo y se suma el renglón de la liquidación (comisión y descuento), como en el archivo.
// Pareja automática: venta cerrada del mismo local, delivery, abierta a menos de 20 minutos del pedido y con el total del sistema
// igual al total parcial menos lo que financia el local (o igual al total parcial); con un solo pago de PedidosYa (ninguno si el
// pedido es en efectivo). Se asigna del par más cercano en hora al más lejano. Lo que no encuentra pareja queda en
// pos.peya_pendiente: se vuelve a buscar al traer las ventas y se resuelve a mano en el paso 1 de Ingresos.
// Si el día ya estaba cobrado, lo que cambia (la diferencia de importe y los costos) se asienta en el mismo cobro, así anularlo
// revierte todo junto. Un pedido que ya estaba importado como venta de PedidosYa (antes de configurar la fecha) se saca, con su cobro.
const VENTANA_PEYA_SEG = 20 * 60;
const VENTAS_PEYA_SQL = `
  SELECT t.id, t.abierto_en, COALESCE(t.total_pos, t.total) AS total, to_char(t.dia, 'YYYY-MM-DD') AS dia,
         (SELECT COUNT(*)::int FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
            JOIN fin.procesador pr ON pr.id = mp.procesador_id WHERE p.ticket_id = t.id AND NOT p.anulado AND pr.marca = 'pedidosya') AS pagos_peya
    FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
   WHERE t.integracion_id = $1 AND t.estado = 'cerrado' AND t.pedido_peya IS NULL AND t.tipo IN ('delivery', 'pedidosya')`;
// Una venta que se cobró "sin pedido" (peya_omitido) sigue siendo candidata: si el pedido aparece después, se empareja (Fer, 21/12/2026).
async function principalDe(c, peya) {
  const { rows: [p] } = await c.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.sede_id = $1 AND i.sistema <> 'pedidosya' AND i.activa`, [peya.sede_id]);
  if (!p) throw new ErrorUsuario(`${peya.nombre}: el local no tiene su sistema de venta principal.`);
  return p;
}
const descuentoPeya = p => (p.pagos.find(x => x.costos) || { costos: [] }).costos.filter(k => k.gasto === 'descuento')
  .reduce((s, k) => s + centavos(k.importe), 0n);
const pagoLiquidacion = p => p.pagos.find(x => x.costos || x.neto != null);
const enEfectivoPeya = p => p.pagos.some(x => x.codigo === MEDIO_COMISION_EFECTIVO);
// Un pedido entregado que PedidosYa todavía no liquidó viene sin forma de pago ni ingreso estimado: con esos datos todo el total
// sería costo. No se empareja ni se crea su venta hasta volver a importar el archivo (Fer, 21/12/2026: dos pedidos del 20/12 a la
// noche, en el archivo bajado el 21 a la mañana).
const sinLiquidarPeya = p => !p.pagos.length || p.pagos.every(x => x.codigo === 'Sin forma de pago' && !centavos(x.neto ?? '0'));

// Lo que cambió en un pago ya cobrado se asienta en su cobro: la diferencia de importe y los costos (con signo = -1, al revés: sacar
// un pago de un cobro).
async function asentarEnCobro(c, { cobroId, cuentaId, dia, nombre, nro, delta, costos, signo = 1 }) {
  const mov = (tipo, imp, concepto, gasto) => {
    const sale = imp < 0n, abs = deCentavos(sale ? -imp : imp);
    return c.query(`INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto, pos_cobro_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [dia, cuentaId, tipo, sale ? 0 : abs, sale ? abs : 0, concepto, gasto, cobroId]);
  };
  const quien = signo < 0 ? `sale del cobro el pedido ${nro}` : `pedido ${nro} completado con PedidosYa`;
  const d = BigInt(signo) * delta;
  if (d !== 0n) await mov('cobro', d, `Cobros ${nombre} ${dia} · ${quien}`, null);
  for (const k of costos || []) {
    const v = BigInt(signo) * centavos(k.importe);   // un costo positivo sale de la cuenta
    if (v !== 0n) await mov(v > 0n ? 'egreso' : 'ingreso', -v, `${k.concepto} · ${nombre} ${dia} (${quien})`, k.gasto);
  }
}
function exigirPagoLibre(p, que) {
  if (p.acreditado_linea_id || p.lote_id || p.resuelto_movimiento_id || p.medio_cambio_mov_id)
    throw new ErrorUsuario(`${que}: su cobro ya está acreditado, en una liquidación o corregido a mano; deshacelo antes.`);
}

// Completa la venta `ticketId` del sistema principal con el pedido `p` (formato de la importación de PedidosYa).
async function aplicarPedido(c, req, peya, pr, p, ticketId) {
  const { rows: [t] } = await c.query(
    `SELECT t.id, t.pedido_peya, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, t.estado FROM pos.ticket t
      WHERE t.id = $1::uuid AND t.integracion_id = $2 FOR UPDATE`, [ticketId, pr.id]);
  if (!t) throw new ErrorUsuario('Esa venta no es del sistema de venta de este local.');
  if (t.estado !== 'cerrado') throw new ErrorUsuario('Esa venta está anulada.');
  if (t.pedido_peya) throw new ErrorUsuario(`La venta ${t.id_externo} ya es el pedido ${t.pedido_peya} de PedidosYa.`);
  if (sinLiquidarPeya(p)) throw new ErrorUsuario(`El pedido ${p.id} vino sin forma de pago ni ingreso estimado (PedidosYa todavía no lo había liquidado): volvé a importar el archivo de ese día.`);
  const finanzas = puede(req.usuario, 'finanzas');
  // El pedido importado antes como venta de PedidosYa: se saca (con su cobro, si lo tenía) para no contarlo dos veces.
  const { rows: [previo] } = await c.query(
    `SELECT t.id, to_char(t.dia, 'YYYY-MM-DD') AS dia FROM pos.ticket t WHERE t.integracion_id = $1 AND t.id_externo = $2 FOR UPDATE`, [peya.id, p.id]);
  if (previo) {
    const { rows: pagos } = await c.query(
      `SELECT p.*, m.cuenta_id FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id WHERE p.ticket_id = $1 FOR UPDATE OF p`, [previo.id]);
    for (const x of pagos.filter(x => x.cobro_id && !x.anulado)) {
      exigirPagoLibre(x, `El pedido ${p.id}, ya importado como venta de PedidosYa`);
      if (!finanzas) throw new ErrorUsuario(`El pedido ${p.id} ya estaba importado y cobrado: lo empareja alguien de finanzas.`, 403);
      await asentarEnCobro(c, { cobroId: x.cobro_id, cuentaId: x.cuenta_id, dia: previo.dia, nombre: peya.nombre, nro: p.id,
                                delta: centavos(x.importe), costos: x.costos, signo: -1 });
    }
    await c.query('DELETE FROM pos.ticket WHERE id = $1', [previo.id]);
  }
  const { rows: pagos } = await c.query(
    `SELECT p.*, m.cuenta_id, pr.marca FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id
       LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
      WHERE p.ticket_id = $1 AND NOT p.anulado FOR UPDATE OF p`, [t.id]);
  const dePeya = pagos.filter(x => x.marca === 'pedidosya'), liq = pagoLiquidacion(p);
  if (dePeya.length > 1) throw new ErrorUsuario(`La venta ${t.id_externo} tiene ${dePeya.length} pagos de PedidosYa: dejá uno solo en el sistema de venta.`);
  if (liq && dePeya.length === 1) {
    const x = dePeya[0];
    if (x.cobro_id) {
      exigirPagoLibre(x, `La venta ${t.id_externo}`);
      if (!finanzas) throw new ErrorUsuario(`La venta ${t.id_externo} ya está cobrada: la empareja alguien de finanzas.`, 403);
      await asentarEnCobro(c, { cobroId: x.cobro_id, cuentaId: x.cuenta_id, dia: t.dia, nombre: pr.nombre, nro: p.id,
                                delta: centavos(liq.importe) - centavos(x.importe), costos: liq.costos });
    }
    await c.query(`UPDATE pos.ticket_pago SET importe_pos = COALESCE(importe_pos, importe), importe = $2, neto = $3, costos = $4 WHERE id = $1`,
      [x.id, liq.importe, liq.neto ?? null, liq.costos ? JSON.stringify(liq.costos) : null]);
  } else if (liq) {
    // Sin pago de PedidosYa en el sistema: un pedido en efectivo (el sistema tiene el efectivo). Se suma el renglón de la
    // liquidación, con el medio de PedidosYa del local; queda pendiente de cobrar con el día.
    if (!enEfectivoPeya(p)) throw new ErrorUsuario(`La venta ${t.id_externo} no está cobrada con PedidosYa en el sistema de venta y el pedido ${p.id} no es en efectivo.`);
    const { rows: [mp] } = await c.query(
      `SELECT mp.id FROM fin.medio_pago mp JOIN fin.procesador x ON x.id = mp.procesador_id JOIN fin.cuenta cu ON cu.id = x.cuenta_id
        WHERE x.marca = 'pedidosya' AND x.activo AND mp.activo AND mp.tipo_operacion = 'online' AND cu.sede_id = $1 LIMIT 1`, [pr.sede_id]);
    const { rows: [m] } = await c.query(
      `INSERT INTO pos.medio (integracion_id, codigo_externo, nombre, medio_pago_id) VALUES ($1, $2, $2, $3)
       ON CONFLICT (integracion_id, codigo_externo) DO UPDATE SET medio_pago_id = COALESCE(pos.medio.medio_pago_id, EXCLUDED.medio_pago_id) RETURNING id`,
      [pr.id, MEDIO_COMISION_EFECTIVO, mp ? mp.id : null]);
    await c.query('INSERT INTO pos.ticket_pago (ticket_id, medio_id, importe, anulado, neto, costos) VALUES ($1,$2,$3,false,$4,$5)',
      [t.id, m.id, liq.importe, liq.neto ?? null, liq.costos ? JSON.stringify(liq.costos) : null]);
  }
  await c.query(
    `UPDATE pos.ticket SET pedido_peya = $2, peya_omitido = false, total_pos = COALESCE(total_pos, total), total = $3, tipo = 'pedidosya', tienda = $4, aceptado_en = $5::timestamptz
      WHERE id = $1`, [t.id, p.id, p.total, p.tienda || null, p.aceptado_en || null]);
  await c.query('DELETE FROM pos.peya_pendiente WHERE integracion_id = $1 AND nro = $2', [peya.id, p.id]);
  return { dia: t.dia, dia_previo: previo ? previo.dia : null };
}

// Empareja los pedidos entregados de un PedidosYa con las ventas de su sistema principal. Los que no encuentran pareja quedan
// pendientes. Devuelve lo hecho y los días tocados (para cobrarlos).
async function vincularPedidos(c, req, peya, pedidos, archivo = null) {
  const out = { emparejados: 0, ya: 0, pendientes: 0, dias: new Set(), dias_peya: new Set() };
  if (!pedidos.length) return out;
  const pr = await principalDe(c, peya);
  const { rows: ya } = await c.query(`SELECT pedido_peya FROM pos.ticket WHERE integracion_id = $1 AND pedido_peya = ANY($2::text[])`,
    [pr.id, pedidos.map(p => p.id)]);
  const yaSet = new Set(ya.map(x => x.pedido_peya));
  await c.query('DELETE FROM pos.peya_pendiente WHERE integracion_id = $1 AND nro = ANY($2::text[])', [peya.id, [...yaSet]]);
  const libres = pedidos.filter(p => !yaSet.has(p.id) && !sinLiquidarPeya(p));
  out.ya = pedidos.length - pedidos.filter(p => !yaSet.has(p.id)).length;
  // Los que vinieron sin liquidar quedan pendientes con lo que trajeron, hasta volver a importar el archivo.
  for (const p of pedidos.filter(p => !yaSet.has(p.id) && sinLiquidarPeya(p))) {
    await c.query(
      `INSERT INTO pos.peya_pendiente (integracion_id, nro, dia, abierto_en, total, datos, archivo)
       VALUES ($1, $2, $3::date, $4::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires', $5, $6, $7)
       ON CONFLICT (integracion_id, nro) DO UPDATE SET datos = EXCLUDED.datos, total = EXCLUDED.total, abierto_en = EXCLUDED.abierto_en, dia = EXCLUDED.dia`,
      [peya.id, p.id, p.abierto_en.slice(0, 10), p.abierto_en, p.total, JSON.stringify(p), archivo]);
    out.pendientes++; out.sin_liquidar = (out.sin_liquidar || 0) + 1;
  }
  if (libres.length) {
    const dias = libres.map(p => p.abierto_en.slice(0, 10)).sort();
    const { rows: pares } = await c.query(
      `WITH v AS (${VENTAS_PEYA_SQL} AND t.abierto_en IS NOT NULL AND t.dia BETWEEN $2::date - 1 AND $3::date + 1),
            p AS (SELECT * FROM jsonb_to_recordset($4::jsonb) AS x(nro text, abierto timestamp, total numeric, sin_desc numeric, efectivo boolean))
       SELECT p.nro, v.id AS ticket_id, abs(extract(epoch FROM v.abierto_en - (p.abierto AT TIME ZONE 'America/Argentina/Buenos_Aires')))::int AS seg
         FROM p JOIN v ON abs(extract(epoch FROM v.abierto_en - (p.abierto AT TIME ZONE 'America/Argentina/Buenos_Aires'))) <= $5
                      AND v.total IN (p.total, p.sin_desc) AND v.pagos_peya = CASE WHEN p.efectivo THEN 0 ELSE 1 END
        ORDER BY seg, p.nro`,
      [pr.id, dias[0], dias.at(-1), JSON.stringify(libres.map(p => ({ nro: p.id, abierto: p.abierto_en, total: p.total,
        sin_desc: deCentavos(centavos(p.total) - descuentoPeya(p)), efectivo: enEfectivoPeya(p) }))), VENTANA_PEYA_SEG]);
    const usadoP = new Set(), usadoT = new Set(), dePedido = new Map(libres.map(p => [p.id, p]));
    for (const x of pares) {
      if (usadoP.has(x.nro) || usadoT.has(x.ticket_id)) continue;
      usadoP.add(x.nro); usadoT.add(x.ticket_id);
      const r = await aplicarPedido(c, req, peya, pr, dePedido.get(x.nro), x.ticket_id);
      out.emparejados++; out.dias.add(r.dia); if (r.dia_previo) out.dias_peya.add(r.dia_previo);
    }
    // Segundo intento (pedido de Fer, 03/12/2026: el 02/12 tres pedidos de CORTAFUEGO no se emparejaron porque Fudo aplicó otro
    // descuento que PedidosYa: $3.000 contra $4.004,30, $1.000 contra $1.627,44, $2.000 contra $3.672,07). Si la venta del sistema está
    // entre el total del pedido menos el descuento del local y el total, y es la única posible de los dos lados en la ventana, se
    // empareja igual. La venta queda por el total del pedido (opción B) y lo de Fudo en `total_pos`, como siempre.
    const resto = libres.filter(p => !usadoP.has(p.id));
    if (resto.length) {
      const { rows: cand } = await c.query(
        `WITH v AS (${VENTAS_PEYA_SQL} AND t.abierto_en IS NOT NULL AND t.dia BETWEEN $2::date - 1 AND $3::date + 1),
              p AS (SELECT * FROM jsonb_to_recordset($4::jsonb) AS x(nro text, abierto timestamp, total numeric, sin_desc numeric, efectivo boolean))
         SELECT p.nro, v.id AS ticket_id, abs(extract(epoch FROM v.abierto_en - (p.abierto AT TIME ZONE 'America/Argentina/Buenos_Aires')))::int AS seg
           FROM p JOIN v ON abs(extract(epoch FROM v.abierto_en - (p.abierto AT TIME ZONE 'America/Argentina/Buenos_Aires'))) <= $5
                        AND v.total BETWEEN p.sin_desc AND p.total AND v.pagos_peya = CASE WHEN p.efectivo THEN 0 ELSE 1 END
          WHERE p.sin_desc < p.total AND v.id <> ALL($6::uuid[])
          ORDER BY seg, p.nro`,
        [pr.id, dias[0], dias.at(-1), JSON.stringify(resto.map(p => ({ nro: p.id, abierto: p.abierto_en, total: p.total,
          sin_desc: deCentavos(centavos(p.total) - descuentoPeya(p)), efectivo: enEfectivoPeya(p) }))), VENTANA_PEYA_SEG, [...usadoT]]);
      // Por descarte (Fer, 21/12/2026: el 20/12 un pedido de $30.000 podía ser la venta de $24.000 o la de $29.000, y el otro sólo la
      // de $29.000; ninguno era único y quedaron los dos sin emparejar): un pedido con una sola venta posible, o una venta con un solo
      // pedido posible, se empareja, se sacan los dos y se vuelve a mirar lo que queda.
      let quedan = cand.slice();
      for (;;) {
        const nP = new Map(), nT = new Map();
        for (const x of quedan) { nP.set(x.nro, (nP.get(x.nro) || 0) + 1); nT.set(x.ticket_id, (nT.get(x.ticket_id) || 0) + 1); }
        const x = quedan.find(x => nP.get(x.nro) === 1 || nT.get(x.ticket_id) === 1);
        if (!x) break;
        usadoP.add(x.nro); usadoT.add(x.ticket_id);
        quedan = quedan.filter(y => y.nro !== x.nro && y.ticket_id !== x.ticket_id);
        const r = await aplicarPedido(c, req, peya, pr, dePedido.get(x.nro), x.ticket_id);
        out.emparejados++; out.otro_descuento = (out.otro_descuento || 0) + 1; out.dias.add(r.dia); if (r.dia_previo) out.dias_peya.add(r.dia_previo);
      }
    }
    // Sin pareja: si ya estaba importado como venta de PedidosYa (antes de la integración, o cargado sólo en PedidosYa), queda así.
    const sinPareja = libres.filter(p => !usadoP.has(p.id));
    const { rows: propias } = await c.query('SELECT id_externo FROM pos.ticket WHERE integracion_id = $1 AND id_externo = ANY($2::text[])',
      [peya.id, sinPareja.map(p => p.id)]);
    const yaPropia = new Set(propias.map(x => x.id_externo));
    out.propias = yaPropia.size;
    for (const p of sinPareja.filter(p => !yaPropia.has(p.id))) {
      await c.query(
        `INSERT INTO pos.peya_pendiente (integracion_id, nro, dia, abierto_en, total, datos, archivo)
         VALUES ($1, $2, $3::date, $4::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires', $5, $6, $7)
         ON CONFLICT (integracion_id, nro) DO UPDATE SET datos = EXCLUDED.datos, total = EXCLUDED.total, abierto_en = EXCLUDED.abierto_en, dia = EXCLUDED.dia`,
        [peya.id, p.id, p.abierto_en.slice(0, 10), p.abierto_en, p.total, JSON.stringify(p), archivo]);
      out.pendientes++;
    }
  }
  return out;
}
// Al traer las ventas del sistema principal se vuelven a buscar los pedidos pendientes de su local.
async function reintentarPendientes(c, req, principal) {
  const { rows: [peya] } = await c.query(
    `SELECT i.*, s.nombre AS sede FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.sede_id = $1 AND i.sistema = 'pedidosya' AND i.activa AND i.en_principal_desde IS NOT NULL`, [principal.sede_id]);
  if (!peya) return null;
  const { rows } = await c.query('SELECT datos FROM pos.peya_pendiente WHERE integracion_id = $1', [peya.id]);
  return rows.length ? { ...await vincularPedidos(c, req, peya, rows.map(x => x.datos)), peya } : null;
}
// Cobra los días que tocó un emparejamiento (los de las dos puntas) que hayan quedado listos.
async function cobrarDiasPeya(req, peya, pr, r) {
  if (!r) return;
  const rango = s => { const d = [...s].sort(); return d.length ? [d[0], d.at(-1)] : null; };
  const a = rango(r.dias), b = rango(r.dias_peya);
  if (a) await procesarListos(req, pr, a[0], a[1]);
  if (b) await procesarListos(req, peya, b[0], b[1]);
}

// Lo que falta resolver de un local: pedidos sin su venta y ventas cobradas con PedidosYa sin su pedido, con las ventas que pueden
// ser de cada pedido (mismo día o el de al lado, sin pedido), las más cercanas en hora primero.
r.get('/pos/peya/pendientes', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const { rows: peyas } = await pool.query(
    `SELECT i.id, i.nombre, i.sede_id, to_char(i.en_principal_desde, 'YYYY-MM-DD') AS desde,
            (SELECT p.id FROM pos.integracion p WHERE p.sede_id = i.sede_id AND p.sistema <> 'pedidosya' AND p.activa) AS principal_id
       FROM pos.integracion i WHERE i.sistema = 'pedidosya' AND i.activa AND i.en_principal_desde IS NOT NULL
        AND ($1::uuid[] IS NULL OR i.sede_id = ANY($1))`, [sedesPos(req)]);
  const out = [];
  for (const x of peyas) {
    if (!x.principal_id) continue;
    const [{ rows: pedidos }, { rows: ventas }] = await Promise.all([
      pool.query(
        `SELECT pp.id, pp.nro, to_char(pp.dia, 'YYYY-MM-DD') AS dia, pp.abierto_en, pp.total::text, pp.datos->>'tienda' AS tienda,
                -- Vino sin liquidar (sin forma de pago ni ingreso): espera el archivo de nuevo (sinLiquidarPeya).
                NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pp.datos->'pagos') x
                             WHERE x->>'codigo' <> 'Sin forma de pago' OR COALESCE((x->>'neto')::numeric, 0) <> 0) AS sin_liquidar,
                (SELECT COALESCE(json_agg(json_build_object('id', v.id, 'nro', v.id_externo, 'abierto_en', v.abierto_en, 'total', v.total::text,
                                                            'pagos_peya', v.pagos_peya) ORDER BY abs(extract(epoch FROM v.abierto_en - pp.abierto_en))), '[]')
                   FROM (SELECT v.*, t.id_externo FROM (${VENTAS_PEYA_SQL.replace('$1', '$2')}) v JOIN pos.ticket t ON t.id = v.id) v
                  WHERE v.dia::date BETWEEN pp.dia - 1 AND pp.dia + 1) AS candidatas
           FROM pos.peya_pendiente pp WHERE pp.integracion_id = $1 ORDER BY pp.abierto_en`, [x.id, x.principal_id]),
      pool.query(
        `SELECT t.id, t.id_externo AS nro, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.abierto_en, t.total::text,
                -- El pedido de PedidosYa cancelado que puede ser esta venta (misma hora con 20 min de margen, mismo total): la prueba
                -- de que la venta no va a cobrarse.
                (SELECT json_build_object('nro', c.id_externo, 'abierto_en', c.abierto_en, 'total', c.total::text, 'por', c.cancelado_por, 'motivo', c.cancelado_motivo)
                   FROM pos.ticket c WHERE c.integracion_id = $3 AND c.estado = 'anulado' AND c.total = COALESCE(t.total_pos, t.total)
                    AND abs(extract(epoch FROM c.abierto_en - t.abierto_en)) <= ${VENTANA_PEYA_SEG}
                  ORDER BY abs(extract(epoch FROM c.abierto_en - t.abierto_en)) LIMIT 1) AS cancelado,
                -- El pago de PedidosYa sin cobrar, para cambiarle el medio si el cliente pagó de otra forma.
                (SELECT json_build_object('id', p.id, 'importe', p.importe::text, 'medio', m.nombre)
                   FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                   JOIN fin.procesador pr ON pr.id = mp.procesador_id
                  WHERE p.ticket_id = t.id AND NOT p.anulado AND p.cobro_id IS NULL AND pr.marca = 'pedidosya' LIMIT 1) AS pago
           FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
          WHERE t.integracion_id = $1 AND t.estado = 'cerrado' AND t.pedido_peya IS NULL AND NOT t.peya_omitido AND t.dia >= $2::date
            AND EXISTS (SELECT 1 FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                          JOIN fin.procesador pr ON pr.id = mp.procesador_id WHERE p.ticket_id = t.id AND NOT p.anulado AND pr.marca = 'pedidosya')
          ORDER BY t.abierto_en`, [x.principal_id, x.desde, x.id]),
    ]);
    out.push({ ...x, pedidos, ventas });
  }
  res.json({ ok: true, locales: out });
}));
async function pendientePeya(c, req, id) {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const { rows: [pp] } = await c.query('SELECT * FROM pos.peya_pendiente WHERE id = $1::uuid FOR UPDATE', [id]);
  if (!pp) throw new ErrorUsuario('Ese pedido ya no está pendiente.', 404);
  return { pp, peya: await integracion(c, req, pp.integracion_id) };
}
// Emparejar a mano: con cualquier venta del local sin pedido (si los importes no coinciden, el día lo muestra como diferencia).
r.post('/pos/peya/pendientes/:id/emparejar', h(async (req, res) => {
  let ctx;
  const r1 = await enTransaccion(async c => {
    const { pp, peya } = await pendientePeya(c, req, req.params.id);
    const pr = await principalDe(c, peya);
    const x = await aplicarPedido(c, req, peya, pr, pp.datos, texto(req.body.ticket_id, { campo: 'la venta', requerido: true }));
    ctx = { peya, pr };
    return { dias: new Set([x.dia]), dias_peya: new Set(x.dia_previo ? [x.dia_previo] : []) };
  });
  await cobrarDiasPeya(req, ctx.peya, ctx.pr, r1);
  res.status(201).json({ ok: true });
}));
// Un pedido que no está en el sistema de venta (se cargó sólo en PedidosYa): se crea su venta de PedidosYa, como antes de la integración.
r.post('/pos/peya/pendientes/:id/venta-propia', h(async (req, res) => {
  let ctx;
  await enTransaccion(async c => {
    const { pp, peya } = await pendientePeya(c, req, req.params.id);
    if (sinLiquidarPeya(pp.datos)) throw new ErrorUsuario(`El pedido ${pp.nro} vino sin forma de pago ni ingreso estimado (PedidosYa todavía no lo había liquidado): volvé a importar el archivo de ese día.`);
    const o = await recibir(c, peya, 'archivo', { archivo: pp.archivo, tickets: [pp.datos] });
    if (!o.nuevos) throw new ErrorUsuario(`El pedido ${pp.nro} ya está importado como venta de PedidosYa.`);
    await c.query('DELETE FROM pos.peya_pendiente WHERE id = $1', [pp.id]);
    ctx = { peya, dia: pp.datos.abierto_en.slice(0, 10) };
  });
  await procesarListos(req, ctx.peya, ctx.dia, ctx.dia);
  res.status(201).json({ ok: true });
}));
// Una venta cobrada con PedidosYa en el sistema cuyo pedido no está en el archivo: se cobra igual, por lo que dice el sistema.
r.post('/pos/peya/ventas/:id/sin-pedido', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const { rows: [t] } = await pool.query(
    `UPDATE pos.ticket SET peya_omitido = true WHERE id = $1::uuid AND pedido_peya IS NULL RETURNING integracion_id, to_char(dia, 'YYYY-MM-DD') AS dia`, [req.params.id]);
  if (!t) throw new ErrorUsuario('Esa venta ya tiene su pedido.', 404);
  const integ = await integracion(pool, req, t.integracion_id);
  await procesarListos(req, integ, t.dia, t.dia);
  res.status(201).json({ ok: true });
}));
// Anular desde ClauLogic una venta que el sistema de venta tiene cerrada (pedido de Fer, 21/11/2026: no depender del punto de venta).
// El caso: cobrada con PedidosYa en el sistema y el pedido cancelado en PedidosYa. Volver a traer las ventas no la toca. Sólo si
// ni su cobro ni su consumo están procesados: la venta deja de sumar y el día se cobra sin ella.
r.post('/pos/ventas/:id/anular', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  const t = await enTransaccion(async c => {
    const { rows: [t] } = await c.query(
      `SELECT t.id, t.integracion_id, t.id_externo, t.estado, to_char(t.dia, 'YYYY-MM-DD') AS dia FROM pos.ticket t
         JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida' WHERE t.id = $1::uuid FOR UPDATE OF t`, [req.params.id]);
    if (!t) throw new ErrorUsuario('No se encontró esa venta.', 404);
    await integracion(c, req, t.integracion_id);
    if (t.estado !== 'cerrado') throw new ErrorUsuario(`La venta #${t.id_externo} ya está anulada.`);
    const { rows: [u] } = await c.query(
      `SELECT bool_or(p.cobro_id IS NOT NULL) AS cobrada, (SELECT bool_or(i.consumo_id IS NOT NULL) FROM pos.ticket_item i WHERE i.ticket_id = $1) AS consumida
         FROM pos.ticket_pago p WHERE p.ticket_id = $1`, [t.id]);
    if (u.cobrada) throw new ErrorUsuario(`La venta #${t.id_externo} ya está cobrada: anulá primero el cobro del día.`);
    if (u.consumida) throw new ErrorUsuario(`El consumo de la venta #${t.id_externo} ya está procesado: no se puede anular desde acá.`);
    await c.query(`UPDATE pos.ticket SET estado = 'anulado', anulada_por = $2, anulada_en = now(), anulada_motivo = $3 WHERE id = $1`,
      [t.id, req.usuario.usuario, motivo]);
    return t;
  });
  const integ = await integracion(pool, req, t.integracion_id);
  const r1 = await procesarListos(req, integ, t.dia, t.dia);
  res.status(201).json({ ok: true, cobrados: r1 ? r1.procesados.length : 0 });
}));
// Deshacer: vuelve a cerrada, como la trae el sistema de venta (si su día ya está cobrado, queda con un pago pendiente de cobrar).
r.delete('/pos/ventas/:id/anular', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const { rows: [t] } = await pool.query('SELECT integracion_id FROM pos.ticket WHERE id = $1::uuid AND anulada_por IS NOT NULL', [req.params.id]);
  if (!t) throw new ErrorUsuario('Esa venta no está anulada desde ClauLogic.', 404);
  await integracion(pool, req, t.integracion_id);
  await pool.query(`UPDATE pos.ticket SET estado = 'cerrado', anulada_por = NULL, anulada_en = NULL, anulada_motivo = NULL WHERE id = $1::uuid`, [req.params.id]);
  res.json({ ok: true });
}));
// Cambiar el medio de un pago todavía sin cobrar (pedido de Fer, 21/11/2026): la venta se cargó con un medio y se cobró con otro
// (p. ej., "Online Pedidos Ya" y el cliente pagó en efectivo). No hay plata que mover: el día se cobra con el medio nuevo. El
// original queda en medio_original_id; volver a traer las ventas no lo pisa. Ya cobrado, el cambio es el de Conciliación.
const MEDIOS_CAMBIO_SQL = `
  SELECT m.id, m.nombre, mp.tipo_operacion, pr.nombre AS procesador, pr.marca
    FROM pos.medio m JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
   WHERE m.integracion_id = $1 AND m.cuenta_id IS NOT NULL AND m.id <> $2 AND mp.activo AND m.codigo_externo <> '${MEDIO_COMISION_EFECTIVO}'`;
async function pagoSinCobrar(c, req, id) {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Es de finanzas.', 403);
  const { rows: [p] } = await c.query(
    `SELECT p.id, p.medio_id, p.medio_original_id, p.medio_cambio_mov_id, p.cobro_id, p.anulado, m.nombre AS medio,
            t.id_externo, t.estado, t.integracion_id, to_char(t.dia, 'YYYY-MM-DD') AS dia, i.sistema
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id WHERE p.id = $1::uuid FOR UPDATE OF p`, [id]);
  if (!p) throw new ErrorUsuario('No se encontró ese pago.', 404);
  const integ = await integracion(c, req, p.integracion_id);
  if (p.anulado || p.estado !== 'cerrado') throw new ErrorUsuario(`El pago de la venta #${p.id_externo} está anulado.`);
  if (p.cobro_id) throw new ErrorUsuario(`La venta #${p.id_externo} ya está cobrada: el medio se cambia desde Conciliación.`);
  if (p.sistema === 'pedidosya') throw new ErrorUsuario('Los pagos de una venta de PedidosYa no cambian de medio: los liquida PedidosYa.');
  return { p, integ };
}
r.get('/pos/ventas/pagos/:id/medios', h(async (req, res) => {
  const { p } = await pagoSinCobrar(pool, req, req.params.id);
  const { rows } = await pool.query(`${MEDIOS_CAMBIO_SQL} ORDER BY mp.tipo_operacion = 'efectivo' DESC, pr.nombre NULLS FIRST, m.nombre`,
    [p.integracion_id, p.medio_id]);
  res.json({ ok: true, medios: rows });
}));
r.post('/pos/ventas/pagos/:id/medio', h(async (req, res) => {
  const medioId = texto(req.body.medio_id, { campo: 'el medio de pago', requerido: true });
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  const out = await enTransaccion(async c => {
    const { p, integ } = await pagoSinCobrar(c, req, req.params.id);
    if (p.medio_original_id) throw new ErrorUsuario(`Al pago de la venta #${p.id_externo} ya se le cambió el medio: deshacé el cambio primero.`);
    const { rows: [n] } = await c.query(`${MEDIOS_CAMBIO_SQL} AND m.id = $3::uuid`, [p.integracion_id, p.medio_id, medioId]);
    if (!n) throw new ErrorUsuario('Ese medio no es del sistema de venta de la venta, o no tiene su medio de pago y su cuenta.');
    // liquida_el y neto los informa el procesador del medio anterior: con otro medio no valen.
    await c.query(
      `UPDATE pos.ticket_pago SET medio_original_id = medio_id, medio_id = $2, medio_cambio_motivo = $3, medio_cambio_por = $4,
              medio_cambio_en = now(), liquida_el = NULL, neto = NULL WHERE id = $1`, [p.id, n.id, motivo, req.usuario.usuario]);
    return { p, integ, n };
  });
  const r1 = await procesarListos(req, out.integ, out.p.dia, out.p.dia);
  res.status(201).json({ ok: true, venta: out.p.id_externo, medio: out.n.nombre, cobrados: r1 ? r1.procesados.length : 0 });
}));
// Deshacer el cambio antes de cobrar: vuelve al medio con que vino del sistema de venta.
r.delete('/pos/ventas/pagos/:id/medio', h(async (req, res) => {
  await enTransaccion(async c => {
    const { p } = await pagoSinCobrar(c, req, req.params.id);
    if (!p.medio_original_id || p.medio_cambio_mov_id) throw new ErrorUsuario('A ese pago no se le cambió el medio antes de cobrar.');
    await c.query(`UPDATE pos.ticket_pago SET medio_id = medio_original_id, medio_original_id = NULL, medio_cambio_motivo = NULL,
                          medio_cambio_por = NULL, medio_cambio_en = NULL WHERE id = $1`, [p.id]);
  });
  res.json({ ok: true });
}));

// ── Importaciones ────────────────────────────────────────────────────────────────────────────
const RESUMEN = `
  (SELECT COUNT(*)::int FROM pos.ticket t WHERE t.importacion_id = im.id) AS tickets,
  (SELECT COUNT(*)::int FROM pos.ticket t WHERE t.importacion_id = im.id AND t.estado = 'anulado') AS anulados,
  (SELECT trim_scale(COALESCE(SUM(p.importe), 0))::text FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
     WHERE t.importacion_id = im.id AND t.estado = 'cerrado' AND NOT p.anulado) AS cobrado,
  (SELECT trim_scale(COALESCE(SUM(COALESCE(i.importe, i.cantidad * i.precio)), 0)::numeric(16,2))::text FROM pos.ticket_item i JOIN pos.ticket t ON t.id = i.ticket_id
     WHERE t.importacion_id = im.id AND t.estado = 'cerrado' AND NOT i.anulado) AS vendido,
  (SELECT COUNT(*)::int FROM pos.ticket_item i JOIN pos.ticket t ON t.id = i.ticket_id
     WHERE t.importacion_id = im.id AND t.estado = 'cerrado' AND NOT i.anulado AND i.consumo_id IS NULL) AS renglones_pendientes,
  (SELECT COUNT(*)::int FROM pos.ticket_item i JOIN pos.ticket t ON t.id = i.ticket_id JOIN pos.articulo a ON a.id = i.articulo_id
     WHERE t.importacion_id = im.id AND t.estado = 'cerrado' AND NOT i.anulado AND i.consumo_id IS NULL
       AND a.plato_id IS NULL AND NOT a.sin_consumo) AS renglones_sin_receta,
  (SELECT COUNT(*)::int FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
     WHERE t.importacion_id = im.id AND (t.estado = 'cerrado' OR p.costos IS NOT NULL) AND NOT p.anulado AND p.cobro_id IS NULL) AS pagos_pendientes,
  (SELECT COUNT(*)::int FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
     WHERE t.importacion_id = im.id AND (t.estado = 'cerrado' OR p.costos IS NOT NULL) AND NOT p.anulado AND p.cobro_id IS NULL AND m.cuenta_id IS NULL) AS pagos_sin_cuenta`;

r.get('/pos/importaciones', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT im.id, im.integracion_id, i.nombre AS integracion, s.nombre AS sede, im.origen, im.archivo, im.desde, im.hasta,
            im.tickets_nuevos, im.tickets_repetidos, im.estado, im.creado_por, im.creado_en, ${RESUMEN}
       FROM pos.importacion im JOIN pos.integracion i ON i.id = im.integracion_id JOIN org.sede s ON s.id = i.sede_id
      WHERE ($1::uuid[] IS NULL OR i.sede_id = ANY($1)) AND ($2::uuid IS NULL OR im.integracion_id = $2)
      ORDER BY im.creado_en DESC LIMIT 200`, [sedesPos(req), texto(req.query.integracion)]);
  res.json({ ok: true, importaciones: rows });
}));

async function importacion(c, req, id, bloquear = false) {
  const { rows: [im] } = await c.query(
    `SELECT im.*, i.nombre AS integracion, i.sede_id, s.nombre AS sede, i.almacen_id, i.ubicacion_id
       FROM pos.importacion im JOIN pos.integracion i ON i.id = im.integracion_id JOIN org.sede s ON s.id = i.sede_id
      WHERE im.id = $1::uuid ${bloquear ? 'FOR UPDATE OF im' : ''}`, [id]);
  if (!im) throw new ErrorUsuario('No existe esa importación.', 404);
  if (!accede(req, im.sede_id)) throw new ErrorUsuario('No tenés acceso a esa sede.', 403);
  return im;
}

r.get('/pos/importaciones/:id', h(async (req, res) => {
  const im = await importacion(pool, req, req.params.id);
  const [{ rows: [res_] }, art, med, cons] = await Promise.all([
    pool.query(`SELECT ${RESUMEN} FROM pos.importacion im WHERE im.id = $1`, [im.id]),
    pool.query(`SELECT a.id, a.nombre, a.codigo_externo, a.plato_id, pl.nombre AS plato, a.sin_consumo,
                       trim_scale(SUM(i.cantidad))::text AS cantidad, bool_or(i.consumo_id IS NULL) AS pendiente
                  FROM pos.ticket_item i JOIN pos.ticket t ON t.id = i.ticket_id JOIN pos.articulo a ON a.id = i.articulo_id
                  LEFT JOIN logic.plato pl ON pl.id = a.plato_id
                 WHERE t.importacion_id = $1 AND t.estado = 'cerrado' AND NOT i.anulado
                 GROUP BY a.id, pl.nombre ORDER BY SUM(i.cantidad) DESC`, [im.id]),
    pool.query(`SELECT m.id, m.nombre, m.cuenta_id, cu.nombre AS cuenta, trim_scale(SUM(p.importe))::text AS importe,
                       bool_or(p.cobro_id IS NULL) AS pendiente
                  FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
                  LEFT JOIN fin.cuenta cu ON cu.id = m.cuenta_id
                 WHERE t.importacion_id = $1 AND t.estado = 'cerrado' AND NOT p.anulado
                 GROUP BY m.id, cu.nombre ORDER BY SUM(p.importe) DESC`, [im.id]),
    pool.query(`SELECT 'consumo' AS tipo, c.id, c.creado_en, c.creado_por, c.estado, c.renglones AS cantidad FROM pos.consumo c WHERE c.importacion_id = $1
                UNION ALL
                SELECT 'cobro', c.id, c.creado_en, c.creado_por, c.estado, c.pagos FROM pos.cobro c WHERE c.importacion_id = $1
                ORDER BY creado_en`, [im.id]),
  ]);
  res.json({ ok: true, importacion: { ...im, ...res_, articulos: art.rows, medios: med.rows, procesos: cons.rows,
    puede: { consumo: ['admin', 'encargado', 'operador'].includes(rolEn(req.usuario, im.sede_id)), cobros: puede(req.usuario, 'finanzas'),
             anular: ['admin', 'encargado'].includes(rolEn(req.usuario, im.sede_id)) } } });
}));

r.get('/pos/importaciones/:id/tickets', h(async (req, res) => {
  const im = await importacion(pool, req, req.params.id);
  const { rows } = await pool.query(
    `SELECT t.id, t.id_externo, t.cerrado_en, t.estado, t.total::text, t.tipo, t.mesa, t.mozo, t.personas,
            COALESCE((SELECT json_agg(json_build_object('articulo', a.nombre, 'cantidad', trim_scale(i.cantidad)::text,
                       'importe', i.importe::text, 'anulado', i.anulado) ORDER BY a.nombre)
                        FROM pos.ticket_item i JOIN pos.articulo a ON a.id = i.articulo_id WHERE i.ticket_id = t.id), '[]') AS items,
            COALESCE((SELECT json_agg(json_build_object('medio', m.nombre, 'importe', p.importe::text, 'anulado', p.anulado))
                        FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id WHERE p.ticket_id = t.id), '[]') AS pagos
       FROM pos.ticket t WHERE t.importacion_id = $1 ORDER BY t.cerrado_en LIMIT 2000`, [im.id]);
  res.json({ ok: true, tickets: rows });
}));

// ── Ventas: el tablero (sólo lectura) ────────────────────────────────────────────────────────
// Lo vendido por punto de venta y período (día de apertura), sobre los tickets guardados: totales, cobros por
// medio de pago, por día, por hora y por tipo, y el detalle de cada venta. Cada medio se agrupa por su medio de
// pago global (procesador + tipo); el que todavía no tiene uno asignado, por su nombre en el sistema.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function filtroVentas(req) {
  const desde = fecha(req.query.desde, { campo: 'Desde', requerido: true }), hasta = fecha(req.query.hasta, { campo: 'Hasta', requerido: true });
  if (hasta < desde) throw new ErrorUsuario('El período termina antes de empezar.');
  if ((new Date(hasta) - new Date(desde)) / 864e5 > 366) throw new ErrorUsuario('El período puede ser de hasta un año.');
  const integ = texto(req.query.integracion);
  if (integ && !UUID.test(integ)) throw new ErrorUsuario('Punto de venta inválido.');
  // Un medio de pago global (su id), un medio del sistema todavía sin asignar ('m:' + su id), una marca ('marca:mercadopago',
  // 'marca:efectivo') o una marca con su tipo de operación ('mt:mercadopago:qr'): el tablero agrupa por marca y abre por tipo.
  const medio = texto(req.query.medio);
  if (medio && !UUID.test(medio.replace(/^m:/, '')) && !/^(marca:[a-z0-9]+|mt:[a-z0-9]+:[a-z]+)$/.test(medio)) throw new ErrorUsuario('Medio de pago inválido.');
  // Para ir abriendo el detalle desde los gráficos: el tipo de venta y la hora de apertura.
  const tipo = texto(req.query.tipo), hora = req.query.hora == null || req.query.hora === '' ? null : Number(req.query.hora);
  if (hora != null && !(Number.isInteger(hora) && hora >= 0 && hora <= 23)) throw new ErrorUsuario('Hora inválida.');
  return [sedesPos(req), integ, desde, hasta, medio, tipo, hora, texto(req.query.mozo)];
}
// La hora de apertura (la del cierre si el POS no trae apertura), en la hora de la cocina.
const HORA_SQL = `extract(hour FROM COALESCE(abierto_en, cerrado_en) AT TIME ZONE 'America/Argentina/Buenos_Aires')::int`;
// Los tickets del filtro ($1 sedes, $2 punto de venta, $3 desde, $4 hasta, $5 medio, $6 tipo, $7 hora, $8 mozo),
// sólo de importaciones vigentes.
const VENTAS_CTE = `
  WITH t AS (
    SELECT t.*, i.nombre AS punto_venta, i.sede_id,
           COALESCE(t.total, (SELECT SUM(COALESCE(it.importe, it.cantidad * it.precio)) FROM pos.ticket_item it
                               WHERE it.ticket_id = t.id AND NOT it.anulado), 0) AS vendido
      FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
      JOIN pos.integracion i ON i.id = t.integracion_id
     WHERE ($1::uuid[] IS NULL OR i.sede_id = ANY($1)) AND ($2::uuid IS NULL OR t.integracion_id = $2)
       AND t.dia BETWEEN $3::date AND $4::date
       AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id
                                         LEFT JOIN fin.medio_pago fmp ON fmp.id = m.medio_pago_id LEFT JOIN fin.procesador fpr ON fpr.id = fmp.procesador_id
                                         WHERE p.ticket_id = t.id AND NOT p.anulado
                                           AND $5 IN (COALESCE(m.medio_pago_id::text, 'm:' || m.id),
                                                      'marca:' || COALESCE(fpr.marca, fmp.tipo_operacion),
                                                      'mt:' || COALESCE(fpr.marca, fmp.tipo_operacion) || ':' || fmp.tipo_operacion)))
       AND ($6::text IS NULL OR COALESCE(t.tipo, 'sin dato') = $6)
       AND ($7::int IS NULL OR extract(hour FROM COALESCE(t.abierto_en, t.cerrado_en) AT TIME ZONE 'America/Argentina/Buenos_Aires')::int = $7)
       AND ($8::text IS NULL OR COALESCE(t.mozo, 'sin mozo') = $8))`;
const CLAVE_MEDIO = `COALESCE(m.medio_pago_id::text, 'm:' || m.id)`;

r.get('/pos/ventas/resumen', h(async (req, res) => {
  const f = filtroVentas(req);
  const q = (sql, params = f) => pool.query(VENTAS_CTE + sql, params).then(r => r.rows);
  // El período anterior de la misma duración, corrido en semanas enteras: cada día se compara con el mismo día de la semana
  // (pedido de Fer, 07/11/2026: un martes no se compara con un sábado). Ayer, contra el mismo día de la semana anterior; un
  // mes de 31 días, contra los 31 días que empiezan cinco semanas antes.
  const largo = Math.round((new Date(f[3]) - new Date(f[2])) / 864e5) + 1, corre = Math.ceil(largo / 7) * 7;
  const corrido = (d, n) => new Date(new Date(d + 'T12:00:00Z').getTime() - n * 864e5).toISOString().slice(0, 10);
  const ant = [f[0], f[1], corrido(f[2], corre), corrido(f[3], corre), ...f.slice(4)];
  const TOTALES = `SELECT count(*) FILTER (WHERE estado = 'cerrado')::int AS ventas, count(*) FILTER (WHERE estado = 'anulado')::int AS anuladas,
              COALESCE(SUM(vendido) FILTER (WHERE estado = 'cerrado'), 0)::numeric(16,2)::text AS vendido,
              COALESCE(SUM(personas) FILTER (WHERE estado = 'cerrado'), 0)::int AS personas,
              -- El promedio por cubierto, sólo sobre las ventas que traen cubiertos (el salón): lo de para llevar y
              -- delivery no tiene personas y lo inflaría.
              COALESCE(SUM(vendido) FILTER (WHERE estado = 'cerrado' AND personas > 0), 0)::numeric(16,2)::text AS vendido_con_personas,
              count(*) FILTER (WHERE estado = 'cerrado' AND personas > 0)::int AS ventas_con_personas,
              COALESCE((SELECT SUM(p.importe) FROM pos.ticket_pago p JOIN t ON t.id = p.ticket_id
                         WHERE t.estado = 'cerrado' AND NOT p.anulado), 0)::numeric(16,2)::text AS cobrado,
              COALESCE(SUM(vendido) FILTER (WHERE estado = 'anulado'), 0)::numeric(16,2)::text AS vendido_anuladas
         FROM t`;
  const DIAS = `SELECT to_char(dia, 'YYYY-MM-DD') AS dia, count(*)::int AS ventas, SUM(vendido)::numeric(16,2)::text AS vendido,
                       COALESCE(SUM(personas) FILTER (WHERE personas > 0), 0)::int AS personas,
                       COALESCE(SUM(vendido) FILTER (WHERE personas > 0), 0)::numeric(16,2)::text AS vendido_con_personas
                  FROM t WHERE estado = 'cerrado' GROUP BY dia ORDER BY dia`;
  // Lo más vendido (top 10, por importe y por cantidad): los artículos de cada venta (Fudo) y, de los sistemas que no los traen
  // por venta (Maxirest), el informe de artículos del día, sólo sin filtros de medio, tipo, hora o mozo (ese informe no se puede
  // abrir así).
  // Cada artículo lleva su clase (comida, bebida u otro: pos.clase_articulo, por el rubro del sistema o el nombre) y se devuelven
  // los 50 primeros de todo y los 50 de cada clase, para que la pantalla filtre y muestre de a 10 sin volver a pedir (pedido de
  // Fer, 16/11/2026).
  const TOP = (orden, having = '') => `, x AS (
         SELECT a.nombre, t.sede_id, pos.clase_articulo(a.nombre, a.rubro) AS clase,
                SUM(i.cantidad) AS cant, SUM(COALESCE(i.importe, i.cantidad * i.precio, 0)) AS venta
           FROM t JOIN pos.ticket_item i ON i.ticket_id = t.id AND NOT i.anulado JOIN pos.articulo a ON a.id = i.articulo_id
          WHERE t.estado = 'cerrado' GROUP BY a.nombre, a.rubro, t.sede_id
         UNION ALL
         SELECT ad.nombre, ig.sede_id, pos.clase_articulo(ad.nombre, ad.rubro), SUM(ad.unidades), SUM(ad.venta)
           FROM pos.articulo_dia ad JOIN pos.integracion ig ON ig.id = ad.integracion_id
          WHERE ($1::uuid[] IS NULL OR ig.sede_id = ANY($1)) AND ($2::uuid IS NULL OR ad.integracion_id = $2) AND ad.dia BETWEEN $3::date AND $4::date
            AND $5::text IS NULL AND $6::text IS NULL AND $7::int IS NULL AND $8::text IS NULL
          GROUP BY ad.nombre, ad.rubro, ig.sede_id),
       g AS (
         SELECT MIN(x.nombre) AS nombre, SUM(x.cant) AS cant, SUM(x.venta) AS venta, string_agg(DISTINCT s.nombre, ', ') AS locales,
                (array_agg(x.clase ORDER BY x.venta DESC NULLS LAST))[1] AS clase
           FROM x JOIN org.sede s ON s.id = x.sede_id
          GROUP BY upper(btrim(x.nombre)) ${having}),
       r AS (
         SELECT g.*, row_number() OVER (ORDER BY ${orden} DESC NULLS LAST, nombre) AS rt,
                row_number() OVER (PARTITION BY clase ORDER BY ${orden} DESC NULLS LAST, nombre) AS rc
           FROM g)
       SELECT nombre, trim_scale(cant)::text AS unidades, venta::numeric(16,2)::text AS vendido, locales, clase
         FROM r WHERE rt <= 50 OR rc <= 50 ORDER BY ${orden} DESC NULLS LAST, nombre`;
  // Con `mes=1` (este mes) el acumulado del gráfico por día se compara con el mes calendario anterior entero, día del mes
  // contra día del mes (pedido de Fer, 08/11/2026); las cifras siguen contra el período anterior corrido en semanas.
  let mesAnt = null;
  if (req.query.mes === '1') {
    const d = new Date(f[2].slice(0, 8) + '01T12:00:00Z'); d.setUTCDate(0);
    const hasta = d.toISOString().slice(0, 10);
    mesAnt = [f[0], f[1], hasta.slice(0, 8) + '01', hasta, ...f.slice(4)];
  }
  // PedidosYa: recibidos, aceptados, entregados y cancelados, con el importe cancelado, quién canceló, el motivo y el cargo o la
  // compensación de los cancelados (pedido de Fer, 13/11/2026). Un entregado se aceptó aunque se haya importado sin la hora.
  // Ventas de PedidosYa (pedido de Fer, 16/11/2026: más foco en lo vendido que en las cancelaciones): lo vendido y el ticket
  // promedio de los entregados, lo que cuesta vender ahí (comisiones, pago en línea, IVA, marketing y descuentos del local que el
  // archivo trae por pedido: pos.ticket_pago.costos; la publicidad y las percepciones llegan con la liquidación semanal y no están),
  // por día, por store (la tienda de cada pedido, exacta) y lo más pedido: los artículos del archivo por nombre sin el agregado
  // entre corchetes, con unidades y en cuántos pedidos aparecen (PedidosYa no da el precio de cada artículo).
  const PEYA = `, c AS (SELECT t.*, (SELECT SUM(-p.neto) FROM pos.ticket_pago p WHERE p.ticket_id = t.id AND NOT p.anulado AND p.costos IS NOT NULL) AS cargo,
                               (SELECT SUM((e->>'importe')::numeric) FROM pos.ticket_pago p, jsonb_array_elements(p.costos) e
                                 WHERE p.ticket_id = t.id AND NOT p.anulado AND t.estado = 'cerrado') AS costo,
                               CASE WHEN t.estado = 'cerrado' THEN ${RECLAMO_SQL} END AS reclamo
                          FROM t WHERE t.tipo = 'pedidosya')
    SELECT count(*)::int AS recibidos, count(*) FILTER (WHERE estado = 'cerrado' OR aceptado_en IS NOT NULL)::int AS aceptados,
           count(*) FILTER (WHERE estado = 'cerrado')::int AS entregados, count(*) FILTER (WHERE estado = 'anulado')::int AS cancelados,
           COALESCE(SUM(vendido) FILTER (WHERE estado = 'cerrado'), 0)::numeric(16,2)::text AS vendido,
           COALESCE(SUM(costo), 0)::numeric(16,2)::text AS costo,
           COALESCE((SELECT json_agg(x ORDER BY x.vendido DESC) FROM (
             SELECT COALESCE(co.nombre, c.punto_venta) AS clave, count(*)::int AS pedidos, SUM(c.vendido)::numeric(16,2)::text AS vendido
               FROM c LEFT JOIN org.comercio co ON co.sede_id = c.sede_id AND c.tienda = ANY(co.tiendas)
              WHERE c.estado = 'cerrado' GROUP BY 1) x), '[]') AS por_store,
           COALESCE((SELECT json_agg(x ORDER BY x.unidades::numeric DESC, x.nombre) FROM (
             SELECT MIN(btrim(split_part(a.nombre, '[', 1))) AS nombre, trim_scale(SUM(i.cantidad))::text AS unidades,
                    count(DISTINCT c.id)::int AS pedidos, string_agg(DISTINCT COALESCE(co.nombre, c.punto_venta), ', ') AS stores
               FROM c JOIN pos.ticket_item i ON i.ticket_id = c.id AND NOT i.anulado JOIN pos.articulo a ON a.id = i.articulo_id
               LEFT JOIN org.comercio co ON co.sede_id = c.sede_id AND c.tienda = ANY(co.tiendas)
              WHERE c.estado = 'cerrado' AND a.nombre !~ '^[^\\[]*\\]$'
              GROUP BY upper(btrim(split_part(a.nombre, '[', 1))) ORDER BY SUM(i.cantidad) DESC LIMIT 50) x), '[]') AS articulos,
           COALESCE(SUM(vendido) FILTER (WHERE estado = 'anulado'), 0)::numeric(16,2)::text AS importe_cancelado,
           count(*) FILTER (WHERE reclamo > 0)::int AS reclamos, COALESCE(SUM(reclamo), 0)::numeric(16,2)::text AS importe_reclamos,
           COALESCE(SUM(cargo) FILTER (WHERE estado = 'anulado'), 0)::numeric(16,2)::text AS cargo_cancelados,
           COALESCE((SELECT json_agg(x ORDER BY x.pedidos DESC) FROM (
             SELECT COALESCE(cancelado_por, 'sin dato') AS clave, count(*)::int AS pedidos, SUM(vendido)::numeric(16,2)::text AS importe,
                    COALESCE(SUM(cargo), 0)::numeric(16,2)::text AS cargo
               FROM c WHERE estado = 'anulado' GROUP BY 1) x), '[]') AS por_responsable,
           COALESCE((SELECT json_agg(x ORDER BY x.pedidos DESC) FROM (
             SELECT COALESCE(cancelado_motivo, 'sin dato') AS clave, count(*)::int AS pedidos, SUM(vendido)::numeric(16,2)::text AS importe
               FROM c WHERE estado = 'anulado' GROUP BY 1) x), '[]') AS por_motivo,
           COALESCE((SELECT json_agg(x ORDER BY x.dia) FROM (
             SELECT to_char(dia, 'YYYY-MM-DD') AS dia, count(*)::int AS recibidos, count(*) FILTER (WHERE estado = 'anulado')::int AS cancelados,
                    count(*) FILTER (WHERE estado = 'cerrado')::int AS entregados,
                    COALESCE(SUM(vendido) FILTER (WHERE estado = 'cerrado'), 0)::numeric(16,2)::text AS vendido,
                    COALESCE(SUM(vendido) FILTER (WHERE estado = 'anulado'), 0)::numeric(16,2)::text AS importe_cancelado
               FROM c GROUP BY dia) x), '[]') AS dias,
           -- Los pedidos cancelados uno por uno, con la revisión (pedido de Fer, 17/11/2026: el indicador va al frente).
           COALESCE((SELECT json_agg(x ORDER BY x.dia DESC, x.hora) FROM (
             SELECT c.id, c.id_externo AS numero, to_char(c.dia, 'YYYY-MM-DD') AS dia,
                    to_char(COALESCE(c.abierto_en, c.cerrado_en) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora,
                    COALESCE(co.nombre, c.punto_venta) AS store, c.estado = 'anulado' AS cancelado, c.cancelado_por, c.cancelado_motivo,
                    c.vendido::numeric(16,2)::text AS importe, CASE WHEN c.estado = 'anulado' THEN c.cargo END::numeric(16,2)::text AS cargo,
                    c.reclamo::numeric(16,2)::text AS reclamo, rv.motivo AS motivo_local, rv.nota, rv.revisado_por
               FROM c LEFT JOIN org.comercio co ON co.sede_id = c.sede_id AND c.tienda = ANY(co.tiendas)
               LEFT JOIN pos.cancelacion_revision rv ON rv.ticket_id = c.id
              WHERE c.estado = 'anulado' OR c.reclamo > 0 LIMIT 200) x), '[]') AS cancelados_lista
      FROM c`;
  const [[tot], [totAnt], diasAnt, medios, dias, horas, tipos, puntos, mozos, comercios, top, topCant, diasMesAnt, [peya], [peyaAnt]] = await Promise.all([
    q(TOTALES), q(TOTALES, ant), q(DIAS, ant),
    // Con el filtro de un medio, los demás medios de esas mismas ventas también aparecen (pagos mixtos).
    q(`SELECT ${CLAVE_MEDIO} AS clave, mp.tipo_operacion, pr.nombre AS procesador, pr.marca, m.medio_pago_id IS NULL AS sin_asignar,
              string_agg(DISTINCT m.nombre, ', ') AS nombres, SUM(p.importe)::numeric(16,2)::text AS importe,
              count(*)::int AS pagos, count(DISTINCT t.id)::int AS ventas
         FROM t JOIN pos.ticket_pago p ON p.ticket_id = t.id AND NOT p.anulado JOIN pos.medio m ON m.id = p.medio_id
         LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
        WHERE t.estado = 'cerrado'
        GROUP BY 1, 2, 3, 4, 5 ORDER BY SUM(p.importe) DESC`),
    q(DIAS),
    q(`SELECT ${HORA_SQL} AS hora,
              count(*)::int AS ventas, SUM(vendido)::numeric(16,2)::text AS vendido
         FROM t WHERE estado = 'cerrado' GROUP BY 1 ORDER BY 1`),
    q(`SELECT COALESCE(tipo, 'sin dato') AS tipo, count(*)::int AS ventas, SUM(vendido)::numeric(16,2)::text AS vendido,
              COALESCE(SUM(personas) FILTER (WHERE personas > 0), 0)::int AS personas,
              COALESCE(SUM(vendido) FILTER (WHERE personas > 0), 0)::numeric(16,2)::text AS vendido_con_personas
         FROM t WHERE estado = 'cerrado' GROUP BY 1 ORDER BY SUM(vendido) DESC`),
    q(`SELECT integracion_id AS id, punto_venta AS nombre, sede_id, count(*)::int AS ventas, SUM(vendido)::numeric(16,2)::text AS vendido
         FROM t WHERE estado = 'cerrado' GROUP BY 1, 2, 3 ORDER BY SUM(vendido) DESC`),
    q(`SELECT COALESCE(mozo, 'sin mozo') AS mozo, count(*)::int AS ventas, SUM(vendido)::numeric(16,2)::text AS vendido,
              COALESCE(SUM(personas) FILTER (WHERE personas > 0), 0)::int AS personas
         FROM t WHERE estado = 'cerrado' GROUP BY 1 ORDER BY SUM(vendido) DESC`),
    // Los comercios de los locales del filtro (org.comercio): los pedidos de sus tiendas enteros y el resto (salón, delivery
    // propio) por el peso del día de cada comercio, según los artículos vendidos. Estimado: no se sabe venta por venta.
    q(`, co AS (SELECT c.id, c.nombre, c.sede_id, c.tiendas FROM org.comercio c WHERE c.activo AND c.sede_id IN (SELECT sede_id FROM t)),
          w AS (SELECT co.id, co.nombre, co.sede_id, t.vendido,
                       CASE WHEN EXISTS (SELECT 1 FROM co c2 WHERE c2.sede_id = t.sede_id AND t.tienda = ANY (c2.tiendas))
                            THEN CASE WHEN t.tienda = ANY (co.tiendas) THEN 1 ELSE 0 END
                            ELSE COALESCE(pd.peso, 0) END::numeric AS peso
                  FROM t JOIN co ON co.sede_id = t.sede_id
                  LEFT JOIN pos.comercio_peso_dia pd ON pd.integracion_id = t.integracion_id AND pd.dia = t.dia AND pd.comercio_id = co.id
                 WHERE t.estado = 'cerrado')
       SELECT id, nombre, sede_id, ROUND(SUM(peso))::int AS ventas, SUM(vendido * peso)::numeric(16,2)::text AS vendido
         FROM w GROUP BY 1, 2, 3 ORDER BY SUM(vendido * peso) DESC`),
    q(TOP('venta')),
    // Por cantidad, sin lo que no factura (el cubierto en $0 encabezaba la lista; pedido de Fer, 08/11/2026).
    q(TOP('cant', 'HAVING SUM(x.venta) > 0')),
    mesAnt ? q(DIAS, mesAnt) : null,
    q(PEYA), q(PEYA, ant),
  ]);
  res.json({ ok: true, totales: tot, medios, dias, horas, tipos, puntos, mozos, comercios, top, top_cantidad: topCant,
    pedidosya: peya.recibidos || peyaAnt.recibidos ? { ...peya, anterior: peyaAnt, umbral: UMBRAL_CANCELACION } : null,
    anterior: { desde: ant[2], hasta: ant[3], totales: totAnt, dias: diasAnt },
    mes_anterior: mesAnt && { desde: mesAnt[2], hasta: mesAnt[3], dias: diasMesAnt } });
}));

r.get('/pos/ventas', h(async (req, res) => {
  const f = filtroVentas(req);
  const { rows } = await pool.query(VENTAS_CTE + `
    SELECT t.id, t.id_externo, t.punto_venta, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.abierto_en, t.cerrado_en, t.estado,
           t.vendido::numeric(16,2)::text AS total, t.tipo, t.mesa, t.mozo, t.personas,
           COALESCE((SELECT json_agg(json_build_object('clave', ${CLAVE_MEDIO}, 'medio', m.nombre, 'procesador', pr.nombre, 'marca', pr.marca,
                                                       'tipo_operacion', mp.tipo_operacion, 'importe', p.importe::text) ORDER BY p.importe DESC)
                       FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id
                       LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
                      WHERE p.ticket_id = t.id AND NOT p.anulado), '[]') AS pagos
      FROM t ORDER BY COALESCE(t.abierto_en, t.cerrado_en) DESC LIMIT 1001`, f);
  res.json({ ok: true, ventas: rows.slice(0, 1000), recortado: rows.length > 1000 });
}));

r.get('/pos/ventas/:id', h(async (req, res) => {
  if (!UUID.test(req.params.id)) throw new ErrorUsuario('No existe esa venta.', 404);
  const { rows: [t] } = await pool.query(
    `SELECT t.id, t.id_externo, t.integracion_id, i.nombre AS punto_venta, i.sede_id, to_char(t.dia, 'YYYY-MM-DD') AS dia,
            t.abierto_en, t.cerrado_en, t.estado, t.total::text, t.tipo, t.mesa, t.mozo, t.personas, im.estado AS importacion
       FROM pos.ticket t JOIN pos.integracion i ON i.id = t.integracion_id JOIN pos.importacion im ON im.id = t.importacion_id
      WHERE t.id = $1`, [req.params.id]);
  if (!t) throw new ErrorUsuario('No existe esa venta.', 404);
  if (!accede(req, t.sede_id)) throw new ErrorUsuario('No tenés acceso a esa sede.', 403);
  const [items, pagos] = await Promise.all([
    pool.query(`SELECT a.nombre AS articulo, a.codigo_externo, trim_scale(i.cantidad)::text AS cantidad,
                       COALESCE(i.importe, i.cantidad * i.precio)::numeric(16,2)::text AS importe, i.anulado
                  FROM pos.ticket_item i JOIN pos.articulo a ON a.id = i.articulo_id WHERE i.ticket_id = $1 ORDER BY a.nombre`, [t.id]),
    pool.query(`SELECT m.nombre AS medio, pr.nombre AS procesador, pr.marca, mp.tipo_operacion, p.importe::text, p.anulado,
                       p.cobro_id IS NOT NULL AS procesado, cu.nombre AS cuenta,
                       (SELECT mo.nombre FROM pos.medio mo WHERE mo.id = p.medio_original_id) AS medio_original
                  FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id
                  LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
                  LEFT JOIN fin.cuenta cu ON cu.id = m.cuenta_id
                 WHERE p.ticket_id = $1 ORDER BY p.importe DESC`, [t.id]),
  ]);
  res.json({ ok: true, venta: { ...t, items: items.rows, pagos: pagos.rows } });
}));

// ── Consumo teórico ──────────────────────────────────────────────────────────────────────────
// Lo vendido con receta, por ingrediente, descontado del almacén del local por FEFO (sin lotes
// vencidos). Lo que no alcanza queda en negativo (decisión de Fer): un perecedero, en el último
// lote conocido de ese producto; uno no perecedero, sin lote, en la ubicación de la integración.
// Un movimiento por producto y lote, no por ticket: el detalle está en los tickets.
r.post('/pos/importaciones/:id/consumo', h(async (req, res) => {
  const out = await enTransaccion(async c => {
    const im = await importacion(c, req, req.params.id, true);
    exigirOperarEn(req, im.sede_id, im.sede);
    if (im.estado !== 'recibida') throw new ErrorUsuario('La importación está anulada.');
    const { rows: items } = await c.query(
      `SELECT i.id, a.plato_id FROM pos.ticket_item i JOIN pos.ticket t ON t.id = i.ticket_id JOIN pos.articulo a ON a.id = i.articulo_id
        WHERE t.importacion_id = $1 AND t.estado = 'cerrado' AND NOT i.anulado AND i.consumo_id IS NULL
          AND (a.plato_id IS NOT NULL OR a.sin_consumo)
        FOR UPDATE OF i`, [im.id]);
    if (!items.length) throw new ErrorUsuario('No hay nada para procesar: lo vendido ya se descontó o le falta la receta.');
    const ids = items.map(x => x.id);
    const { rows: necesidad } = await c.query(
      `SELECT pi.producto_id, p.nombre, p.perecedero, p.unidad_base,
              SUM(i.cantidad * pi.cantidad_base / (1 - pi.merma_pct / 100))::numeric(16,4)::text AS necesario
         FROM pos.ticket_item i JOIN pos.articulo a ON a.id = i.articulo_id
         JOIN logic.plato_item pi ON pi.plato_id = a.plato_id JOIN logic.producto p ON p.id = pi.producto_id
        WHERE i.id = ANY($1::uuid[]) AND NOT a.sin_consumo
        GROUP BY pi.producto_id, p.nombre, p.perecedero, p.unidad_base ORDER BY pi.producto_id`, [ids]);
    for (const n of necesidad) await c.query('SELECT logic.bloquear_stock($1)', [n.producto_id]);
    const { rows: [co] } = await c.query(
      'INSERT INTO pos.consumo (importacion_id, sede_id, renglones) VALUES ($1,$2,$3) RETURNING id', [im.id, im.sede_id, items.length]);
    const motivo = `Ventas ${im.integracion}` + (im.desde ? ` del ${im.desde}${im.hasta && im.hasta !== im.desde ? ' al ' + im.hasta : ''}` : '');
    const negativos = [];
    const mover = (productoId, lote, cant, ubicacion) => c.query(
      `INSERT INTO logic.movimiento (tipo, producto_id, lote_id, cantidad_base, origen_id, motivo, referencia, pos_consumo_id)
       VALUES ('venta', $1, $2, $3, $4, $5, $6, $7)`, [productoId, lote, cant, ubicacion, motivo, `POS ${im.integracion}`, co.id]);
    for (const n of necesidad) {
      const { rows: lineas } = await c.query(
        `WITH d AS (
           SELECT ld.*, SUM(ld.cantidad) OVER (ORDER BY ld.vencimiento NULLS LAST, ld.lote, ld.ubicacion_id ROWS UNBOUNDED PRECEDING) AS acum
             FROM logic.lote_disponible ld
            WHERE ld.producto_id = $1 AND ld.almacen_id = $2 AND (ld.vencimiento IS NULL OR ld.vencimiento >= current_date))
         SELECT lote_id, ubicacion_id, LEAST(cantidad, $3::numeric - (acum - cantidad))::numeric(16,4)::text AS tomar
           FROM d WHERE acum - cantidad < $3::numeric ORDER BY acum`, [n.producto_id, im.almacen_id, n.necesario]);
      for (const l of lineas) await mover(n.producto_id, l.lote_id, l.tomar, l.ubicacion_id);
      const { rows: [f] } = await c.query(
        'SELECT ($1::numeric - COALESCE(SUM(x), 0))::numeric(16,4)::text AS falta FROM unnest($2::numeric[]) x', [n.necesario, lineas.map(l => l.tomar)]);
      if (esCero(f.falta) || f.falta.startsWith('-')) continue;
      let lote = null;
      if (n.perecedero) {
        // El último lote conocido: el más reciente que pasó por este almacén; si ninguno, el más reciente del producto.
        const { rows: [l] } = await c.query(
          `SELECT l.id FROM logic.lote l
            WHERE l.producto_id = $1
            ORDER BY EXISTS (SELECT 1 FROM logic.movimiento m JOIN logic.ubicacion u ON u.id IN (m.origen_id, m.destino_id)
                              WHERE m.lote_id = l.id AND u.almacen_id = $2) DESC, l.recibido_en DESC LIMIT 1`, [n.producto_id, im.almacen_id]);
        if (!l) throw new ErrorUsuario(`${n.nombre} es perecedero y nunca tuvo un lote: registrá su ingreso (compra, remito o conteo) antes de procesar.`);
        lote = l.id;
      }
      await mover(n.producto_id, lote, f.falta, im.ubicacion_id);
      negativos.push(`${n.nombre} (${limpiar(f.falta)} ${n.unidad_base})`);
    }
    await c.query('UPDATE pos.ticket_item SET consumo_id = $1 WHERE id = ANY($2::uuid[])', [co.id, ids]);
    return { consumo_id: co.id, renglones: items.length, productos: necesidad.length, negativos };
  });
  res.status(201).json({ ok: true, ...out });
}));

// ── Cobros ───────────────────────────────────────────────────────────────────────────────────
// ── El día del punto de venta (unidad financiera) ───────────────────────────────────────────
// Estado deducido (pos.jornada): con pendientes (un medio sin su medio de pago) → diferencia (lo cobrado no
// coincide con lo vendido) → listo para cobrar → cobrado. Los cobros se procesan por día y todo o nada.
// Cobros de PedidosYa del sistema principal sin su pedido del archivo (PedidosYa integrado al sistema de venta): el día no se cobra
// hasta importar el archivo que lo cubre, así el cobro lleva el neto y los costos de cada pedido. `ji` es la integración del día.
const PEYA_SIN_PEDIDO_SQL = `(SELECT COUNT(*)::int FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
    JOIN pos.ticket_pago p ON p.ticket_id = t.id JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
    JOIN fin.procesador pr ON pr.id = mp.procesador_id
   WHERE t.integracion_id = ji.id AND t.dia = j.dia AND t.estado = 'cerrado' AND t.pedido_peya IS NULL AND NOT t.peya_omitido
     AND NOT p.anulado AND p.cobro_id IS NULL AND pr.marca = 'pedidosya' AND ji.sistema <> 'pedidosya'
     AND EXISTS (SELECT 1 FROM pos.integracion py WHERE py.sede_id = ji.sede_id AND py.sistema = 'pedidosya' AND py.activa AND py.en_principal_desde <= j.dia))`;
function estadoJornada(j) {
  const dif = Number(j.cobrado) - Number(j.vendido);
  const alertas = [];
  if (j.pagos_sin_asignar) alertas.push({ tipo: 'bloquea', texto: `${j.pagos_sin_asignar} pago(s) con un medio del sistema sin su medio de pago asignado.` });
  if (j.peya_sin_pedido) alertas.push({ tipo: 'bloquea', texto: `${j.peya_sin_pedido} venta(s) cobradas con PedidosYa sin su pedido: importá el archivo de PedidosYa del día (paso 1 de Ingresos).` });
  if (Math.abs(dif) >= 0.01) alertas.push({ tipo: 'diferencia', texto: `Lo cobrado (${$p(j.cobrado)}) no coincide con lo vendido (${$p(j.vendido)}): diferencia ${$p(dif)}.` });
  if (j.abiertas) alertas.push({ tipo: 'aviso', texto: `Al sincronizar había ${j.abiertas} venta(s) abierta(s): lo cerrado se cobra igual; volvé a traer el día cuando cierren para sumarlas.` });
  if (j.anuladas) alertas.push({ tipo: 'info', texto: `${j.anuladas} venta(s) anulada(s) en el día (no suman).` });
  // Antes de cobros_desde: venta histórica, sin cobros (septiembre; decisión de Fer, 08/11/2026).
  if (j.historico) return { ...j, diferencia: dif.toFixed(2), estado: 'historico',
    alertas: [{ tipo: 'info', texto: 'Venta histórica: es anterior al inicio de los cobros de este punto de venta, cuenta sólo como venta.' }] };
  const estado = !j.pagos_pendientes && j.pagos_procesados ? 'cobrado'
    : j.pagos_sin_asignar || j.peya_sin_pedido ? 'pendientes' : Math.abs(dif) >= 0.01 ? 'diferencia' : j.pagos_pendientes ? 'listo' : 'sin cobros';
  return { ...j, diferencia: dif.toFixed(2), estado, alertas };
}
const JORNADA_SQL = `SELECT j.integracion_id, to_char(j.dia, 'YYYY-MM-DD') AS dia, j.ventas, j.anuladas, j.vendido::text, j.cobrado::text,
                            j.por_cobrar::text, j.pagos_pendientes, j.pagos_sin_asignar, j.pagos_procesados, COALESCE(j.abiertas, 0) AS abiertas,
                            j.sincronizado_en, COALESCE(j.dia < ji.cobros_desde, false) AS historico, ${PEYA_SIN_PEDIDO_SQL} AS peya_sin_pedido
                       FROM pos.jornada j JOIN pos.integracion ji ON ji.id = j.integracion_id`;

r.get('/pos/jornadas', h(async (req, res) => {
  const integ = await integracion(pool, req, texto(req.query.integracion, { campo: 'el punto de venta', requerido: true }));
  const { rows } = await pool.query(`${JORNADA_SQL} WHERE j.integracion_id = $1 ORDER BY j.dia DESC LIMIT 120`, [integ.id]);
  res.json({ ok: true, jornadas: rows.map(estadoJornada) });
}));

r.get('/pos/jornadas/:integracion/:dia', h(async (req, res) => {
  const integ = await integracion(pool, req, req.params.integracion);
  const dia = fecha(req.params.dia, { campo: 'El día', requerido: true });
  const { rows: [j] } = await pool.query(`${JORNADA_SQL} WHERE j.integracion_id = $1 AND j.dia = $2`, [integ.id, dia]);
  if (!j) throw new ErrorUsuario('No hay ventas importadas de ese día.', 404);
  const [medios, cobros, anuladas, imps] = await Promise.all([
    pool.query(
      `SELECT m.id, m.nombre, m.medio_pago_id, mp.tipo_operacion, pr.nombre AS procesador, pr.marca, cu.nombre AS cuenta,
              SUM(p.importe)::text AS importe, SUM(p.importe) FILTER (WHERE p.cobro_id IS NULL)::text AS pendiente, count(*)::int AS pagos
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
         JOIN pos.medio m ON m.id = p.medio_id
         LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
         LEFT JOIN fin.cuenta cu ON cu.id = m.cuenta_id
        WHERE t.integracion_id = $1 AND t.dia = $2 AND (t.estado = 'cerrado' OR p.costos IS NOT NULL) AND NOT p.anulado
        GROUP BY m.id, mp.tipo_operacion, pr.nombre, pr.marca, cu.nombre ORDER BY SUM(p.importe) DESC`, [integ.id, dia]),
    pool.query(`SELECT id, pagos, estado, diferencia::text, motivo_diferencia, creado_por, creado_en FROM pos.cobro
                 WHERE integracion_id = $1 AND dia = $2 ORDER BY creado_en`, [integ.id, dia]),
    pool.query(`SELECT t.id_externo, t.total::text FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
                 WHERE t.integracion_id = $1 AND t.dia = $2 AND t.estado = 'anulado' ORDER BY t.abierto_en, t.cerrado_en`, [integ.id, dia]),
    pool.query(`SELECT DISTINCT im.id, im.creado_en, im.origen FROM pos.importacion im JOIN pos.ticket t ON t.importacion_id = im.id
                 WHERE t.integracion_id = $1 AND t.dia = $2 AND im.estado = 'recibida' ORDER BY im.creado_en`, [integ.id, dia]),
  ]);
  res.json({ ok: true, jornada: { ...estadoJornada(j), punto_venta: integ.nombre, sede_id: integ.sede_id, medios: medios.rows,
    cobros: cobros.rows, anuladas: anuladas.rows, importaciones: imps.rows, puede: { cobros: puede(req.usuario, 'finanzas') } } });
}));

// Procesa los cobros pendientes de un día, todo o nada: con un medio sin asignar no se procesa; con lo cobrado
// distinto de lo vendido, sólo con un motivo (que queda en el cobro con la diferencia). Lo de cada medio entra,
// por día, a su cuenta: efectivo a la del punto de venta (a rendir), cada procesador a la suya (a acreditar).
async function procesarJornada(c, integ, dia, motivo) {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['jornada:' + integ.id + ':' + dia]);
  const { rows: [jr] } = await c.query(`${JORNADA_SQL} WHERE j.integracion_id = $1 AND j.dia = $2`, [integ.id, dia]);
  if (!jr) throw new ErrorUsuario('No hay ventas importadas de ese día.');
  const j = estadoJornada(jr);
  if (j.pagos_sin_asignar) {
    const { rows } = await c.query(
      `SELECT DISTINCT m.nombre FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
        WHERE t.integracion_id = $1 AND t.dia = $2 AND NOT p.anulado AND p.cobro_id IS NULL AND m.cuenta_id IS NULL`, [integ.id, dia]);
    throw new ErrorUsuario(`No se procesan los cobros del ${dia} hasta asignar el medio de pago de: ${rows.map(x => x.nombre).join(', ')} (en la ficha de la sede).`);
  }
  if (j.peya_sin_pedido)
    throw new ErrorUsuario(`No se procesan los cobros del ${dia}: ${j.peya_sin_pedido} venta(s) cobradas con PedidosYa no tienen su pedido. Importá el archivo de PedidosYa de ese día.`);
  if (!j.pagos_pendientes) throw new ErrorUsuario(`Los cobros del ${dia} ya están procesados.`);
  if (j.estado === 'diferencia' && !motivo)
    throw new ErrorUsuario(`Lo cobrado (${$p(j.cobrado)}) no coincide con lo vendido (${$p(j.vendido)}): diferencia ${$p(j.diferencia)}. Para procesar igual, indicá el motivo.`, 409);
  const { rows: pagos } = await c.query(
    `SELECT p.id FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
      WHERE t.integracion_id = $1 AND t.dia = $2 AND (t.estado = 'cerrado' OR p.costos IS NOT NULL) AND NOT p.anulado AND p.cobro_id IS NULL FOR UPDATE OF p`, [integ.id, dia]);
  const ids = pagos.map(p => p.id);
  const { rows: [co] } = await c.query(
    `INSERT INTO pos.cobro (integracion_id, dia, pagos, diferencia, motivo_diferencia) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [integ.id, dia, ids.length, j.estado === 'diferencia' ? j.diferencia : null, j.estado === 'diferencia' ? motivo : null]);
  const { rows: grupos } = await c.query(
    `SELECT m.cuenta_id, string_agg(DISTINCT m.nombre, ', ') AS medios, SUM(p.importe)::numeric(16,2)::text AS importe
       FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id WHERE p.id = ANY($1::uuid[]) GROUP BY m.cuenta_id`, [ids]);
  for (const g of grupos) {
    if (esCero(g.importe)) continue;
    const sale = g.importe.startsWith('-');
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, pos_cobro_id) VALUES ($1,$2,'cobro',$3,$4,$5,$6)`,
      [dia, g.cuenta_id, sale ? 0 : g.importe, sale ? g.importe.slice(1) : 0, `Cobros ${integ.nombre} ${dia} · ${g.medios}`, co.id]);
  }
  // Los costos que el procesador informa por pago (PedidosYa) salen de la misma cuenta, sumados por concepto: así queda el
  // neto que va a depositar, y el costo, devengado el día de la venta. Anular el cobro los revierte con él.
  const { rows: costos } = await c.query(
    `SELECT m.cuenta_id, x->>'gasto' AS gasto, x->>'concepto' AS concepto, COUNT(*)::int AS pedidos,
            SUM((x->>'importe')::numeric)::numeric(16,2)::text AS importe
       FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id CROSS JOIN LATERAL jsonb_array_elements(p.costos) x
      WHERE p.id = ANY($1::uuid[]) AND p.costos IS NOT NULL GROUP BY 1, 2, 3 ORDER BY 3`, [ids]);
  for (const k of costos) {
    if (esCero(k.importe)) continue;
    const cuesta = !k.importe.startsWith('-'), abs = cuesta ? k.importe : k.importe.slice(1);
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto, pos_cobro_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [dia, k.cuenta_id, cuesta ? 'egreso' : 'ingreso', cuesta ? 0 : abs, cuesta ? abs : 0,
       `${k.concepto} · ${integ.nombre} ${dia} (${k.pedidos} pedido${k.pedidos === 1 ? '' : 's'})`, k.gasto, co.id]);
  }
  await c.query('UPDATE pos.ticket_pago SET cobro_id = $1 WHERE id = ANY($2::uuid[])', [co.id, ids]);
  return { cobro_id: co.id, pagos: ids.length, movimientos: grupos.length + costos.length, diferencia: j.estado === 'diferencia' ? j.diferencia : null };
}

r.post('/pos/jornadas/:integracion/:dia/cobros', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Procesar cobros es de finanzas.', 403);
  const dia = fecha(req.params.dia, { campo: 'El día', requerido: true });
  const out = await enTransaccion(async c => procesarJornada(c, await integracion(c, req, req.params.integracion), dia, texto(req.body.motivo)));
  res.status(201).json({ ok: true, ...out, conciliado: await conciliarTrasCobrar(req, [out.cobro_id]) });
}));

// Los días sin observaciones se procesan solos (decisión de Fer, 25/10/2026): medios todos asignados, lo cobrado
// igual a lo vendido y ninguna venta abierta al sincronizar. Lo que tiene algo de eso queda para revisar a mano.
// Cada día en su propia transacción: uno que falle no frena a los demás. Sólo con permiso de finanzas (la base lo
// vuelve a exigir para asentar en tesorería); sin él, los días quedan listos para que finanzas los procese.
async function procesarListos(req, integ, desde = null, hasta = null) {
  if (!puede(req.usuario, 'finanzas')) return null;
  const { rows } = await pool.query(
    `${JORNADA_SQL} WHERE j.integracion_id = $1 AND ($2::date IS NULL OR j.dia >= $2) AND ($3::date IS NULL OR j.dia <= $3)
      ORDER BY j.dia`, [integ.id, desde, hasta]);
  const procesados = [], revisar = [], cobros = [];
  for (const j of rows.map(estadoJornada)) {
    if (!j.pagos_pendientes || j.historico) continue;
    // Una venta que seguía abierta no frena el día (pedido de Fer, 02/12/2026: un delivery de $2.000 abierto dejó sin cobrar los
    // $1.743.500 del 01/12 de CORTAFUEGO): se cobra lo cerrado, y la abierta no se trae hasta que cierra. Cuando se vuelve a traer
    // el día (la automática repasa los 3 últimos), entra como venta nueva y su pago se cobra aparte, en otro cobro del mismo día.
    if (j.estado !== 'listo') {
      revisar.push({ dia: j.dia, estado: j.estado, motivo: j.alertas.filter(a => a.tipo !== 'info').map(a => a.texto).join(' ') });
      continue;
    }
    try {
      const o = await enTransaccion(c => procesarJornada(c, integ, j.dia, null));
      procesados.push({ dia: j.dia, pagos: o.pagos, importe: j.por_cobrar }); cobros.push(o.cobro_id);
    } catch (e) {
      if (!(e instanceof ErrorUsuario)) throw e;
      revisar.push({ dia: j.dia, estado: j.estado, motivo: e.message });
    }
  }
  return { procesados, revisar, conciliado: await conciliarTrasCobrar(req, cobros) };
}

r.post('/pos/jornadas/:integracion/procesar', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Procesar cobros es de finanzas.', 403);
  const integ = await integracion(pool, req, req.params.integracion);
  res.status(201).json({ ok: true, ...await procesarListos(req, integ) });
}));

// Compatibilidad: procesar los cobros "de una importación" es procesar cada día que trae, con las mismas reglas.
r.post('/pos/importaciones/:id/cobros', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Procesar cobros es de finanzas.', 403);
  const out = await enTransaccion(async c => {
    const im = await importacion(c, req, req.params.id, true);
    if (im.estado !== 'recibida') throw new ErrorUsuario('La importación está anulada.');
    const integ = await integracion(c, req, im.integracion_id);
    const { rows: dias } = await c.query(
      `SELECT DISTINCT to_char(t.dia, 'YYYY-MM-DD') AS dia FROM pos.ticket t JOIN pos.ticket_pago p ON p.ticket_id = t.id
        WHERE t.importacion_id = $1 AND (t.estado = 'cerrado' OR p.costos IS NOT NULL) AND NOT p.anulado AND p.cobro_id IS NULL ORDER BY 1`, [im.id]);
    if (!dias.length) throw new ErrorUsuario('No hay cobros para procesar: ya se procesaron.');
    const hechos = [];
    for (const d of dias) hechos.push(await procesarJornada(c, integ, d.dia, texto(req.body.motivo)));
    return { pagos: hechos.reduce((s, x) => s + x.pagos, 0), movimientos: hechos.reduce((s, x) => s + x.movimientos, 0) };
  });
  res.status(201).json({ ok: true, ...out });
}));

// ── Anular una importación ───────────────────────────────────────────────────────────────────
// Se revierte lo que generó (stock y, si hubo, cobros) y se borran sus tickets, que son datos de
// recepción: así se puede volver a importar bien. Los movimientos quedan con su anulación.
r.post('/pos/importaciones/:id/anular', h(async (req, res) => {
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  await enTransaccion(async c => {
    const im = await importacion(c, req, req.params.id, true);
    if (!puede(req.usuario, 'finanzas')) exigirEncargadoDe(req, im.sede_id, im.sede);
    if (im.estado === 'anulada') throw new ErrorUsuario('La importación ya está anulada.');
    // Un cobro ya acreditado (conciliado con el extracto del procesador o liquidado en un lote) se deshace primero.
    const { rows: [ac] } = await c.query(
      `SELECT COUNT(*) FILTER (WHERE p.acreditado_linea_id IS NOT NULL)::int AS conciliados, COUNT(*) FILTER (WHERE p.lote_id IS NOT NULL)::int AS en_lote,
              COUNT(*) FILTER (WHERE p.resuelto_movimiento_id IS NOT NULL OR p.medio_cambio_mov_id IS NOT NULL)::int AS corregidos
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id WHERE t.importacion_id = $1`, [im.id]);
    if (ac.conciliados || ac.en_lote)
      throw new ErrorUsuario(`La importación tiene cobros acreditados (${ac.conciliados} conciliados con el extracto, ${ac.en_lote} en lotes de liquidación): `
        + 'no se puede anular. Los conciliados se deshacen desde Conciliación.');
    // Un cobro resuelto a mano (cobrado en efectivo, que no llega) o con el medio corregido tiene su movimiento: se deshace primero.
    if (ac.corregidos)
      throw new ErrorUsuario(`La importación tiene ${ac.corregidos} cobro(s) corregidos a mano (medio cambiado, cobrado en efectivo o que no llega): `
        + 'deshacé esas correcciones antes de anularla.');
    // Los cobros que incluyen pagos de esta importación (por día o de la importación): se revierten enteros, y
    // los pagos de otras importaciones de ese día vuelven a quedar pendientes.
    const { rows: cobros } = await c.query(
      `SELECT DISTINCT co.id FROM pos.cobro co
        WHERE co.estado = 'procesado' AND (co.importacion_id = $1 OR EXISTS (SELECT 1 FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
                                                                              WHERE p.cobro_id = co.id AND t.importacion_id = $1))`, [im.id]);
    const idsCobro = cobros.map(x => x.id);
    if (cobros.length && !puede(req.usuario, 'finanzas'))
      throw new ErrorUsuario('La importación tiene cobros procesados: la anula alguien de finanzas.', 403);
    await c.query(
      `INSERT INTO logic.movimiento (tipo, producto_id, lote_id, cantidad_base, origen_id, destino_id, motivo, referencia, anula_a, pos_consumo_id)
       SELECT m.tipo, m.producto_id, m.lote_id, m.cantidad_base, m.destino_id, m.origen_id, 'Anula #' || m.id || ': ' || $2, m.referencia, m.id, m.pos_consumo_id
         FROM logic.movimiento m JOIN pos.consumo co ON co.id = m.pos_consumo_id
        WHERE co.importacion_id = $1 AND co.estado = 'procesado' AND m.anula_a IS NULL`, [im.id, motivo]);
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a, pos_cobro_id)
       SELECT current_date, m.cuenta_id, 'anulacion', m.salida, m.entrada, 'Anula: ' || m.concepto || ' — ' || $2, m.id, m.pos_cobro_id
         FROM fin.movimiento_tes m WHERE m.pos_cobro_id = ANY($1::uuid[]) AND m.anula_a IS NULL`, [idsCobro, motivo]);
    await c.query(`UPDATE pos.consumo SET estado = 'anulado' WHERE importacion_id = $1`, [im.id]);
    await c.query(`UPDATE pos.cobro SET estado = 'anulado' WHERE id = ANY($1::uuid[])`, [idsCobro]);
    await c.query('UPDATE pos.ticket_pago SET cobro_id = NULL WHERE cobro_id = ANY($1::uuid[])', [idsCobro]);
    await c.query('DELETE FROM pos.ticket WHERE importacion_id = $1', [im.id]);
    await c.query(`UPDATE pos.importacion SET estado = 'anulada', anulado_en = now(), anulado_por = org.usuario_actual(), motivo_anulacion = $2
                    WHERE id = $1`, [im.id, motivo]);
  });
  res.json({ ok: true });
}));

// ── Equivalencias ────────────────────────────────────────────────────────────────────────────
r.get('/pos/integraciones/:id/articulos', h(async (req, res) => {
  const integ = await integracion(pool, req, req.params.id);
  const { rows } = await pool.query(
    `SELECT a.id, a.codigo_externo, a.nombre, a.plato_id, pl.nombre AS plato, a.sin_consumo,
            trim_scale(p.cantidad)::text AS pendiente, p.tickets
       FROM pos.articulo a LEFT JOIN logic.plato pl ON pl.id = a.plato_id
       LEFT JOIN pos.articulo_pendiente p ON p.articulo_id = a.id
      WHERE a.integracion_id = $1
      ORDER BY (a.plato_id IS NULL AND NOT a.sin_consumo) DESC, p.cantidad DESC NULLS LAST, a.nombre`, [integ.id]);
  res.json({ ok: true, articulos: rows });
}));

r.put('/pos/articulos/:id', h(async (req, res) => {
  const { rows: [a] } = await pool.query(
    `SELECT a.id, i.sede_id, s.nombre AS sede FROM pos.articulo a JOIN pos.integracion i ON i.id = a.integracion_id
       JOIN org.sede s ON s.id = i.sede_id WHERE a.id = $1::uuid`, [req.params.id]);
  if (!a) throw new ErrorUsuario('No existe ese artículo.', 404);
  if (!puede(req.usuario, 'catalogo')) exigirEncargadoDe(req, a.sede_id, a.sede);
  const sinConsumo = !!req.body.sin_consumo;
  await pool.query('UPDATE pos.articulo SET plato_id = $1, sin_consumo = $2 WHERE id = $3',
    [sinConsumo ? null : texto(req.body.plato_id), sinConsumo, a.id]);
  res.json({ ok: true });
}));

// Los medios con que el sistema nombra los pagos ("TARJETA DEBITO", "MP QR"), con el medio de pago global
// asignado y la cuenta que sale de él.
r.get('/pos/integraciones/:id/medios', h(async (req, res) => {
  const integ = await integracion(pool, req, req.params.id);
  const { rows } = await pool.query(
    `SELECT m.id, m.codigo_externo, m.nombre, m.medio_pago_id, m.cuenta_id, cu.nombre AS cuenta
       FROM pos.medio m LEFT JOIN fin.cuenta cu ON cu.id = m.cuenta_id
      WHERE m.integracion_id = $1 ORDER BY m.medio_pago_id IS NULL DESC, m.nombre`, [integ.id]);
  res.json({ ok: true, medios: rows });
}));

// El catálogo global de medios de pago, para asignarlos (procesador + tipo de operación, y el efectivo).
// Con ?integracion=, sólo los que puede usar ese sistema de venta: el efectivo y las cuentas de cobro de la sociedad de su local
// (o del grupo). Las cuentas de cobro son de cada sociedad (07/11/2026): un local de SORELLE no cobra con las de CORTAFUEGO.
r.get('/pos/medios-pago', h(async (req, res) => {
  const integ = texto(req.query.integracion);
  const { rows: [so] } = integ ? await pool.query(
    'SELECT s.sociedad_id FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id WHERE i.id = $1::uuid', [integ]) : { rows: [] };
  if (integ && !so) throw new ErrorUsuario('No existe ese sistema de venta.', 404);
  const { rows } = await pool.query(`${MEDIOS_SQL} WHERE mp.activo AND (pr.id IS NULL OR pr.activo)
                                       AND ($1::boolean OR pr.sociedad_id IS NULL OR pr.sociedad_id = $2::uuid)
                                      ORDER BY pr.nombre NULLS FIRST, mp.tipo_operacion`, [!integ, so ? so.sociedad_id : null]);
  res.json({ ok: true, medios: rows, sociedad_id: so ? so.sociedad_id : null });
}));

// Asignar a un medio del sistema su medio de pago global: la cuenta sale de ahí (la del procesador, o la de
// efectivo del punto de venta). Se acepta todavía una cuenta directa, sin medio global, por compatibilidad.
r.put('/pos/medios/:id', h(async (req, res) => {
  const medioPago = texto(req.body.medio_pago_id);
  if (medioPago) {
    const { rows: [mp] } = await pool.query('SELECT 1 FROM fin.medio_pago WHERE id = $1::uuid AND activo', [medioPago]);
    if (!mp) throw new ErrorUsuario('Ese medio de pago no existe o está inactivo.');
    // La cuenta de cobro tiene que ser de la sociedad del local (o del grupo).
    const { rows: [otra] } = await pool.query(
      `SELECT pr.nombre, so.nombre AS sociedad FROM fin.medio_pago mp JOIN fin.procesador pr ON pr.id = mp.procesador_id
         JOIN org.sociedad so ON so.id = pr.sociedad_id, pos.medio m JOIN pos.integracion i ON i.id = m.integracion_id JOIN org.sede s ON s.id = i.sede_id
        WHERE mp.id = $1::uuid AND m.id = $2::uuid AND pr.sociedad_id IS DISTINCT FROM s.sociedad_id`, [medioPago, req.params.id]);
    if (otra) throw new ErrorUsuario(`${otra.nombre} es una cuenta de cobro de ${otra.sociedad}: este local es de otra sociedad.`);
    const { rowCount } = await pool.query('UPDATE pos.medio SET medio_pago_id = $1 WHERE id = $2::uuid', [medioPago, req.params.id]);
    if (!rowCount) throw new ErrorUsuario('No existe ese medio.', 404);
    return res.json({ ok: true });
  }
  const cuenta = texto(req.body.cuenta_id);
  if (cuenta) {
    const { rows: [cu] } = await pool.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid AND activa', [cuenta]);
    if (!cu || cu.tipo === 'cartera') throw new ErrorUsuario('Elegí una caja, un banco o una cuenta de cobranza activa.');
  }
  const { rowCount } = await pool.query('UPDATE pos.medio SET medio_pago_id = NULL, cuenta_id = $1 WHERE id = $2::uuid', [cuenta, req.params.id]);
  if (!rowCount) throw new ErrorUsuario('No existe ese medio.', 404);
  res.json({ ok: true });
}));

// ── Alertas: cancelaciones de PedidosYa (pedido de Fer, 17/11/2026) ──────────────────────────
// Una cancelación en PedidosYa baja el ranking del local en la app y, si es del local, tiene cargo: no puede pasar de largo.
// Cada pedido cancelado de los últimos 14 días queda como alerta en Inicio hasta que alguien lo revisa y anota qué pasó
// (pos.cancelacion_revision). Se agrupa por local y día, con lo recibido ese día para ver la tasa.
const UMBRAL_CANCELACION = 5;   // % de lo recibido: arriba de esto, el día (o el período del tablero) es alarma
// Un reclamo (pedido de Fer, 17/11/2026: el 2374259243 llegó con un producto faltante) es una cancelación parcial: el pedido se
// entregó pero PedidosYa le devolvió al cliente parte o todo y se lo descuenta al local. En el archivo no viene aparte: es lo que
// queda como "Otros cargos" (lo que no explican comisión, pago en línea, IVA, marketing ni descuentos del local).
const RECLAMO_SQL = `(SELECT SUM((e->>'importe')::numeric) FROM pos.ticket_pago p, jsonb_array_elements(p.costos) e
                       WHERE p.ticket_id = t.id AND NOT p.anulado AND e->>'concepto' = 'Otros cargos PedidosYa')`;
const CANCELADOS_SQL = `
  SELECT t.id, t.id_externo AS numero, to_char(t.dia, 'YYYY-MM-DD') AS dia, i.sede_id, s.nombre AS sede,
         COALESCE(co.nombre, s.nombre) AS store, t.estado = 'anulado' AS cancelado, t.cancelado_por, t.cancelado_motivo, t.total::text AS total,
         to_char(COALESCE(t.abierto_en, t.cerrado_en) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora,
         CASE WHEN t.estado = 'anulado' THEN (SELECT SUM(-p.neto) FROM pos.ticket_pago p WHERE p.ticket_id = t.id AND NOT p.anulado AND p.costos IS NOT NULL) END::numeric(16,2)::text AS cargo,
         CASE WHEN t.estado = 'cerrado' THEN rc.reclamo END::numeric(16,2)::text AS reclamo,
         rv.motivo, rv.nota, rv.revisado_por, rv.revisado_en
    FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
    JOIN pos.integracion i ON i.id = t.integracion_id JOIN org.sede s ON s.id = i.sede_id
    LEFT JOIN org.comercio co ON co.sede_id = i.sede_id AND t.tienda = ANY(co.tiendas)
    LEFT JOIN pos.cancelacion_revision rv ON rv.ticket_id = t.id
    CROSS JOIN LATERAL (SELECT ${RECLAMO_SQL} AS reclamo) rc
   WHERE t.tipo = 'pedidosya' AND (t.estado = 'anulado' OR (t.estado = 'cerrado' AND rc.reclamo > 0))`;
r.get('/pos/alertas', h(async (req, res) => {
  const { rows } = await pool.query(
    `WITH c AS (${CANCELADOS_SQL} AND t.dia >= current_date - 14 AND ($1::uuid[] IS NULL OR i.sede_id = ANY($1)))
     SELECT c.*, (SELECT count(*)::int FROM pos.ticket t JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
                   JOIN pos.integracion i ON i.id = t.integracion_id
                  WHERE t.tipo = 'pedidosya' AND i.sede_id = c.sede_id AND t.dia = c.dia::date) AS recibidos_dia
       FROM c ORDER BY c.dia DESC, c.sede, c.hora`, [sedesPos(req)]);
  // Un grupo por local y día con al menos una cancelación sin revisar; se muestran también las ya revisadas de ese día.
  const grupos = new Map();
  for (const x of rows) {
    const k = x.sede_id + '|' + x.dia;
    if (!grupos.has(k)) grupos.set(k, { sede_id: x.sede_id, sede: x.sede, dia: x.dia, recibidos: x.recibidos_dia, pedidos: [] });
    const { recibidos_dia, ...p } = x; grupos.get(k).pedidos.push(p);
  }
  const pedidosya = [...grupos.values()].filter(g => g.pedidos.some(p => !p.motivo)).map(g => {
    const cancelados = g.pedidos.filter(p => p.cancelado).length, reclamos = g.pedidos.length - cancelados;
    const tasa = g.recibidos ? cancelados / g.recibidos * 100 : 0;
    // Rojo: más cancelados que el umbral, o algo que le cuesta al local (lo canceló él, o un reclamo descontado).
    return { ...g, cancelados, reclamos, tasa: Math.round(tasa * 10) / 10,
      importe_reclamos: g.pedidos.reduce((a, p) => a + Number(p.reclamo || 0), 0).toFixed(2),
      nivel: tasa > UMBRAL_CANCELACION || reclamos || g.pedidos.some(p => p.cancelado_por === 'local') ? 'mal' : 'aviso' };
  });
  res.json({ ok: true, umbral: UMBRAL_CANCELACION, motivos: MOTIVOS_PEYA, pedidosya });
}));
// Un motivo por pedido (pedido de Fer, 17/11/2026), de una lista para poder contarlos; "Otro" exige el detalle. Quien opera en el
// local o finanzas. Se pueden mandar varios a la vez (los de un día).
const MOTIVOS_PEYA = {
  cancelado: ['Local cerrado o fuera de horario', 'Sin stock de un producto', 'Tablet o sistema sin conexión', 'No se aceptó a tiempo',
    'Local saturado o demora en la cocina', 'Lo canceló el cliente', 'Problema con el repartidor', 'Otro'],
  reclamo: ['Faltó un producto', 'Producto equivocado', 'Producto en mal estado o frío', 'Pedido demorado', 'Reclamo sin fundamento', 'Otro'] };
r.post('/pos/cancelaciones/revisar', h(async (req, res) => {
  const rev = Array.isArray(req.body.revisiones) ? req.body.revisiones : [];
  if (!rev.length) throw new ErrorUsuario('Poné el motivo de cada pedido.');
  for (const x of rev) {
    if (!UUID.test(String(x.ticket || ''))) throw new ErrorUsuario('Pedido inválido.');
    x.motivo = texto(x.motivo); x.nota = texto(x.nota) || null;
    if (!x.motivo) throw new ErrorUsuario('Falta el motivo de algún pedido.');
    if (x.motivo === 'Otro' && !x.nota) throw new ErrorUsuario('Con "Otro", contá qué pasó en el detalle.');
  }
  const n = await enTransaccion(async c => {
    const { rows } = await c.query(`${CANCELADOS_SQL} AND t.id = ANY($1::uuid[])`, [rev.map(x => x.ticket)]);
    if (rows.length !== rev.length) throw new ErrorUsuario('Alguno de los pedidos no es una cancelación ni un reclamo de PedidosYa.');
    const porId = new Map(rows.map(x => [x.id, x]));
    for (const x of rev) {
      const t = porId.get(x.ticket);
      if (!accede(req, t.sede_id)) throw new ErrorUsuario(`No tenés acceso a ${t.sede}.`, 403);
      if (!MOTIVOS_PEYA[t.cancelado ? 'cancelado' : 'reclamo'].includes(x.motivo)) throw new ErrorUsuario(`Motivo inválido para el pedido #${t.numero}.`);
      await c.query(
        `INSERT INTO pos.cancelacion_revision (ticket_id, motivo, nota) VALUES ($1, $2, $3)
         ON CONFLICT (ticket_id) DO UPDATE SET motivo = EXCLUDED.motivo, nota = EXCLUDED.nota, revisado_por = EXCLUDED.revisado_por, revisado_en = now()`,
        [x.ticket, x.motivo, x.nota]);
    }
    return rev.length;
  });
  res.status(201).json({ ok: true, revisados: n });
}));
r.delete('/pos/cancelaciones/:id/revision', h(async (req, res) => {
  if (!UUID.test(req.params.id)) throw new ErrorUsuario('Pedido inválido.');
  const { rows: [x] } = await pool.query(`${CANCELADOS_SQL} AND t.id = $1`, [req.params.id]);
  if (!x) throw new ErrorUsuario('No es una cancelación ni un reclamo de PedidosYa.', 404);
  if (!accede(req, x.sede_id)) throw new ErrorUsuario(`No tenés acceso a ${x.sede}.`, 403);
  await pool.query('DELETE FROM pos.cancelacion_revision WHERE ticket_id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ── Cierre diario (decisiones de Fer, 26/10/2026) ────────────────────────────────────────────
// El estado de cada punto de venta en los últimos días, desde la central: si las ventas llegaron (la corrida
// automática o el archivo), si los cobros se procesaron, si el efectivo se rindió y si lo electrónico se acreditó.
// Lo que hay que hacer va arriba ("para resolver"), con su acción; el resto es el detalle por día. Sólo finanzas.
const ATRASO_DIAS = 3;   // lo electrónico sin acreditar a los 3 días (o un lote liquidado sin aparecer en el banco) es alerta
r.get('/pos/cierre', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('El cierre diario es de finanzas.', 403);
  const n = Math.min(60, Math.max(7, Number(req.query.dias) || 14));
  const { rows: integs } = await pool.query(
    `SELECT i.id, i.nombre, s.nombre AS sede, i.sede_id, i.sistema, i.modo, i.sincroniza_auto, i.credenciales IS NOT NULL AS tiene_credenciales,
            i.cuenta_efectivo_id, ce.nombre AS cuenta_efectivo, COALESCE(sce.saldo, 0)::text AS efectivo_a_rendir,
            (SELECT row_to_json(c) FROM (SELECT c.fecha, c.automatica, c.ok, c.error, c.resultado, c.iniciada_en, c.terminada_en,
                                                to_char(c.desde, 'YYYY-MM-DD') AS desde, to_char(c.hasta, 'YYYY-MM-DD') AS hasta
                                           FROM pos.corrida c WHERE c.integracion_id = i.id ORDER BY c.iniciada_en DESC LIMIT 1) c) AS ultima_corrida,
            extract(hour FROM now())::int >= 5 AS paso_la_hora,
            EXISTS (SELECT 1 FROM pos.corrida c WHERE c.integracion_id = i.id AND c.automatica AND c.fecha = current_date) AS corrio_hoy,
            to_char(${DESDE_CORRIDA.replaceAll('$1', 'i.id')}, 'YYYY-MM-DD') AS traer_desde,
            s.sociedad_id, so.nombre AS sociedad, i.tiendas, to_char(i.en_principal_desde, 'YYYY-MM-DD') AS en_principal_desde,
            (SELECT COUNT(*)::int FROM pos.peya_pendiente pp WHERE pp.integracion_id = i.id) AS peya_pendientes
       FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id LEFT JOIN org.sociedad so ON so.id = s.sociedad_id
       LEFT JOIN fin.cuenta ce ON ce.id = i.cuenta_efectivo_id LEFT JOIN fin.saldo_cuenta sce ON sce.cuenta_id = ce.id
      WHERE i.activa AND s.activa AND ($1::uuid[] IS NULL OR i.sede_id = ANY($1))
      -- Por plataforma (pedido de Fer, 08/11/2026): los sistemas de venta primero y PedidosYa al final; dentro de cada una, por local.
      ORDER BY i.sistema = 'pedidosya', array_position(ARRAY['fudo', 'maxirest'], i.sistema) NULLS LAST, s.nombre`, [sedesPos(req)]);
  const out = [];
  for (const i of integs) {
    const [{ rows: dias }, { rows: atrasos }, { rows: lotesSinBanco }] = await Promise.all([
      pool.query(
        // Los días históricos (antes de cobros_desde) no tienen nada que resolver: no entran.
        `WITH d AS (SELECT generate_series(GREATEST(current_date - $2::int, (SELECT cobros_desde FROM pos.integracion WHERE id = $1)), current_date - 1, '1 day')::date AS dia),
         pg AS (
           -- Un cobro electrónico que se resolvió como cobrado en efectivo cuenta como efectivo de su día; uno que no llega, como resuelto.
           SELECT t.dia, SUM(p.importe) FILTER (WHERE m.cuenta_id = $3 OR p.resuelto_como = 'efectivo') AS efectivo,
                  -- Lo que ya entró a la cuenta de efectivo (con el día cobrado): el reparto del saldo por día va sólo con esto (Fer,
                  -- 21/12/2026: el 20/12 sin cobrar se comía $1.336.500 del saldo y el 18/12 mostraba $702.000 en vez de $2.038.500).
                  SUM(p.importe) FILTER (WHERE (m.cuenta_id = $3 OR p.resuelto_como = 'efectivo') AND p.cobro_id IS NOT NULL) AS efectivo_cobrado,
                  SUM(p.importe) FILTER (WHERE m.cuenta_id IS DISTINCT FROM $3 AND p.resuelto_como IS DISTINCT FROM 'efectivo') AS electronico,
                  SUM(p.importe) FILTER (WHERE m.cuenta_id IS DISTINCT FROM $3 AND (p.acreditado_linea_id IS NOT NULL OR p.resuelto_como = 'no_llega' OR (p.lote_id IS NOT NULL
                       AND EXISTS (SELECT 1 FROM fin.lote l JOIN fin.conciliacion k ON k.movimiento_id = l.movimiento_id WHERE l.id = p.lote_id)))) AS acreditado,
                  SUM(p.importe) FILTER (WHERE m.cuenta_id IS DISTINCT FROM $3 AND p.lote_id IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM fin.lote l JOIN fin.conciliacion k ON k.movimiento_id = l.movimiento_id WHERE l.id = p.lote_id)) AS liquidado
             FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
             JOIN pos.importacion im ON im.id = t.importacion_id AND im.estado = 'recibida'
            WHERE t.integracion_id = $1 AND t.estado = 'cerrado' AND NOT p.anulado AND t.dia >= current_date - $2::int
            GROUP BY t.dia),
         -- Plata de la caja que no viene de una venta del punto de venta pero hay que rendir (pedido de Fer, 17/12/2026: los $850.000 de
         -- Sorelle que quedaron en la caja de Cortafuego en el evento del 16/12 caían en el 21/11 y el 22/11): un traspaso desde (o hacia)
         -- la caja de otro punto de venta y un sobrante de caja cuentan en el día de su fecha. Lo que no es eso (rendiciones, gastos,
         -- faltantes, acreditaciones de ventas cargadas como efectivo) sigue cubriendo lo más viejo.
         tr AS (
           SELECT m.fecha AS dia, SUM(m.entrada - m.salida) AS traspasos
             FROM fin.movimiento_tes m
            WHERE m.cuenta_id = $3 AND m.fecha >= current_date - $2::int AND m.anula_a IS NULL
              AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id)
              AND ((m.tipo = 'ingreso' AND m.ticket_pago_id IS NULL AND m.concepto LIKE 'Sobrante de caja%')
                OR (m.tipo = 'transferencia' AND m.transferencia_id IS NOT NULL AND EXISTS (
                      SELECT 1 FROM fin.movimiento_tes o JOIN pos.integracion oi ON oi.cuenta_efectivo_id = o.cuenta_id
                       WHERE o.transferencia_id = m.transferencia_id AND o.cuenta_id <> $3)))
            GROUP BY m.fecha)
         SELECT to_char(d.dia, 'YYYY-MM-DD') AS dia, j.ventas, j.anuladas, j.vendido::text, j.cobrado::text, j.por_cobrar::text, j.pagos_pendientes,
                j.pagos_sin_asignar, j.pagos_procesados, COALESCE(sd.abiertas, j.abiertas, 0) AS abiertas, sd.abiertas_detalle, sd.dia IS NOT NULL AS sincronizado,
                COALESCE(pg.efectivo, 0)::text AS efectivo, COALESCE(pg.efectivo_cobrado, 0)::text AS efectivo_cobrado, COALESCE(tr.traspasos, 0)::text AS efectivo_traspasos, COALESCE(pg.electronico, 0)::text AS electronico,
                COALESCE(pg.acreditado, 0)::text AS acreditado, COALESCE(pg.liquidado, 0)::text AS liquidado, ${PEYA_SIN_PEDIDO_SQL} AS peya_sin_pedido
           FROM d LEFT JOIN pos.jornada j ON j.integracion_id = $1 AND j.dia = d.dia
           JOIN pos.integracion ji ON ji.id = $1
           LEFT JOIN pos.sincronizacion_dia sd ON sd.integracion_id = $1 AND sd.dia = d.dia
           LEFT JOIN pg ON pg.dia = d.dia
           LEFT JOIN tr ON tr.dia = d.dia
          ORDER BY d.dia DESC`, [i.id, n, i.cuenta_efectivo_id]),
      // Lo electrónico ya procesado que no llegó: por procesador, lo más viejo primero.
      pool.query(
        `SELECT pr.nombre AS procesador, pr.cuenta_acredita_id, COUNT(*)::int AS pagos, SUM(p.importe)::text AS importe,
                to_char(MIN(t.dia), 'YYYY-MM-DD') AS desde, (current_date - MIN(COALESCE(p.liquida_el, (SELECT op.liquida_el FROM fin.operacion_portal op WHERE op.ticket_pago_id = p.id), t.dia)))::int AS dias
           FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
           JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
          WHERE t.integracion_id = $1 AND t.estado = 'cerrado' AND NOT p.anulado AND p.cobro_id IS NOT NULL
            AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND p.lote_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
            -- Mercado Pago libera a plazo el crédito, y un QR, online u "otro" confirmado como pagado con tarjeta (02/12/2026): 12 días.
            AND current_date - COALESCE(p.liquida_el, (SELECT op.liquida_el FROM fin.operacion_portal op WHERE op.ticket_pago_id = p.id), t.dia) > CASE WHEN pr.marca = 'mercadopago' AND (mp.tipo_operacion = 'credito' OR p.a_plazo_en IS NOT NULL) THEN 12 ELSE $2 END
          GROUP BY pr.nombre, pr.cuenta_acredita_id ORDER BY MIN(t.dia)`, [i.id, ATRASO_DIAS]),
      pool.query(
        `SELECT DISTINCT pr.nombre AS procesador, pr.cuenta_acredita_id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.neto::text, (current_date - l.fecha)::int AS dias
           FROM fin.lote l JOIN fin.procesador pr ON pr.id = l.procesador_id JOIN pos.ticket_pago p ON p.lote_id = l.id JOIN pos.ticket t ON t.id = p.ticket_id
          WHERE t.integracion_id = $1 AND current_date - l.fecha > $2
            AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = l.movimiento_id) ORDER BY 3`, [i.id, ATRASO_DIAS]),
    ]);
    // Efectivo a rendir por día: lo rendido cubre primero lo más viejo, así que lo que queda en la cuenta son los
    // días más recientes, hasta sumar el saldo.
    // PedidosYa comparte la cuenta de efectivo con el sistema principal del local: el efectivo a rendir se muestra una sola
    // vez, en el principal.
    if (i.sistema === 'pedidosya') i.efectivo_a_rendir = '0.00';
    // Lo rendido eligiendo días (migración 20261176) se descuenta de cada día; lo demás cubre primero lo más viejo.
    const { rows: aplic } = i.cuenta_efectivo_id ? await pool.query(
      `SELECT to_char(a.dia, 'YYYY-MM-DD') AS dia, SUM(a.importe)::text AS importe FROM fin.efectivo_aplicado a
        WHERE a.cuenta_id = $1 AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = a.movimiento_id) GROUP BY a.dia`,
      [i.cuenta_efectivo_id]) : { rows: [] };
    const aplicado = new Map(aplic.map(a => [a.dia, centavos(a.importe)]));
    let falta = centavos(i.efectivo_a_rendir);
    for (const d of dias) {
      const e0 = centavos(d.efectivo_cobrado) + centavos(d.efectivo_traspasos) - (aplicado.get(d.dia) || 0n), e = e0 > 0n ? e0 : 0n;
      d.efectivo_pendiente = deCentavos(falta <= 0n || e === 0n ? 0n : falta >= e ? e : falta);
      falta -= e;
    }
    const pendEf = dias.filter(d => centavos(d.efectivo_pendiente) > 0n);
    // Para resolver: lo que pide una acción, cada cosa con lo que hace falta para resolverla.
    const tareas = [];
    const ult = i.ultima_corrida;
    // Por API: si la última falló, si la automática de hoy no corrió o, de cualquier forma, si ayer todavía no se trajo
    // (con la automática pausada o sin corridas, nada más lo avisaba).
    const ayerTraido = dias[0] && (dias[0].ventas || dias[0].sincronizado);
    if (i.modo === 'api') {
      if (ult && ult.ok === false) tareas.push({ tipo: 'corrida', nivel: 'mal', texto: `La última sincronización falló: ${ult.error}` });
      // La automática de hoy se busca aparte: un "Traer ahora" posterior pasa a ser la última corrida y la tapaba (17/11/2026).
      else if (i.sincroniza_auto && i.paso_la_hora && !i.corrio_hoy)
        tareas.push({ tipo: 'corrida', nivel: 'aviso', texto: 'La sincronización automática de hoy todavía no corrió.' });
      else if (!ayerTraido) {
        // Lo que falta empieza el día siguiente al último traído.
        const ultimo = dias.find(d => d.ventas || d.sincronizado);
        const falta = ultimo ? new Date(Date.parse(ultimo.dia + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10) : i.traer_desde;
        // A mano, el campo "desde" propone lo que falta, no los 3 días de repaso de la automática (pedido de Fer, 08/11/2026:
        // faltaba el 07/11 y proponía del 05/11); las mesas que siguen abiertas tienen su aviso con "volver a traer el día".
        i.traer_desde = falta;
        tareas.push({ tipo: 'corrida', nivel: 'aviso', texto: `Faltan traer las ventas desde el ${falta.slice(8, 10)}/${falta.slice(5, 7)}`
          + (i.sincroniza_auto ? '.' : ' (la sincronización automática está pausada en la ficha de la sede).') });
      }
    }
    // Por archivo: los días sin ventas desde la primera importada del período (antes, el punto de venta no existía o
    // no se usaba el sistema).
    const primero = dias.filter(d => d.ventas).map(d => d.dia).sort()[0];
    const sinVentas = dias.filter(d => !d.ventas && !d.sincronizado && primero && d.dia > primero);
    if (sinVentas.length && i.modo === 'archivo')
      tareas.push({ tipo: 'importar', nivel: 'aviso', dias: sinVentas.map(d => d.dia), texto: `Faltan importar las ventas de ${sinVentas.length} día(s).` });
    else if (!primero && i.modo === 'archivo')
      tareas.push({ tipo: 'importar', nivel: 'aviso', texto: `Todavía no hay ventas importadas de los últimos ${n} días.` });
    // Los días con el mismo problema van juntos, en un renglón: se resuelven igual (desde Procesar ventas).
    const porDia = (nivel, clase, filtro, texto) => {
      const ds = dias.filter(filtro);
      if (ds.length) tareas.push({ tipo: 'dia', clase, nivel, dias: ds.map(d => d.dia), texto: texto(ds) });
    };
    const cuadra = d => Math.abs(Number(d.cobrado) - Number(d.vendido)) < 0.01;
    const enDias = ds => ds.length === 1 ? '' : ` en ${ds.length} días`;
    porDia('mal', 'medios', d => d.ventas && d.pagos_sin_asignar, ds => `Hay cobros con un medio sin asignar${enDias(ds)}.`);
    porDia('mal', 'peya', d => d.ventas && d.peya_sin_pedido, ds => `${ds.reduce((a, d) => a + d.peya_sin_pedido, 0)} venta(s) cobradas con PedidosYa esperan su pedido: falta importar el archivo de PedidosYa${enDias(ds)}.`);
    porDia('mal', 'diferencia', d => d.ventas && !d.pagos_sin_asignar && !d.peya_sin_pedido && d.pagos_pendientes && !cuadra(d), ds => `Lo cobrado no coincide con lo vendido${enDias(ds)}.`);
    porDia('aviso', 'abiertas', d => d.abiertas, ds => `${ds.reduce((a, d) => a + d.abiertas, 0)} venta(s) seguían abiertas: falta volver a traer ${ds.length === 1 ? 'el día' : 'esos días'}.`);
    porDia('aviso', 'listos', d => d.ventas && !d.pagos_sin_asignar && !d.peya_sin_pedido && d.pagos_pendientes && cuadra(d), ds => `Cobros listos para procesar${enDias(ds)}.`);
    if (i.peya_pendientes) tareas.push({ tipo: 'peya', clase: 'peya_pendientes', nivel: 'mal', n: i.peya_pendientes,
      texto: `${i.peya_pendientes} pedido(s) de PedidosYa no encontraron su venta en el sistema de venta del local.` });
    if (centavos(i.efectivo_a_rendir) > 0n) tareas.push({ tipo: 'efectivo', nivel: pendEf.length > 2 ? 'mal' : 'aviso', importe: i.efectivo_a_rendir,
      desde: pendEf.length ? pendEf.at(-1).dia : null,
      texto: pendEf.length ? `Efectivo a rendir de ${pendEf.length} día(s).` : 'Efectivo a rendir de antes del período.' });
    for (const a of atrasos) tareas.push({ tipo: 'acreditacion', nivel: 'mal', cuenta_id: a.cuenta_acredita_id, importe: a.importe,
      texto: `${a.procesador}: ${a.pagos} cobro(s) sin acreditar desde el ${a.desde}.` });
    for (const l of lotesSinBanco) tareas.push({ tipo: 'acreditacion', nivel: 'mal', cuenta_id: l.cuenta_acredita_id, importe: l.neto,
      texto: `${l.procesador}: el lote del ${l.fecha} no apareció en el banco (hace ${l.dias} días).` });
    const { efectivo_a_rendir, ultima_corrida, paso_la_hora, corrio_hoy, ...resto } = i;
    out.push({ ...resto, efectivo_a_rendir, ultima_corrida, tareas, dias });
  }
  res.json({ ok: true, puntos: out });
}));
const hoyIso = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// No se rinde (ni falta) más de lo que el punto de venta tiene a rendir: la cuenta quedaría en negativo. Con la cuenta
// bloqueada, para que dos rendiciones a la vez no pasen las dos.
async function alcanzaEfectivo(c, integ, imp, que) {
  await c.query('SELECT 1 FROM fin.cuenta WHERE id = $1 FOR UPDATE', [integ.cuenta_efectivo_id]);
  const { rows: [s] } = await c.query('SELECT COALESCE((SELECT saldo FROM fin.saldo_cuenta WHERE cuenta_id = $1), 0)::text AS saldo', [integ.cuenta_efectivo_id]);
  if (centavos(imp) > centavos(s.saldo))
    throw new ErrorUsuario(`${integ.nombre} tiene ${$p(s.saldo)} a rendir: no se puede ${que === 'rendir' ? 'rendir' : 'declarar un faltante por'} ${$p(imp)}.`);
}

// Rendir efectivo: lo que llegó a la central (caja o banco) sale de la cuenta a rendir del punto de venta. Se hace
// a mano, cuando la plata efectivamente ingresa (decisión de Fer). Montos en pesos enteros.
// Gastos pagados con el efectivo (pedido de Fer, 25/11/2026: la diferencia entre lo cobrado y lo rendido eran gastos del local, y quedaba
// pendiente en el último día). Se cargan en la misma rendición: cada uno es un egreso de la cuenta de efectivo del local, con su rubro y
// el local (los rubros del centro van a la central, por el trigger de la clasificación), y con proveedor, su comprobante X pagado.
r.post('/pos/efectivo/:integracion/rendir', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('Rendir efectivo es de finanzas.', 403);
  const integ = await integracion(pool, req, req.params.integracion);
  if (!integ.cuenta_efectivo_id) throw new ErrorUsuario('El punto de venta no tiene cuenta de efectivo.');
  const dia = fecha(req.body.fecha, { campo: 'La fecha' });
  const gastos = (Array.isArray(req.body.gastos) ? req.body.gastos : []).map((g, i) => ({
    importe: monto(g.importe, { campo: `El importe del gasto ${i + 1}`, requerido: true, positivo: true }),
    rubro_id: texto(g.rubro_id, { campo: `el rubro del gasto ${i + 1}`, requerido: true }),
    concepto: texto(g.concepto, { campo: `el detalle del gasto ${i + 1}`, requerido: true }),
    proveedor_id: texto(g.proveedor_id),
    fecha: fecha(g.fecha, { campo: `La fecha del gasto ${i + 1}` }) || dia }));
  // Sin gastos, el importe que llegó es obligatorio; con gastos puede ser cero (todo se fue en gastos).
  const imp = gastos.length && (req.body.importe == null || String(req.body.importe).trim() === '' || /^0+$/.test(String(req.body.importe).trim()))
    ? null : monto(req.body.importe, { campo: 'El importe', requerido: true, positivo: true });
  const destino = imp ? texto(req.body.destino_id, { campo: 'la cuenta donde entra', requerido: true }) : null;
  if (destino) {
    const { rows: [cu] } = await pool.query('SELECT tipo, activa FROM fin.cuenta WHERE id = $1::uuid', [destino]);
    if (!cu || !cu.activa || !['caja', 'banco'].includes(cu.tipo) || destino === integ.cuenta_efectivo_id) throw new ErrorUsuario('Elegí la caja o el banco donde entra el efectivo.');
    // Con el permiso de rendir efectivo (sin finanzas completo), sólo a la caja mayor (decisión de Fer, 22/12/2026). La base lo vuelve a controlar.
    if (req.usuario.finanzas_parte === 'efectivo' && !(await pool.query('SELECT fin.es_caja_mayor($1::uuid) AS ok', [destino])).rows[0].ok)
      throw new ErrorUsuario('El efectivo se rinde a la caja mayor.');
  }
  const total = gastos.reduce((t, g) => t + centavos(g.importe), imp ? centavos(imp) : 0n);
  // Los días que cubre (pedido de Fer, 25/11/2026: días sueltos). Cada uno con lo que se rinde de él; lo que pase de la suma de los días
  // queda sin día y cubre lo más viejo, como antes.
  const cola = (Array.isArray(req.body.dias) ? req.body.dias : []).map((d, i) => ({
    dia: fecha(d.dia, { campo: `El día ${i + 1}`, requerido: true }),
    // El pendiente de un día puede tener centavos (lo cobra el sistema de venta): va con punto decimal, como lo da el cierre.
    resto: /^\d+(\.\d{1,2})?$/.test(String(d.importe)) && Number(d.importe) > 0 ? centavos(String(d.importe))
      : (() => { throw new ErrorUsuario(`El importe del día ${i + 1} no es válido.`); })() }))
    .sort((a, b) => a.dia.localeCompare(b.dia));
  if (new Set(cola.map(d => d.dia)).size !== cola.length) throw new ErrorUsuario('Hay un día repetido.');
  // Reparte un movimiento entre los días que quedan, del más viejo al más nuevo.
  const aplicar = async (c, movId, importe) => {
    let r = centavos(importe);
    for (const d of cola) {
      if (r <= 0n) break;
      if (d.resto <= 0n) continue;
      const x = r < d.resto ? r : d.resto;
      await c.query('INSERT INTO fin.efectivo_aplicado (movimiento_id, cuenta_id, dia, importe) VALUES ($1, $2, $3, $4)',
        [movId, integ.cuenta_efectivo_id, d.dia, deCentavos(x)]);
      d.resto -= x; r -= x;
    }
  };
  // Rendir más de lo pendiente (Fer, 22/12/2026: arrastre de caja de días anteriores): lo que sobra se asienta como sobrante de caja
  // en la misma rendición, con su motivo, y queda un aviso para el administrador si no lo cargó él. Si pasa seguido, se busca otra forma.
  const motivoSobrante = texto(req.body.sobrante_motivo);
  let sobrante = 0n;
  const movs = await enTransaccion(async c => {
    await c.query('SELECT 1 FROM fin.cuenta WHERE id = $1 FOR UPDATE', [integ.cuenta_efectivo_id]);
    const { rows: [sd] } = await c.query('SELECT COALESCE((SELECT saldo FROM fin.saldo_cuenta WHERE cuenta_id = $1), 0)::text AS saldo', [integ.cuenta_efectivo_id]);
    const saldo = centavos(sd.saldo);
    // Una rendición igual (mismo local, mismo importe y misma cuenta) en los últimos 15 minutos es casi siempre un doble toque o un
    // reintento por la conexión (Fer, 31/12/2026: entraron cuatro iguales en 10 segundos). Se rechaza salvo que se confirme.
    if (imp && !req.body.repetir) {
      const { rows: [igual] } = await c.query(
        `SELECT to_char(s.ocurrido_en AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora, s.registrado_por
           FROM fin.movimiento_tes s JOIN fin.movimiento_tes e ON e.transferencia_id = s.transferencia_id AND e.id <> s.id
          WHERE s.cuenta_id = $1 AND s.tipo = 'transferencia' AND s.salida = $2 AND e.cuenta_id = $3::uuid
            AND s.ocurrido_en > now() - interval '15 minutes' AND s.concepto LIKE 'Rendición de efectivo%'
            AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = s.id)
          ORDER BY s.ocurrido_en DESC LIMIT 1`, [integ.cuenta_efectivo_id, imp, destino]);
      if (igual) throw Object.assign(new ErrorUsuario(`Ya se rindieron ${$p(imp)} de ${integ.nombre} a esa cuenta a las ${igual.hora}`
        + ` (${igual.registrado_por}). Si es otra rendición, confirmala.`, 409), { repetida: true });
    }
    if (total > saldo) {
      sobrante = total - saldo;
      if (!motivoSobrante) throw new ErrorUsuario(`Es ${$p(deCentavos(sobrante))} más de lo que ${integ.nombre} tiene a rendir: indicá de dónde viene (va como sobrante de caja).`);
      await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto)
         VALUES (COALESCE($1::date, current_date), $2, 'ingreso', $3, 0, $4, 'otro')`,
        [dia, integ.cuenta_efectivo_id, deCentavos(sobrante), `Sobrante de caja · ${integ.nombre}: ${motivoSobrante}`]);
      if (!req.usuario.es_admin)
        await c.query(`INSERT INTO org.aviso (tipo, texto, enlace, creado_por) VALUES ('diferencia_caja', $1, 'ingresos.html#efectivo', $2)`,
          [`${req.usuario.nombre} rindió ${$p(deCentavos(sobrante))} más de lo pendiente en ${integ.nombre} (sobrante de caja): ${motivoSobrante}`, req.usuario.usuario]);
    }
    await alcanzaEfectivo(c, integ, deCentavos(total), 'rendir');
    const ids = [];
    for (const g of gastos) {
      const { rows: [ru] } = await c.query(`SELECT id FROM fin.rubro WHERE id = $1::uuid AND activo AND linea <> 'ventas' AND clave IS DISTINCT FROM 'cmv'`, [g.rubro_id]);
      if (!ru) throw new ErrorUsuario(`El rubro de "${g.concepto}" no se puede usar para un gasto.`);
      const { rows: [m] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES (COALESCE($1::date, current_date), $2, 'egreso', 0, $3, $4) RETURNING id`,
        [g.fecha, integ.cuenta_efectivo_id, g.importe, `Gasto pagado con el efectivo · ${integ.nombre}: ${g.concepto}`]);
      await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id) VALUES ($1, $2, $3)', [m.id, g.rubro_id, integ.sede_id]);
      await aplicar(c, m.id, g.importe);
      ids.push({ id: m.id, proveedor_id: g.proveedor_id });
    }
    if (imp) {
      const { rows: [{ tr }] } = await c.query('SELECT fin.transferir($1::uuid, $2::uuid, $3::numeric, COALESCE($4::date, current_date), $5) AS tr',
        [integ.cuenta_efectivo_id, destino, imp, dia, `Rendición de efectivo · ${integ.nombre}` + (texto(req.body.concepto) ? ` · ${texto(req.body.concepto)}` : '')]);
      const { rows: [sale] } = await c.query('SELECT id FROM fin.movimiento_tes WHERE transferencia_id = $1 AND cuenta_id = $2', [tr, integ.cuenta_efectivo_id]);
      await aplicar(c, sale.id, imp);
    }
    return ids;
  });
  // Con proveedor, su comprobante X pagado con el gasto (como en la grilla de egresos). Va aparte: si falla, el gasto ya quedó registrado.
  const conProv = movs.filter(m => m.proveedor_id);
  const comprobantes = conProv.length ? await require('./finanzas').armarComprobantes(conProv.map(m => ({ proveedor_id: m.proveedor_id, pagos: [m.id] }))) : null;
  res.status(201).json({ ok: true, gastos: movs.length, comprobantes, sobrante: sobrante ? deCentavos(sobrante) : null });
}));

// Diferencia de caja: lo que falta (o sobra) del efectivo del punto de venta, con su motivo. Deja la cuenta a rendir
// en lo que de verdad hay que rendir.
r.post('/pos/efectivo/:integracion/diferencia', h(async (req, res) => {
  if (!puede(req.usuario, 'finanzas')) throw new ErrorUsuario('La diferencia de caja es de finanzas.', 403);
  const integ = await integracion(pool, req, req.params.integracion);
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  const faltante = req.body.tipo !== 'sobrante';
  const imp = monto(req.body.importe, { campo: 'El importe', requerido: true, positivo: true });
  if (!integ.cuenta_efectivo_id) throw new ErrorUsuario('El punto de venta no tiene cuenta de efectivo.');
  await enTransaccion(async c => {
    if (faltante) await alcanzaEfectivo(c, integ, imp, 'faltante');
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto)
       VALUES (COALESCE($1::date, current_date), $2, $3, $4, $5, $6, 'otro')`,
      [fecha(req.body.fecha, { campo: 'La fecha' }), integ.cuenta_efectivo_id, faltante ? 'egreso' : 'ingreso', faltante ? 0 : imp, faltante ? imp : 0,
       `${faltante ? 'Faltante' : 'Sobrante'} de caja · ${integ.nombre}: ${motivo}`]);
    // Cargada por alguien que no es administrador: el administrador lo ve al entrar (decisión de Fer, 22/12/2026).
    if (!req.usuario.es_admin)
      await c.query(`INSERT INTO org.aviso (tipo, texto, enlace, creado_por) VALUES ('diferencia_caja', $1, 'ingresos.html#efectivo', $2)`,
        [`${req.usuario.nombre} cargó un ${faltante ? 'faltante' : 'sobrante'} de caja de ${$p(imp)} en ${integ.nombre}: ${motivo}`, req.usuario.usuario]);
  });
  res.status(201).json({ ok: true });
}));

Object.assign(r, { correrAutomaticas, reintentarArticulos, correr, vincularPedidos, importarPedidosYa });
module.exports = r;
