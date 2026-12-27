// Colaboradores: padrón y pagos (pedido de Fer, 28/11/2026; migración 20261177). Primero la visión financiera: cada pago al personal es
// un egreso de tesorería (caja, banco o préstamos de socios) clasificado con el rubro de su concepto y el local del colaborador, y
// rrhh.pago dice de quién y de qué es. Asistencia y liquidación, más adelante.
// Todo va bajo /fin/: lo ve y lo opera sólo quien tiene finanzas (auth.js), y la base vuelve a exigirlo al mover plata.
const express = require('express');
const { pool } = require('./db');
const { ErrorUsuario, numero, monto, texto, fecha, h, enTransaccion } = require('./util');

const r = express.Router();

const TIPOS = ['fijo', 'eventual'];
// Lo que cuenta contra el salario base para saber cuánto falta pagar (Fer, 22/12/2026; presentismo desde el 27/12/2026): sueldo,
// adelantos y presentismo; SAC, horas extra, vacaciones y lo demás se muestran pero no bajan el saldo.
const CONTRA_SUELDO = ['sueldo', 'adelanto', 'presentismo'];
const CONCEPTOS = {
  fijo: ['sueldo', 'presentismo', 'adelanto', 'extra', 'sac', 'vacaciones', 'liquidacion_final', 'otro'],
  eventual: ['semana', 'jornal', 'presentismo', 'extra', 'adelanto', 'otro'],
};
// El rubro de cada concepto (por clave: el nombre se puede cambiar en Rubros y reglas). El adelanto es costo el día que se paga, en el
// rubro del sueldo (decisión de Fer, 28/11/2026).
const claveRubro = (tipo, concepto) =>
  ['sac', 'vacaciones'].includes(concepto) ? 'sac_vacaciones'
    : concepto === 'liquidacion_final' ? 'indemnizaciones'
      : tipo === 'eventual' ? 'eventuales' : 'sueldos';
async function rubroDe(c, tipo, concepto) {
  const clave = claveRubro(tipo, concepto);
  const { rows: [x] } = await c.query('SELECT id FROM fin.rubro WHERE clave = $1', [clave]);
  if (!x) throw new ErrorUsuario(`Falta el rubro del sistema "${clave}".`);
  return x.id;
}
// Las claves de los rubros de pagos al personal: lo clasificado así, sin colaborador, está "sin asignar".
const RUBROS_PERSONAL = ['sueldos', 'eventuales', 'sac_vacaciones', 'indemnizaciones'];

const sinAc = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// El rol, de una lista fija (Fer, 28/11/2026; la base lo vuelve a controlar).
const ROLES = ['Supervisor', 'Cajero', 'Camarero', 'Jefe de Cocina', 'Cocinero', 'Ayudante de Cocina', 'Ayudante de Salón', 'Bachero'];
function rol(v) {
  const x = texto(v);
  if (x && !ROLES.includes(x)) throw new ErrorUsuario(`El rol es uno de: ${ROLES.join(', ')}.`);
  return x;
}
function leerColaborador(b) {
  const tipo = texto(b.tipo, { campo: 'el tipo', requerido: true });
  if (!TIPOS.includes(tipo)) throw new ErrorUsuario('El tipo es fijo o eventual.');
  const modalidad = tipo === 'eventual' ? texto(b.modalidad) || 'jornal' : null;
  if (modalidad && !['semana', 'jornal'].includes(modalidad)) throw new ErrorUsuario('Un eventual cobra por semana o por jornal.');
  const cuil = texto(b.cuil) ? String(b.cuil).replace(/\D/g, '') : null;
  const cbu = texto(b.cbu) ? String(b.cbu).replace(/\s/g, '') : null;
  return {
    nombre: texto(b.nombre, { campo: 'el nombre', requerido: true }), cuil, tipo, modalidad,
    sede_id: texto(b.sede_id, { campo: 'el local donde trabaja', requerido: true }),
    // La empresa que le paga (la de la ficha); sin elegir, la del local donde trabaja.
    sociedad_id: texto(b.sociedad_id), puesto: rol(b.puesto),
    ingreso: fecha(b.ingreso, { campo: 'La fecha de ingreso' }), egreso: fecha(b.egreso, { campo: 'La fecha de egreso' }),
    importe_ref: texto(b.importe_ref) ? monto(b.importe_ref, { campo: 'El salario base', positivo: true }) : null,
    cbu, alias: texto(b.alias), notas: texto(b.notas), activo: b.activo !== false,
    // La ficha (Fer, 28/11/2026): recibo de sueldo, documento, domicilio, contacto, categoría y cuenta para transferir.
    con_recibo: b.con_recibo === undefined ? tipo === 'fijo' : b.con_recibo === true,
    dni: texto(b.dni) ? String(b.dni).replace(/\D/g, '') : null, nacimiento: fecha(b.nacimiento, { campo: 'La fecha de nacimiento' }),
    domicilio: texto(b.domicilio), localidad: texto(b.localidad), telefono: texto(b.telefono), email: texto(b.email),
    emergencia: texto(b.emergencia), categoria: texto(b.categoria), banco: texto(b.banco), titular: texto(b.titular),
  };
}
const CAMPOS = ['nombre', 'cuil', 'tipo', 'modalidad', 'sede_id', 'sociedad_id', 'puesto', 'ingreso', 'egreso', 'importe_ref', 'cbu', 'alias', 'notas', 'activo',
  'con_recibo', 'dni', 'nacimiento', 'domicilio', 'localidad', 'telefono', 'email', 'emergencia', 'categoria', 'banco', 'titular'];

// ── Padrón ──
r.get('/fin/colaboradores', h(async (req, res) => {
  // Lo pagado en un período (la lista de Colaboradores): por la fecha de pago (Fer, 28/11/2026: por ahora el gasto va por la fecha de pago; el
  // período que paga queda guardado en cada pago por si cambia el criterio).
  const pd = fecha(req.query.desde, { campo: 'Desde' }), ph = fecha(req.query.hasta, { campo: 'Hasta' });
  const { rows } = await pool.query(
    `SELECT co.*, co.importe_ref::text, s.nombre AS sede, so.nombre AS sociedad, COALESCE(co.sociedad_id, s.sociedad_id) AS empresa_id,
            COALESCE(so.nombre, se.nombre) AS empresa, to_char(co.nacimiento, 'YYYY-MM-DD') AS nacimiento,
            to_char(co.ingreso, 'YYYY-MM-DD') AS ingreso, to_char(co.egreso, 'YYYY-MM-DD') AS egreso,
            p.ultimo, p.ultimo_importe, COALESCE(p.mes, 0)::text AS pagado_mes, COALESCE(p.pagos, 0)::int AS pagos,
            COALESCE(p.periodo, 0)::text AS pagado_periodo, COALESCE(p.pagos_periodo, 0)::int AS pagos_periodo,
            COALESCE(p.sueldo_periodo, 0)::text AS sueldo_periodo,
            (SELECT SUM(o.importe)::text FROM rrhh.orden_pago o WHERE o.colaborador_id = co.id AND o.estado = 'pendiente') AS ordenado,
            (SELECT COUNT(*)::int FROM rrhh.orden_pago o WHERE o.colaborador_id = co.id AND o.estado = 'pendiente') AS ordenes
       FROM rrhh.colaborador co JOIN org.sede s ON s.id = co.sede_id LEFT JOIN org.sociedad so ON so.id = co.sociedad_id
       LEFT JOIN org.sociedad se ON se.id = s.sociedad_id
       LEFT JOIN LATERAL (
         SELECT to_char(max(m.fecha), 'YYYY-MM-DD') AS ultimo,
                (array_agg((m.salida - m.entrada)::text ORDER BY m.fecha DESC, m.id DESC))[1] AS ultimo_importe,
                SUM(m.salida - m.entrada) FILTER (WHERE m.fecha >= date_trunc('month', current_date)) AS mes, COUNT(*) AS pagos,
                SUM(m.salida - m.entrada) FILTER (WHERE m.fecha BETWEEN $1 AND $2) AS periodo,
                COUNT(*) FILTER (WHERE m.fecha BETWEEN $1 AND $2) AS pagos_periodo,
                SUM(m.salida - m.entrada) FILTER (WHERE m.fecha BETWEEN $1 AND $2 AND pg.concepto = ANY($3)) AS sueldo_periodo
           FROM rrhh.pago pg JOIN fin.movimiento_tes m ON m.id = pg.movimiento_id
          WHERE pg.colaborador_id = co.id AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)) p ON true
      ORDER BY co.activo DESC, co.nombre`, [pd, ph || pd, CONTRA_SUELDO]);
  // Con el permiso de órdenes de pago (27/12/2026, Fer) se mira la ficha entera; sólo el alias se cambia.
  res.json({ ok: true, colaboradores: rows, conceptos: CONCEPTOS });
}));

r.post('/fin/colaboradores', h(async (req, res) => {
  const x = leerColaborador(req.body);
  const { rows: [co] } = await pool.query(
    `INSERT INTO rrhh.colaborador (${CAMPOS.join(', ')}) VALUES (${CAMPOS.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`,
    CAMPOS.map(k => x[k]));
  res.status(201).json({ ok: true, id: co.id });
}));

r.put('/fin/colaboradores/:id', h(async (req, res) => {
  const x = leerColaborador(req.body);
  const { rowCount } = await pool.query(
    `UPDATE rrhh.colaborador SET ${CAMPOS.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1::uuid`,
    [req.params.id, ...CAMPOS.map(k => x[k])]);
  if (!rowCount) throw new ErrorUsuario('No existe ese colaborador.', 404);
  res.json({ ok: true });
}));

// ── Tablero (pedido de Fer, 28/11/2026) ──
// Lo pagado en el período, por tipo, concepto, local (el del costo) y colaborador, contra el anterior; los doce meses que terminan en el
// del período, fijos y eventuales; y los colaboradores activos. Filtra por empresa (la de la ficha o la del local donde trabaja; "grupo" =
// sin empresa, los del centro) y por local del costo.
// El tipo (fijo o eventual; Fer, 04/12/2026) va como literal: sale de una lista fija, nunca del texto del pedido.
const tipoDe = q => { const t = texto(q); if (t && !['fijo', 'eventual'].includes(t)) throw new ErrorUsuario('El tipo es fijo o eventual.'); return t; };
// Colaborador y concepto (Fer, 27/12/2026: ver lo pagado a cada persona). Van como literales después de validarlos: el colaborador es un
// uuid y el concepto sale de la lista fija.
const colDe = q => { const t = texto(q); if (t && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) throw new ErrorUsuario('El colaborador no es válido.'); return t; };
const conceptoDe = q => { const t = texto(q); if (t && ![...CONCEPTOS.fijo, ...CONCEPTOS.eventual].includes(t)) throw new ErrorUsuario('El concepto no es válido.'); return t; };
const BASE = (tipo, col, concepto) => `
  WITH p AS (
    SELECT m.id, m.fecha, (m.salida - m.entrada) AS importe, pg.concepto, co.id AS colaborador_id, co.nombre, co.tipo, cl.sede_id, s.nombre AS local
      FROM rrhh.pago pg JOIN fin.movimiento_tes m ON m.id = pg.movimiento_id JOIN rrhh.colaborador co ON co.id = pg.colaborador_id
      JOIN org.sede sc ON sc.id = co.sede_id LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = m.id LEFT JOIN org.sede s ON s.id = cl.sede_id
     WHERE NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
       AND ($1::text IS NULL OR ($1 = 'grupo' AND COALESCE(co.sociedad_id, sc.sociedad_id) IS NULL) OR COALESCE(co.sociedad_id, sc.sociedad_id)::text = $1)
       AND ($2::uuid IS NULL OR cl.sede_id = $2)` + (tipo ? ` AND co.tipo = '${tipo}'` : '') + (col ? ` AND co.id = '${col}'` : '')
  + (concepto ? ` AND pg.concepto = '${concepto}'` : '') + `)`;
r.get('/fin/colaboradores/tablero', h(async (req, res) => {
  const desde = fecha(req.query.desde, { campo: 'Desde', requerido: true }), hasta = fecha(req.query.hasta, { campo: 'Hasta', requerido: true });
  const ad = fecha(req.query.ant_desde, { campo: 'Desde (anterior)' }), ah = fecha(req.query.ant_hasta, { campo: 'Hasta (anterior)' });
  const soc = texto(req.query.sociedad), sede = texto(req.query.sede), f = [soc, sede], tipo = tipoDe(req.query.tipo);
  const col = colDe(req.query.colaborador), concepto = conceptoDe(req.query.concepto), soloCol = col ? ` AND co.id = '${col}'` : '';
  const BASE_TABLERO = BASE(tipo, col, concepto);
  const [tot, conc, loc, cols, meses, act, falta] = await Promise.all([
    pool.query(BASE_TABLERO + `
      SELECT COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4), 0)::text AS total,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4 AND tipo = 'fijo'), 0)::text AS fijos,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4 AND tipo = 'eventual'), 0)::text AS eventuales,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $5 AND $6), 0)::text AS total_ant,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $5 AND $6 AND tipo = 'fijo'), 0)::text AS fijos_ant,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $5 AND $6 AND tipo = 'eventual'), 0)::text AS eventuales_ant,
             COUNT(*) FILTER (WHERE fecha BETWEEN $3 AND $4)::int AS pagos,
             COUNT(DISTINCT colaborador_id) FILTER (WHERE fecha BETWEEN $3 AND $4)::int AS cobraron
        FROM p`, [...f, desde, hasta, ad || desde, ah || desde]),
    pool.query(BASE_TABLERO + ` SELECT concepto, SUM(importe)::text AS total FROM p WHERE fecha BETWEEN $3 AND $4 GROUP BY 1 ORDER BY SUM(importe) DESC`, [...f, desde, hasta]),
    pool.query(BASE_TABLERO + ` SELECT sede_id, COALESCE(local, 'Sin local') AS local, SUM(importe)::text AS total FROM p WHERE fecha BETWEEN $3 AND $4
        GROUP BY 1, 2 ORDER BY SUM(importe) DESC`, [...f, desde, hasta]),
    pool.query(BASE_TABLERO + `
      SELECT colaborador_id, nombre, tipo, COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4), 0)::text AS total,
             COALESCE(SUM(importe) FILTER (WHERE fecha BETWEEN $5 AND $6), 0)::text AS anterior, COUNT(*) FILTER (WHERE fecha BETWEEN $3 AND $4)::int AS pagos
        FROM p GROUP BY 1, 2, 3 HAVING SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4) > 0 ORDER BY SUM(importe) FILTER (WHERE fecha BETWEEN $3 AND $4) DESC`,
      [...f, desde, hasta, ad || desde, ah || desde]),
    pool.query(BASE_TABLERO + `, m AS (SELECT generate_series(date_trunc('month', $3::date) - interval '11 months', date_trunc('month', $3::date), '1 month')::date AS mes)
      SELECT to_char(m.mes, 'YYYY-MM') AS mes, COALESCE(SUM(p.importe) FILTER (WHERE p.tipo = 'fijo'), 0)::text AS fijos,
             COALESCE(SUM(p.importe) FILTER (WHERE p.tipo = 'eventual'), 0)::text AS eventuales
        FROM m LEFT JOIN p ON date_trunc('month', p.fecha) = m.mes GROUP BY m.mes ORDER BY m.mes`, [...f, hasta]),
    pool.query(`SELECT co.tipo, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE co.con_recibo)::int AS con_recibo
        FROM rrhh.colaborador co JOIN org.sede sc ON sc.id = co.sede_id
       WHERE co.activo AND ($1::text IS NULL OR ($1 = 'grupo' AND COALESCE(co.sociedad_id, sc.sociedad_id) IS NULL) OR COALESCE(co.sociedad_id, sc.sociedad_id)::text = $1)
         AND ($2::uuid IS NULL OR co.sede_id = $2)` + (tipo ? ` AND co.tipo = '${tipo}'` : '') + soloCol + ` GROUP BY 1`, f),
    // Lo que falta pagar a los fijos en el mes del "hasta" (Fer, 04/12/2026): salario base menos todo lo pagado en el mes por la fecha
    // de pago, sólo sueldo, adelantos y presentismo (CONTRA_SUELDO), como la columna de Colaboradores; sólo lo positivo. Filtra por el local donde trabaja.
    tipo === 'eventual' || (concepto && !CONTRA_SUELDO.includes(concepto)) ? Promise.resolve({ rows: [{}] }) : pool.query(`
      WITH f AS (
        SELECT co.id, co.importe_ref,
               COALESCE((SELECT SUM(m.salida - m.entrada) FROM rrhh.pago pg JOIN fin.movimiento_tes m ON m.id = pg.movimiento_id
                          WHERE pg.colaborador_id = co.id AND date_trunc('month', m.fecha) = date_trunc('month', $3::date) AND pg.concepto = ANY($4)
                            AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)), 0) AS pagado
          FROM rrhh.colaborador co JOIN org.sede sc ON sc.id = co.sede_id
         WHERE co.activo AND co.tipo = 'fijo' AND co.importe_ref > 0
           AND ($1::text IS NULL OR ($1 = 'grupo' AND COALESCE(co.sociedad_id, sc.sociedad_id) IS NULL) OR COALESCE(co.sociedad_id, sc.sociedad_id)::text = $1)
           AND ($2::uuid IS NULL OR co.sede_id = $2)` + soloCol + `)
      SELECT to_char($3::date, 'YYYY-MM') AS mes, COALESCE(SUM(GREATEST(importe_ref - pagado, 0)), 0)::text AS falta,
             COUNT(*) FILTER (WHERE importe_ref > pagado)::int AS deben, COALESCE(SUM(importe_ref), 0)::text AS masa
        FROM f`, [...f, hasta, CONTRA_SUELDO]),
  ]);
  res.json({ ok: true, ...tot.rows[0], conceptos: conc.rows, locales: loc.rows, colaboradores: cols.rows, meses: meses.rows, activos: act.rows,
    falta_fijos: falta.rows[0].mes ? falta.rows[0] : null });
}));

// ── Pagos ──
const PAGOS_SQL = `
  SELECT pg.movimiento_id, pg.colaborador_id, co.nombre AS colaborador, co.tipo, pg.concepto,
         to_char(pg.desde, 'YYYY-MM-DD') AS desde, to_char(pg.hasta, 'YYYY-MM-DD') AS hasta, pg.jornadas::text, pg.detalle,
         to_char(m.fecha, 'YYYY-MM-DD') AS fecha, (m.salida - m.entrada)::text AS importe, m.concepto AS movimiento, cu.nombre AS cuenta, cu.tipo AS cuenta_tipo,
         s.nombre AS local, ru.nombre AS rubro,
         EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id) AS conciliado,
         EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id) AS anulado
    FROM rrhh.pago pg JOIN rrhh.colaborador co ON co.id = pg.colaborador_id JOIN fin.movimiento_tes m ON m.id = pg.movimiento_id
    JOIN fin.cuenta cu ON cu.id = m.cuenta_id
    LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = m.id LEFT JOIN fin.rubro ru ON ru.id = cl.rubro_id LEFT JOIN org.sede s ON s.id = cl.sede_id`;

r.get('/fin/colaboradores/pagos', h(async (req, res) => {
  const desde = fecha(req.query.desde, { campo: 'Desde' }), hasta = fecha(req.query.hasta, { campo: 'Hasta' });
  const col = texto(req.query.colaborador), soc = texto(req.query.sociedad), sede = texto(req.query.sede), tipo = tipoDe(req.query.tipo);
  const concepto = conceptoDe(req.query.concepto);
  if (req.usuario.finanzas_parte === 'colaboradores' && !col) throw new ErrorUsuario('Elegí el colaborador.');
  const { rows } = await pool.query(PAGOS_SQL + `
     JOIN org.sede sc ON sc.id = co.sede_id
     WHERE ($1::date IS NULL OR m.fecha >= $1) AND ($2::date IS NULL OR m.fecha <= $2) AND ($3::uuid IS NULL OR pg.colaborador_id = $3)
       AND ($4::text IS NULL OR ($4 = 'grupo' AND COALESCE(co.sociedad_id, sc.sociedad_id) IS NULL) OR COALESCE(co.sociedad_id, sc.sociedad_id)::text = $4)
       AND ($5::uuid IS NULL OR cl.sede_id = $5) AND ($6::text IS NULL OR co.tipo = $6) AND ($7::text IS NULL OR pg.concepto = $7)
       AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
     ORDER BY m.fecha DESC, m.id DESC LIMIT 1000`, [desde, hasta, col, soc, sede, tipo, concepto]);
  res.json({ ok: true, pagos: rows });
}));

function leerPago(b, tipo) {
  const concepto = texto(b.concepto, { campo: 'el concepto', requerido: true });
  if (!CONCEPTOS[tipo].includes(concepto)) throw new ErrorUsuario(`Ese concepto no corresponde a un colaborador ${tipo}.`);
  const desde = fecha(b.desde, { campo: 'El inicio del período' }), hasta = fecha(b.hasta, { campo: 'El fin del período' }) || desde;
  if (desde && hasta < desde) throw new ErrorUsuario('El período termina antes de empezar.');
  const jornadas = texto(b.jornadas) ? Number(String(b.jornadas).replace(',', '.')) : null;
  if (jornadas !== null && !(jornadas > 0 && jornadas < 1000)) throw new ErrorUsuario('Las jornadas no son válidas.');
  return { concepto, desde, hasta: desde ? hasta : null, jornadas, detalle: texto(b.detalle) };
}
async function colaborador(c, id) {
  const { rows: [co] } = await c.query('SELECT * FROM rrhh.colaborador WHERE id = $1::uuid', [texto(id, { campo: 'el colaborador', requerido: true })]);
  if (!co) throw new ErrorUsuario('No existe ese colaborador.', 404);
  return co;
}
// Ata un egreso a su colaborador y lo clasifica con el rubro del concepto y el local (el del colaborador, o el elegido).
async function atar(c, movId, co, p, sede) {
  await c.query(`INSERT INTO rrhh.pago (movimiento_id, colaborador_id, concepto, desde, hasta, jornadas, detalle) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [movId, co.id, p.concepto, p.desde, p.hasta, p.jornadas, p.detalle]);
  const rubro = await rubroDe(c, co.tipo, p.concepto);
  await c.query(
    `INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id) VALUES ($1, $2, $3)
     ON CONFLICT (movimiento_id) DO UPDATE SET rubro_id = EXCLUDED.rubro_id, sede_id = EXCLUDED.sede_id, comercio_id = NULL, regla_id = NULL,
       por = org.usuario_actual(), en = now()`, [movId, rubro, sede || co.sede_id]);
}
// Un gasto no se paga desde préstamos de socios (Fer, 23/12/2026): los socios le prestan a la sociedad y ella paga.
const MSG_SOCIOS = 'Un pago no sale de préstamos de socios: si lo pusieron los socios, registrá primero el préstamo (Operaciones de tesorería > Transferir, de PRÉSTAMOS DE SOCIOS a la caja) y pagá desde la caja.';
const NOMBRE_CONCEPTO = { sueldo: 'Sueldo', presentismo: 'Presentismo', adelanto: 'Adelanto', extra: 'Horas extra', sac: 'SAC', vacaciones: 'Vacaciones', semana: 'Semana',
  jornal: 'Jornal', liquidacion_final: 'Liquidación final', otro: 'Pago' };

// Un pago nuevo (en efectivo, casi siempre): el egreso de la cuenta, clasificado, y atado al colaborador.
async function registrarPago(c, b) {
    const co = await colaborador(c, b.colaborador_id);
    const p = leerPago(b, co.tipo);
    const importe = monto(b.importe, { campo: 'El importe', requerido: true, positivo: true });
    const dia = fecha(b.fecha, { campo: 'La fecha de pago', requerido: true });
    const { rows: [cu] } = await c.query('SELECT tipo, activa FROM fin.cuenta WHERE id = $1::uuid', [texto(b.cuenta_id, { campo: 'la cuenta', requerido: true })]);
    if (cu && cu.tipo === 'inversion') throw new ErrorUsuario('Un sueldo no se paga desde una cuenta de inversión.');
    if (cu && cu.tipo === 'socios') throw new ErrorUsuario(MSG_SOCIOS);
    if (!cu || !cu.activa || !['caja', 'banco'].includes(cu.tipo)) throw new ErrorUsuario('Elegí la caja o el banco.');
    const concepto = `${NOMBRE_CONCEPTO[p.concepto]} · ${co.nombre}` + (p.detalle ? ` · ${p.detalle}` : '');
    const cuenta = b.cuenta_id;
    const { rows: [m] } = await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1, $2, 'egreso', 0, $3, $4) RETURNING id`,
      [dia, cuenta, importe, concepto]);
    await atar(c, m.id, co, p, texto(b.sede_id));
    return m.id;
}
r.post('/fin/colaboradores/pagos', h(async (req, res) => {
  const out = await enTransaccion(c => registrarPago(c, req.body));
  res.status(201).json({ ok: true, movimiento_id: out });
}));

// ── Órdenes de pago (Fer, 27/12/2026) ──
// Operaciones arma la orden (efectivo o transferencia, sin cuenta) y finanzas la ejecuta desde una caja o un banco: recién ahí está el
// egreso y el pago del colaborador. Por transferencia hace falta el alias del colaborador.
const MEDIOS = { efectivo: 'Efectivo', transferencia: 'Transferencia' };
r.get('/fin/colaboradores/ordenes', h(async (req, res) => {
  const estado = texto(req.query.estado), col = texto(req.query.colaborador);
  if (estado && !['pendiente', 'ejecutada', 'anulada', 'cerrada'].includes(estado)) throw new ErrorUsuario('Estado no válido.');
  const { rows } = await pool.query(
    `SELECT o.id, o.colaborador_id, co.nombre AS colaborador, co.tipo, co.alias, co.cbu, co.banco, co.titular, o.concepto,
            to_char(o.desde, 'YYYY-MM-DD') AS desde, to_char(o.hasta, 'YYYY-MM-DD') AS hasta, o.jornadas::text, o.detalle, o.importe::text, o.medio,
            o.sede_id, COALESCE(s.nombre, sc.nombre) AS local, o.estado, o.creada_en, COALESCE(uc.nombre, o.creada_por) AS creada_por,
            o.movimiento_id, o.ejecutada_en, COALESCE(ue.nombre, o.ejecutada_por) AS ejecutada_por, cu.nombre AS cuenta, to_char(m.fecha, 'YYYY-MM-DD') AS fecha_pago,
            o.anulada_en, COALESCE(ua.nombre, o.anulada_por) AS anulada_por, o.anulada_motivo
       FROM rrhh.orden_pago o JOIN rrhh.colaborador co ON co.id = o.colaborador_id JOIN org.sede sc ON sc.id = co.sede_id
       LEFT JOIN org.sede s ON s.id = o.sede_id LEFT JOIN fin.movimiento_tes m ON m.id = o.movimiento_id LEFT JOIN fin.cuenta cu ON cu.id = m.cuenta_id
       LEFT JOIN org.usuario uc ON uc.usuario = o.creada_por LEFT JOIN org.usuario ue ON ue.usuario = o.ejecutada_por LEFT JOIN org.usuario ua ON ua.usuario = o.anulada_por
      WHERE ($1::text IS NULL OR o.estado = $1 OR ($1 = 'cerrada' AND o.estado <> 'pendiente' AND COALESCE(o.ejecutada_en, o.anulada_en) > now() - interval '30 days'))
        AND ($2::uuid IS NULL OR o.colaborador_id = $2)
      ORDER BY o.creada_en DESC LIMIT 500`, [estado, col]);
  res.json({ ok: true, ordenes: rows });
}));
r.post('/fin/colaboradores/ordenes', h(async (req, res) => {
  const b = req.body;
  const id = await enTransaccion(async c => {
    const co = await colaborador(c, b.colaborador_id);
    if (!co.activo) throw new ErrorUsuario(`${co.nombre} está inactivo.`);
    const p = leerPago(b, co.tipo);
    const importe = monto(b.importe, { campo: 'El importe', requerido: true, positivo: true });
    const medio = texto(b.medio, { campo: 'cómo se paga', requerido: true });
    if (!MEDIOS[medio]) throw new ErrorUsuario('Se paga en efectivo o por transferencia.');
    if (medio === 'transferencia' && !co.alias) throw new ErrorUsuario(`Para pagarle por transferencia falta el alias de ${co.nombre}: cargalo en su ficha.`);
    const { rows: [o] } = await c.query(
      `INSERT INTO rrhh.orden_pago (colaborador_id, concepto, desde, hasta, jornadas, detalle, importe, medio, sede_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [co.id, p.concepto, p.desde, p.hasta, p.jornadas, p.detalle, importe, medio, texto(b.sede_id)]);
    return o.id;
  });
  res.status(201).json({ ok: true, id });
}));
async function ordenPendiente(c, id) {
  const { rows: [o] } = await c.query('SELECT * FROM rrhh.orden_pago WHERE id = $1 FOR UPDATE', [numero(id, { campo: 'la orden', requerido: true })]);
  if (!o) throw new ErrorUsuario('No existe esa orden de pago.', 404);
  if (o.estado !== 'pendiente') throw new ErrorUsuario(`La orden de pago ya está ${o.estado}.`);
  return o;
}
// Ejecutar (sólo finanzas completo: lo controlan la app y la base): el pago desde la caja o el banco elegido, con la fecha elegida.
r.post('/fin/colaboradores/ordenes/:id/ejecutar', h(async (req, res) => {
  if (req.usuario.finanzas_parte) throw new ErrorUsuario('Ejecutar una orden de pago es de finanzas.', 403);
  const mov = await enTransaccion(async c => {
    const o = await ordenPendiente(c, req.params.id);
    const fmt = d => d && (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    const m = await registrarPago(c, { colaborador_id: o.colaborador_id, concepto: o.concepto, desde: fmt(o.desde), hasta: fmt(o.hasta),
      jornadas: o.jornadas, detalle: o.detalle, importe: String(Number(o.importe)), sede_id: o.sede_id, cuenta_id: req.body.cuenta_id, fecha: req.body.fecha });
    await c.query(`UPDATE rrhh.orden_pago SET estado = 'ejecutada', movimiento_id = $2 WHERE id = $1`, [o.id, m]);
    return m;
  });
  res.json({ ok: true, movimiento_id: mov });
}));
r.post('/fin/colaboradores/ordenes/:id/anular', h(async (req, res) => {
  await enTransaccion(async c => {
    const o = await ordenPendiente(c, req.params.id);
    await c.query(`UPDATE rrhh.orden_pago SET estado = 'anulada', anulada_motivo = $2 WHERE id = $1`,
      [o.id, texto(req.body.motivo, { campo: 'el motivo', requerido: true })]);
  });
  res.json({ ok: true });
}));
// El alias, lo único de la ficha que cambia quien arma órdenes (para pagarle por transferencia).
r.put('/fin/colaboradores/:id/alias', h(async (req, res) => {
  const alias = texto(req.body.alias);
  if (alias && !/^[A-Za-z0-9.-]{6,20}$/.test(alias)) throw new ErrorUsuario('El alias tiene de 6 a 20 letras, números, punto o guion.');
  const { rowCount } = await pool.query('UPDATE rrhh.colaborador SET alias = $2 WHERE id = $1::uuid', [texto(req.params.id, { requerido: true }), alias]);
  if (!rowCount) throw new ErrorUsuario('No existe ese colaborador.', 404);
  res.json({ ok: true });
}));

// Atar a un colaborador un egreso que ya está registrado (desde el extracto, o un gasto de Fudo).
async function vincular(c, b) {
  const mov = numero(b.movimiento_id, { campo: 'el movimiento', requerido: true });
  const { rows: [m] } = await c.query(
    `SELECT m.*, EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id) AS anulado FROM fin.movimiento_tes m WHERE m.id = $1 FOR UPDATE`, [mov]);
  if (!m || m.anulado || m.tipo !== 'egreso' || !(Number(m.salida) > 0)) throw new ErrorUsuario('Sólo se ata a un colaborador un egreso vigente.');
  const co = await colaborador(c, b.colaborador_id);
  await atar(c, mov, co, leerPago(b, co.tipo), texto(b.sede_id));
}
r.post('/fin/colaboradores/vincular', h(async (req, res) => {
  await enTransaccion(c => vincular(c, req.body));
  res.json({ ok: true });
}));

// Corregir de quién o de qué es un pago (no mueve plata).
r.put('/fin/colaboradores/pagos/:mov', h(async (req, res) => {
  const mov = numero(req.params.mov, { campo: 'el pago', requerido: true });
  await enTransaccion(async c => {
    const { rowCount } = await c.query('DELETE FROM rrhh.pago WHERE movimiento_id = $1', [mov]);
    if (!rowCount) throw new ErrorUsuario('Ese pago no existe.', 404);
    await vincular(c, { ...req.body, movimiento_id: mov });
  });
  res.json({ ok: true });
}));

// Desatar (el egreso queda como estaba, con su rubro) o anular (sólo un pago que no está conciliado con el extracto: el egreso se anula
// y la plata vuelve a la cuenta).
r.delete('/fin/colaboradores/pagos/:mov', h(async (req, res) => {
  const mov = numero(req.params.mov, { campo: 'el pago', requerido: true });
  const anular = req.body && req.body.anular === true;
  await enTransaccion(async c => {
    const { rows: [m] } = await c.query(
      `SELECT m.*, EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id) AS conciliado
         FROM rrhh.pago pg JOIN fin.movimiento_tes m ON m.id = pg.movimiento_id WHERE pg.movimiento_id = $1 FOR UPDATE OF pg`, [mov]);
    if (!m) throw new ErrorUsuario('Ese pago no existe.', 404);
    if (anular) {
      if (m.conciliado) throw new ErrorUsuario('El pago está conciliado con el extracto: no se anula desde acá (deshacelo en Proceso de egresos).');
      await c.query(`INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
                     VALUES ($1, $2, 'anulacion', $3, $4, $5, $6)`,
        [m.fecha, m.cuenta_id, m.salida, m.entrada, 'Anula: ' + (m.concepto || 'pago al personal'), m.id]);
    }
    await c.query('DELETE FROM rrhh.pago WHERE movimiento_id = $1', [mov]);
  });
  res.json({ ok: true });
}));

// ── Pagos sin asignar ──
// Lo clasificado como pago al personal (sueldos, eventuales, SAC y vacaciones, indemnizaciones) desde el 01/11/2026 (octubre está
// cerrado, decisión de Fer) que todavía no tiene colaborador. Se propone el nombre: en el banco, el destinatario ("Sueldo - Lautaro
// Gabriel Velazquez"); en un gasto de Fudo, la descripción ("PAGO DE LA SEMANA A DANIEL PARRILLERO"), contra los colaboradores cargados.
const DESDE_ASIGNAR = '2026-11-01';
// En Fudo la descripción es libre ("PAGO DE LA SEMANA A DANIEL PARRILLERO", "horas extras de alcelmo dia de Halloween"): se le sacan
// las palabras de relleno y queda el nombre ("Daniel"), que Fer revisa.
const RELLENO = new Set(('pago pagos oago de del la las los el al a en su que le y mas con por para dia dias día días trabajado trabajados trabajada semana ' +
  'semanal semanas hs horas hora extra extras sueldo presentismo cuenta moza mozo nueva nuevo bachero bachera bodegon parrillero parrillera cocinero ' +
  'cocinera ayudante finde fin lunes martes miercoles jueves viernes sabado domingo franco mediodia medio debia pasada pasado halloween adelanto jornal ' +
  'personal empleado empleada').split(' '));
const titulo = t => t.toLowerCase().replace(/(^|\s)\p{L}/gu, x => x.toUpperCase());
function nombreDelPago(concepto) {
  const s = String(concepto || '');
  if (/^Fudo (pago|gasto) #/i.test(s)) {
    const ws = s.split(' · ').at(-1).replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(w => w && !RELLENO.has(sinAc(w)));
    return titulo(ws.join(' ')) || s.split(' · ').at(-1).trim();
  }
  return titulo(s.replace(/^sueldo\s*-\s*/i, '').split(' · ')[0].trim());
}
r.get('/fin/colaboradores/sin-asignar', h(async (req, res) => {
  const desde = fecha(req.query.desde, { campo: 'Desde' }) || DESDE_ASIGNAR;
  const [{ rows }, { rows: cols }] = await Promise.all([
    pool.query(
      `SELECT m.id AS movimiento_id, to_char(m.fecha, 'YYYY-MM-DD') AS fecha, m.salida::text AS importe, m.concepto, cu.nombre AS cuenta,
              ru.clave AS rubro_clave, ru.nombre AS rubro, cl.sede_id, s.nombre AS local
         FROM fin.movimiento_tes m JOIN fin.clasificacion cl ON cl.movimiento_id = m.id JOIN fin.rubro ru ON ru.id = cl.rubro_id
         JOIN fin.cuenta cu ON cu.id = m.cuenta_id LEFT JOIN org.sede s ON s.id = cl.sede_id
        WHERE ru.clave = ANY($2::text[]) AND m.fecha >= $1 AND m.tipo = 'egreso' AND m.salida > 0
          AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
          AND NOT EXISTS (SELECT 1 FROM rrhh.pago pg WHERE pg.movimiento_id = m.id)
        ORDER BY m.fecha, m.id`, [desde, RUBROS_PERSONAL]),
    pool.query('SELECT id, nombre FROM rrhh.colaborador WHERE activo'),
  ]);
  // El colaborador que nombra el pago: su nombre completo, o una palabra de su nombre (de 4 letras o más) que sólo tiene él.
  const palabras = cols.map(co => ({ id: co.id, full: sinAc(co.nombre), ws: sinAc(co.nombre).split(/\s+/).filter(w => w.length >= 4) }));
  const out = rows.map(p => {
    const nombre = nombreDelPago(p.concepto), n = ` ${sinAc(nombre).replace(/[^a-z0-9]+/g, ' ')} `;
    let sug = palabras.find(x => n.includes(` ${x.full} `));
    if (!sug) {
      const cand = palabras.filter(x => x.ws.some(w => n.includes(` ${w} `)));
      if (cand.length === 1) sug = cand[0];
    }
    return { ...p, nombre, colaborador_id: sug ? sug.id : null };
  });
  res.json({ ok: true, desde, pagos: out });
}));

// Asignar en bloque: cada pago a un colaborador existente o a uno nuevo (que se crea una sola vez por nombre). Uno por uno, en su
// transacción: lo que falla se informa y lo demás queda.
r.post('/fin/colaboradores/asignar', h(async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length || items.length > 300) throw new ErrorUsuario('Elegí entre 1 y 300 pagos.');
  const creados = new Map(), hechos = [], errores = [];
  for (const it of items) {
    try {
      await enTransaccion(async c => {
        let colId = texto(it.colaborador_id);
        if (!colId && it.nuevo) {
          const x = leerColaborador(it.nuevo), k = sinAc(x.nombre).trim();
          colId = creados.get(k);
          if (!colId) {
            const { rows: [ya] } = await c.query('SELECT id FROM rrhh.colaborador WHERE activo AND lower(btrim(nombre)) = lower(btrim($1))', [x.nombre]);
            colId = ya ? ya.id : (await c.query(
              `INSERT INTO rrhh.colaborador (${CAMPOS.join(', ')}) VALUES (${CAMPOS.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`,
              CAMPOS.map(kk => x[kk]))).rows[0].id;
          }
          it._nuevo = k;
        }
        if (!colId) throw new ErrorUsuario('Falta el colaborador.');
        await vincular(c, { ...it, colaborador_id: colId });
        it._col = colId;
      });
      // El colaborador creado queda para los siguientes del mismo nombre recién cuando su transacción confirmó.
      if (it._nuevo) creados.set(it._nuevo, it._col);
      hechos.push({ movimiento_id: it.movimiento_id, colaborador_id: it._col });
    } catch (e) {
      errores.push({ movimiento_id: it.movimiento_id, error: e instanceof ErrorUsuario ? e.message : require('./util').errorBase(e) });
    }
  }
  res.json({ ok: true, hechos, errores, nuevos: creados.size });
}));

module.exports = r;
