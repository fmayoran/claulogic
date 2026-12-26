// API de tesorería: cuentas (bancos, cajas, cartera), movimientos, arqueos, cheques, órdenes de pago
// y conciliación bancaria. Todo /fin exige permiso de finanzas (auth.js); lo que mueve plata lo
// vuelve a verificar la base, que es donde se asientan los movimientos.
const express = require('express');
const { pool } = require('./db');
const { ErrorUsuario, numero, monto, texto, fecha, h, enTransaccion } = require('./util');
const { aplicarReglas, crearRegla, rubroValido } = require('./resultados');
const crypto = require('./crypto');
const pago24 = require('./pago24');
// Plata exacta en centavos (BigInt) para sumar importes en texto sin pasar por float.
const centavos = v => { const s = String(v), neg = s.startsWith('-'), [e, d = ''] = s.replace('-', '').split('.'); const c = BigInt(e || '0') * 100n + BigInt((d + '00').slice(0, 2)); return neg ? -c : c; };
const deCentavos = c => { const a = c < 0n ? -c : c; return (c < 0n ? '-' : '') + String(a / 100n) + '.' + String(a % 100n).padStart(2, '0'); };

const r = express.Router();

const nroOP = n => 'OP-' + String(n).padStart(6, '0');
const nroComp = c => `${{ factura: 'FC', nota_debito: 'ND', nota_credito: 'NC' }[c.tipo]} ${c.letra} ${String(c.punto_venta).padStart(5, '0')}-${String(c.numero).padStart(8, '0')}`;
const importe = (v, campo) => monto(v, { campo, requerido: true, positivo: true });

// ── Cuentas ──────────────────────────────────────────────────────────────────────────────────
// ?al=AAAA-MM-DD: el saldo de cada cuenta a esa fecha (el tablero por período, Fer 19/11/2026); lo demás, de hoy.
r.get('/fin/cuentas', h(async (req, res) => {
  const al = fecha(req.query.al, { campo: 'La fecha' });
  const { rows } = await pool.query(
    `SELECT c.id, c.nombre, c.tipo, c.sede_id, s.nombre AS sede, c.sociedad_id, so.nombre AS sociedad, c.banco, c.numero, c.cbu, c.alias, c.activa,
            CASE WHEN $1::date IS NULL THEN sc.saldo
                 ELSE (SELECT COALESCE(SUM(m.entrada - m.salida), 0) FROM fin.movimiento_tes m WHERE m.cuenta_id = c.id AND m.fecha <= $1::date) END::text AS saldo,
            sc.ultimo_movimiento,
            COALESCE((SELECT SUM(importe) FROM fin.cheque ch WHERE ch.cuenta_id = c.id AND ch.tipo = 'propio' AND ch.estado = 'emitido'), 0)::text AS cheques_pendientes,
            (sc.saldo - COALESCE((SELECT SUM(importe) FROM fin.cheque ch WHERE ch.cuenta_id = c.id AND ch.tipo = 'propio' AND ch.estado = 'emitido'), 0))::text AS proyectado,
            (SELECT COUNT(*)::int FROM fin.extracto_linea l WHERE l.cuenta_id = c.id AND l.compensa_a IS NULL AND l.descartada IS NULL
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS lineas_sin_conciliar,
            -- Para qué es la cuenta: la "a acreditar" de un procesador, donde deposita uno, o el efectivo de un punto de venta.
            (SELECT pr.nombre FROM fin.procesador pr WHERE pr.cuenta_id = c.id LIMIT 1) AS procesador_pendiente,
            (SELECT string_agg(pr.nombre, ', ' ORDER BY pr.nombre) FROM fin.procesador pr WHERE pr.cuenta_acredita_id = c.id) AS procesador_deposita,
            (SELECT i.nombre FROM pos.integracion i WHERE i.cuenta_efectivo_id = c.id ORDER BY i.sistema = 'pedidosya' LIMIT 1) AS punto_venta
       FROM fin.cuenta c
       JOIN fin.saldo_cuenta sc ON sc.cuenta_id = c.id
       LEFT JOIN org.sede s ON s.id = c.sede_id LEFT JOIN org.sociedad so ON so.id = c.sociedad_id
      ORDER BY c.activa DESC, CASE c.tipo WHEN 'banco' THEN 1 WHEN 'caja' THEN 2 ELSE 3 END, s.nombre NULLS FIRST, c.nombre`, [al]);
  res.json({ ok: true, cuentas: rows });
}));

// Lo cobrado con cada procesador que todavía no llegó a la cuenta donde deposita, por punto de venta: los cobros ya
// procesados, sin acreditar con el extracto ni en un lote confirmado. Para el tablero de Cajas y bancos, que lo reparte por la
// filial del punto de venta: una cuenta de cobro compartida (la cafetería y el bodegón de SORELLE) no es toda de la filial de la cuenta.
// Liquidaciones semanales de PedidosYa con el lote esperado (pedido de Fer, 10/11/2026: "esperando el banco" sumaba el neto por
// pedido y no descontaba la publicidad, el IVA y las percepciones de las facturas, ya asentados como egresos de "a acreditar").
// Lo que va a llegar de cada punto de venta es su neto por pedido menos los costos de la liquidación de su sede (asentados por
// tienda, así que es exacto); lo que no tenga sede se reparte por el neto. Cada cobro lleva su parte, prorrateada sin perder
// centavos. Devuelve, por pago, la parte, y por liquidación y sede, el desglose por rubro.
const prorratear = (vals, total) => {
  const S = vals.reduce((a, b) => a + b, 0n);
  if (S === 0n) return vals.map((_, i) => i === vals.length - 1 ? total : 0n);
  const red = (a, b) => { const q = a / b, r = a % b; return r * 2n >= b ? q + 1n : r * 2n <= -b ? q - 1n : q; };
  let acc = 0n, prev = 0n;
  return vals.map(v => { acc += v; const x = red(acc * total, S); const out = x - prev; prev = x; return out; });
};
async function liquidacionesEsperadas(pagos) {
  const { rows: liqs } = await pool.query(
    `SELECT li.id, li.lote_id, to_char(li.desde, 'YYYY-MM-DD') AS desde, to_char(li.hasta, 'YYYY-MM-DD') AS hasta,
            to_char(li.fecha_pago, 'YYYY-MM-DD') AS fecha_pago, lo.neto::text AS lote_neto
       FROM fin.liquidacion li JOIN fin.lote lo ON lo.id = li.lote_id WHERE lo.movimiento_id IS NULL AND NOT li.fuera_gestion`);
  const parte = new Map(), desglose = new Map();
  if (!liqs.length) return { parte, desglose, liq: new Map() };
  const { rows: costos } = await pool.query(
    `SELECT lc.liquidacion_id, cl.sede_id, COALESCE(r.nombre, 'Otros') AS rubro, SUM(m.salida - m.entrada)::text AS costo
       FROM fin.liquidacion_costo lc JOIN fin.movimiento_tes m ON m.id = lc.movimiento_id
       LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = m.id LEFT JOIN fin.rubro r ON r.id = cl.rubro_id
      WHERE lc.liquidacion_id = ANY($1::uuid[]) GROUP BY 1, 2, 3`, [liqs.map(l => l.id)]);
  const liq = new Map(liqs.map(l => [l.lote_id, l]));
  for (const l of liqs) {
    const ps = pagos.filter(p => p.lote_id === l.lote_id);
    if (!ps.length) continue;
    const sedes = [...new Set(ps.map(p => p.sede_id))];
    const netoSede = sedes.map(sd => ps.filter(p => p.sede_id === sd).reduce((a, p) => a + centavos(p.neto ?? p.importe), 0n));
    const cs = costos.filter(c => c.liquidacion_id === l.id);
    const costoSede = sedes.map(sd => cs.filter(c => c.sede_id === sd).reduce((a, c) => a + centavos(c.costo), 0n));
    // Lo que no quedó en una sede de estos cobros se reparte por el neto, así las partes suman el lote.
    const objetivo = sedes.map((_, i) => netoSede[i] - costoSede[i]);
    const resto = prorratear(netoSede, centavos(l.lote_neto) - objetivo.reduce((a, b) => a + b, 0n));
    sedes.forEach((sd, i) => {
      const xs = ps.filter(p => p.sede_id === sd);
      const partes = prorratear(xs.map(p => centavos(p.neto ?? p.importe)), objetivo[i] + resto[i]);
      xs.forEach((p, j) => parte.set(p.pago_id, partes[j]));
      const rub = new Map();
      for (const c of cs.filter(c => c.sede_id === sd)) rub.set(c.rubro, (rub.get(c.rubro) || 0n) + centavos(c.costo));
      if (resto[i]) rub.set('Otros', (rub.get('Otros') || 0n) - resto[i]);
      desglose.set(l.id + '|' + sd, { neto_pedidos: netoSede[i], costos: [...rub].map(([rubro, c]) => ({ rubro, costo: c })), a_cobrar: objetivo[i] + resto[i] });
    });
  }
  return { parte, desglose, liq };
}

r.get('/fin/tesoreria/por-acreditar', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT COALESCE(po.id, pr.id) AS procesador_id, COALESCE(po.nombre, pr.nombre) AS procesador, pr.cuenta_id, pr.id AS procesador_carga_id,
            pr.nombre AS procesador_carga, i.id AS integracion_id, i.nombre AS punto_venta, i.sede_id,
            (SELECT s.sociedad_id FROM org.sede s WHERE s.id = i.sede_id) AS sociedad_id,
            COUNT(*)::int AS pagos, SUM(CASE WHEN p.costos IS NOT NULL THEN p.neto ELSE p.importe END)::text AS importe, to_char(MIN(t.dia), 'YYYY-MM-DD') AS desde,
            COUNT(*) FILTER (WHERE p.lote_id IS NOT NULL)::int AS en_lote
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
       -- El procesador por el que pasó según su portal (lo de "Pago24 Acepto" se carga en Fudo como Pago24): la plata está en el
       -- "a acreditar" del procesador con que se cargó (cuenta_id), pero llega a la cuenta del otro.
       LEFT JOIN fin.operacion_portal o ON o.ticket_pago_id = p.id
             AND (o.procesador_id = pr.id OR (SELECT x.cobros_de FROM fin.procesador x WHERE x.id = o.procesador_id) = pr.id)
       LEFT JOIN fin.procesador po ON po.id = o.procesador_id
      WHERE p.cobro_id IS NOT NULL AND NOT p.anulado AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
        AND (p.lote_id IS NULL OR EXISTS (SELECT 1 FROM fin.lote l WHERE l.id = p.lote_id AND l.movimiento_id IS NULL))
      GROUP BY 1, 2, 3, 4, 5, i.id, i.nombre ORDER BY 2, i.nombre`);
  // Las semanas de PedidosYa ya liquidadas: lo que va a llegar es lo de la liquidación, no el neto por pedido.
  const { rows: enLiq } = await pool.query(
    `SELECT p.id AS pago_id, p.lote_id, p.importe::text, p.neto::text, i.sede_id, i.id AS integracion_id, mp.procesador_id
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
      WHERE p.lote_id IN (SELECT li.lote_id FROM fin.liquidacion li JOIN fin.lote lo ON lo.id = li.lote_id WHERE lo.movimiento_id IS NULL AND NOT li.fuera_gestion)`);
  const { parte } = await liquidacionesEsperadas(enLiq);
  for (const p of enLiq) {
    const r = rows.find(x => x.procesador_id === p.procesador_id && x.integracion_id === p.integracion_id);
    if (r && parte.has(p.pago_id)) r.importe = deCentavos(centavos(r.importe) - centavos(p.neto ?? p.importe) + parte.get(p.pago_id));
  }
  res.json({ ok: true, por_acreditar: rows });
}));

// Cuándo entra lo que falta acreditar (los mismos cobros que /por-acreditar), por fecha y por el neto. Fudo Pagos informa
// por cobro la fecha de liquidación y el neto: eso es INFORMADO, y un lote esperado entra el día de su liquidación. Para
// los demás se ESTIMA con lo que ya se acreditó: la demora es la mediana de días entre la venta y el depósito (extracto o
// lote confirmado) del mismo procesador y tipo de operación, o del procesador si ese tipo no tiene historia; el neto,
// con el costo real por tipo (`resumenProcesador`). Sin historia, la fecha es el día siguiente a la venta y el neto, el
// bruto. Lo que debía entrar antes de hoy y no llegó va aparte, atrasado. No guarda nada: se deriva cada vez.
const sumarDias = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// Días desde la venta (o su liquidación) hasta que un cobro que no apareció en el extracto pasa a "para revisar".
const INMEDIATOS = ['qr', 'transferencia', 'online', 'otro'];
// Los procesadores cuyos cobros pueden llegar a la cuenta $1: los que depositan en ella y aquellos cuyos cobros recibe uno de ellos
// (`cobros_de`; 29/11/2026: lo cobrado por "Pago24 Acepto" se carga en Fudo como Pago24).
const PROCS_CUENTA = `(SELECT x.id FROM fin.procesador x WHERE x.cuenta_acredita_id = $1::uuid
                       UNION SELECT x.cobros_de FROM fin.procesador x WHERE x.cuenta_acredita_id = $1::uuid AND x.cobros_de IS NOT NULL)`;
// Un cobro cuya operación del portal es de un procesador que deposita en otra cuenta (lo de "Pago24 Acepto" cargado en Fudo como
// Pago24) no se parea con una línea de la cuenta del parámetro n, aunque coincida el importe (30/11/2026: una transferencia del
// 29/11 en la 210973 tomó el crédito de Acepto #2625 del mismo importe).
// Un pago en $0 (un "SIN NOMBRE" vacío de Maxirest; Fer, 02/12/2026) no tiene nada que acreditar: no aparece como pendiente. Los de
// PedidosYa en $0 con costos (cancelaciones) sí cuentan: llevan el cargo o la compensación a la liquidación.
const SIN_OP_AJENA = n => `NOT EXISTS (SELECT 1 FROM fin.operacion_portal oa JOIN fin.procesador xa ON xa.id = oa.procesador_id
                 WHERE oa.ticket_pago_id = p.id AND xa.cuenta_acredita_id IS DISTINCT FROM $` + n + `::uuid)`;
// Mercado Pago: un QR (o un cobro online, o un crédito en el Point) puede pagarse con una tarjeta de crédito cargada en la app, y
// entonces Mercado Pago lo libera a plazo, no en el momento (pedido de Fer, 18/11/2026: en SORELLE se liberaron QR hasta 10 días
// después, y tres que se dieron por perdidos llegaron después). Esos cobros esperan 12 días antes de pasar a "para revisar".
// "otro" también (29/11/2026): es el SIN NOMBRE de Maxirest, casi siempre un QR, y en SORELLE se liberaba a los 10 días como los QR
// pagados con tarjeta; con 1 día de margen llenaba "Cobros que no aparecen en el extracto".
// Desde el 02/12/2026 (pedido de Fer: a los 12 días ya no se puede rastrear) sólo el crédito del Point espera solo; un QR, online u
// "otro" se revisa al día siguiente como cualquier cobro en el momento, y quien revisa confirma "se pagó con tarjeta"
// (`pos.ticket_pago.a_plazo_en`, `CONFIRMAR_PLAZO_MP`): recién ahí espera los 12 días.
const A_PLAZO_MP = ['credito'], CONFIRMAR_PLAZO_MP = ['qr', 'online', 'otro'], MARGEN_MP = 12;
const aPlazoMP = (tipo, marca, confirmado) => marca === 'mercadopago' && (A_PLAZO_MP.includes(tipo) || (!!confirmado && CONFIRMAR_PLAZO_MP.includes(tipo)));
const margenRevisar = (tipo, marca, confirmado) => aPlazoMP(tipo, marca, confirmado) ? MARGEN_MP : INMEDIATOS.includes(tipo) ? 1 : 4;
async function porCobrar({ porSede = false, detalle = false } = {}) {
  const [{ rows: [{ hoy }] }, { rows: pagos }, { rows: demoras }, { rows: procs }, { rows: exts }] = await Promise.all([
    pool.query(`SELECT to_char(current_date, 'YYYY-MM-DD') AS hoy`),
    pool.query(
      `SELECT COALESCE(po.id, pr.id) AS procesador_id, COALESCE(po.nombre, pr.nombre) AS procesador, pr.id AS procesador_carga, pr.marca, COALESCE(po.cuenta_acredita_id, pr.cuenta_acredita_id) AS cuenta_acredita_id, i.nombre AS punto_venta, i.sede_id,
              (SELECT s.sociedad_id FROM org.sede s WHERE s.id = i.sede_id) AS sociedad_id, COALESCE(o.tipo_operacion, mp.tipo_operacion) AS tipo_operacion, to_char(t.dia, 'YYYY-MM-DD') AS dia,
              to_char(o.liquida_el, 'YYYY-MM-DD') AS op_liquida, o.neto::text AS op_neto,
              p.importe::text, p.neto::text, to_char(COALESCE(l.fecha, p.liquida_el), 'YYYY-MM-DD') AS liquida_el, l.id IS NOT NULL AS en_lote,
              p.costos IS NOT NULL AS con_costos, p.a_plazo_en IS NOT NULL AS a_plazo_ok, t.id AS ticket_id, t.id_externo, to_char(t.abierto_en, 'HH24:MI') AS hora, t.total::text AS total, p.id AS pago_id, (i.cuenta_efectivo_id IS NOT NULL) AS con_efectivo,
              (SELECT mo.nombre FROM pos.medio mo WHERE mo.id = p.medio_original_id) AS medio_original, m.nombre AS medio, i.sistema, p.lote_id
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
         JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
         LEFT JOIN fin.lote l ON l.id = p.lote_id
         -- La operación del portal (Pago24) del cobro: fecha y neto informados, y la cuenta del procesador del portal (lo de "Pago24
         -- Acepto" se carga en Fudo como Pago24 y deposita en la cuenta de Acepto).
         LEFT JOIN fin.operacion_portal o ON o.ticket_pago_id = p.id
               AND (o.procesador_id = pr.id OR (SELECT x.cobros_de FROM fin.procesador x WHERE x.id = o.procesador_id) = pr.id)
         LEFT JOIN fin.procesador po ON po.id = o.procesador_id
        WHERE p.cobro_id IS NOT NULL AND NOT p.anulado AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL) AND (p.lote_id IS NULL OR l.movimiento_id IS NULL)`),
    pool.query(
      `WITH h AS (
         SELECT mp.procesador_id, mp.tipo_operacion, (x.fecha - t.dia) AS d
           FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
           JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.extracto_linea x ON x.id = p.acreditado_linea_id
          WHERE NOT p.anulado
         UNION ALL
         SELECT mp.procesador_id, mp.tipo_operacion, (mv.fecha - t.dia)
           FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
           JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.lote lo ON lo.id = p.lote_id JOIN fin.movimiento_tes mv ON mv.id = lo.movimiento_id
          WHERE NOT p.anulado)
       SELECT procesador_id, tipo_operacion, percentile_disc(0.5) WITHIN GROUP (ORDER BY d) AS dias, COUNT(*)::int AS muestras
         FROM h WHERE d >= 0 GROUP BY GROUPING SETS ((procesador_id, tipo_operacion), (procesador_id))`),
    pool.query('SELECT id, nombre, marca, cuenta_acredita_id FROM fin.procesador WHERE cuenta_acredita_id IS NOT NULL'),
    // Hasta dónde llega el extracto de cada cuenta donde deposita un procesador: lo que se esperaba antes de esa fecha y no
    // apareció hay que revisarlo; lo de después, todavía no puede estar.
    pool.query(`SELECT c.id, c.nombre, to_char(MAX(e.hasta), 'YYYY-MM-DD') AS hasta FROM fin.cuenta c
                  LEFT JOIN fin.extracto e ON e.cuenta_id = c.id
                 WHERE c.id IN (SELECT cuenta_acredita_id FROM fin.procesador WHERE cuenta_acredita_id IS NOT NULL) GROUP BY c.id`),
  ]);
  const extDe = new Map(exts.map(e => [e.id, e]));
  const { parte, desglose, liq: liqDe } = await liquidacionesEsperadas(pagos);
  const det = new Map();
  // Costo real por tipo de operación (en centésimos de punto), del resumen de cada procesador; sin tipo, el del procesador.
  const costo = new Map();
  for (const pr of procs) {
    // Una transferencia directa no tiene costo (el resumen de la cuenta es el del procesador principal del banco).
    if (pr.marca === 'transferencia') { costo.set(pr.id + '|', 0n); continue; }
    const rs = await resumenProcesador(pr.cuenta_acredita_id);
    const acc = new Map();
    for (const c of rs ? rs.costos : []) for (const k of [c.tipo_operacion, '']) {
      const a = acc.get(k) || { b: 0n, c: 0n }; a.b += centavos(c.bruto); a.c += centavos(c.costo); acc.set(k, a);
    }
    for (const [k, a] of acc) if (a.b > 0n) costo.set(pr.id + '|' + k, a.c * 10000n / a.b);
  }
  const demora = new Map(demoras.map(d => [d.procesador_id + '|' + (d.tipo_operacion || ''), { dias: Number(d.dias), muestras: d.muestras }]));
  const usadas = new Map();
  const dias = new Map(), atrasado = new Map();
  let tot = { pagos: 0, bruto: 0n, neto: 0n };
  for (const p of pagos) {
    let fecha, neto, fuente;
    const bruto = centavos(p.importe);
    if (p.liquida_el && p.neto != null) { fecha = p.liquida_el; neto = centavos(p.neto); fuente = 'informado'; }
    else if (p.op_liquida && p.op_neto != null) { fecha = p.op_liquida; neto = centavos(p.op_neto); fuente = 'informado'; }
    else {
      // La demora y el costo, de la historia del procesador con que se cargó el cobro.
      const dm = demora.get(p.procesador_carga + '|' + p.tipo_operacion) || demora.get(p.procesador_carga + '|');
      const cp = costo.get(p.procesador_carga + '|' + p.tipo_operacion) ?? costo.get(p.procesador_carga + '|') ?? null;
      // PedidosYa liquida por semana (lunes a domingo) y procesa el pago el viernes de la semana siguiente a la próxima (12 días
      // después del domingo); el banco puede tardar hasta 72 h hábiles (portal de CORTAFUEGO, 08/11/2026: 26/10 al 01/11 → 13/11).
      const peya = p.marca === 'pedidosya' && !p.liquida_el;
      fecha = p.liquida_el || (peya ? sumarDias(p.dia, (7 - new Date(p.dia + 'T00:00:00Z').getUTCDay()) % 7 + 12) : sumarDias(p.dia, dm ? dm.dias : 1));
      // Con el neto informado por pago (PedidosYa, sin fecha de liquidación), el neto es ése.
      neto = p.neto != null ? centavos(p.neto) : cp == null ? bruto : bruto - bruto * cp / 10000n;
      fuente = peya ? 'calendario' : dm ? 'estimado' : 'sin_historia';
      const k = p.procesador + '|' + p.tipo_operacion;
      if (!usadas.has(k)) usadas.set(k, { procesador: p.procesador, tipo_operacion: p.tipo_operacion, dias: dm ? dm.dias : null, calendario: peya,
        muestras: dm ? dm.muestras : 0, costo_pct: cp == null ? null : (Number(cp) / 100).toFixed(2) });
    }
    const lq = parte.has(p.pago_id) ? liqDe.get(p.lote_id) : null;
    if (lq) neto = parte.get(p.pago_id);
    tot.pagos++; tot.bruto += bruto; tot.neto += neto;
    // Con `detalle`, por qué no entró todavía (pedido de Fer, 07/11/2026: ver de dónde tiene que venir lo que falta cobrar):
    // sin cuenta donde deposita, liquidado en un lote que espera el banco, todavía no es la fecha, el extracto no llega a esa
    // fecha, o el extracto ya la cubre y no apareció (hay que revisarlo en la conciliación).
    if (detalle) {
      const ext = p.cuenta_acredita_id ? extDe.get(p.cuenta_acredita_id) : null;
      // Como la conciliación (que parea del día de la venta, o de su liquidación, hasta 4 días después): un cobro es para
      // revisar recién cuando el extracto pasó ese margen (08/11/2026: el tablero marcaba cobros del día anterior que la
      // conciliación todavía no mostraba). `limite`: hasta cuándo puede aparecer.
      // QR, transferencia, online y "otro" (SIN NOMBRE) acreditan en el momento: para revisar al día siguiente (pedido de Fer,
      // 09/11/2026: con 4 días de margen, los QR de la semana que no llegaron recién aparecían el lunes siguiente).
      const limite = p.marca === 'pedidosya' && !p.liquida_el ? sumarDias(fecha, 5)
        : [fecha, sumarDias(p.liquida_el || p.op_liquida || p.dia, margenRevisar(p.tipo_operacion, p.marca, p.a_plazo_ok))].sort()[1];
      // `a_plazo`: un cobro de Mercado Pago que, si hubiera sido en el momento, ya tendría que estar en el extracto, pero puede
      // haberse pagado con tarjeta de crédito y liberarse después (hasta `limite`).
      const plazo = aPlazoMP(p.tipo_operacion, p.marca, p.a_plazo_ok) && ext && ext.hasta && sumarDias(p.liquida_el || p.dia, margenRevisar(p.tipo_operacion)) <= ext.hasta;
      const estado = !p.cuenta_acredita_id ? 'sin_deposito' : p.en_lote ? 'lote' : fecha >= hoy && !plazo ? 'por_venir'
        : !ext || !ext.hasta ? 'falta_extracto' : limite > ext.hasta ? (plazo ? 'a_plazo' : 'falta_extracto') : 'revisar';
      const k = p.procesador_id + '|' + p.punto_venta + '|' + estado + '|' + p.cuenta_acredita_id;
      const g = det.get(k) || { procesador_id: p.procesador_id, procesador: p.procesador, deposita: ext ? ext.nombre : null, extracto_hasta: ext ? ext.hasta : null,
        punto_venta: p.punto_venta, sede_id: p.sede_id, sociedad_id: p.sociedad_id, estado, pagos: 0, bruto: 0n, neto: 0n, saldo: 0n, ventas_desde: p.dia, ventas_hasta: p.dia, espera_desde: fecha, espera_hasta: fecha, limite, ventas: [] };
      // `saldo`: lo que el cobro pesa en la cuenta "a acreditar" (PedidosYa asienta sus costos al cobrar: queda el neto).
      g.pagos++; g.bruto += bruto; g.neto += neto; g.saldo += lq ? neto : p.con_costos ? centavos(p.neto) : bruto;
      // Una semana de PedidosYa liquidada: el desglose de la liquidación para esta sede (neto por pedido, costos de las facturas).
      if (lq) {
        g.liquidaciones = g.liquidaciones || [];
        if (!g.liquidaciones.some(x => x.id === lq.id)) {
          const d = desglose.get(lq.id + '|' + p.sede_id);
          g.liquidaciones.push({ id: lq.id, desde: lq.desde, hasta: lq.hasta, fecha_pago: lq.fecha_pago, neto_pedidos: deCentavos(d.neto_pedidos),
            costos: d.costos.map(c => ({ rubro: c.rubro, costo: deCentavos(c.costo) })), a_cobrar: deCentavos(d.a_cobrar) });
        }
      }
      if (p.dia < g.ventas_desde) g.ventas_desde = p.dia; if (p.dia > g.ventas_hasta) g.ventas_hasta = p.dia;
      if (fecha < g.espera_desde) g.espera_desde = fecha; if (fecha > g.espera_hasta) g.espera_hasta = fecha;
      if (limite > g.limite) g.limite = limite;
      // Cada venta, para buscarla a mano en el sistema de venta (pedido de Fer, 08/11/2026: qué pasó con un cobro que no llegó).
      g.ventas.push({ ticket_id: p.ticket_id, numero: p.id_externo, dia: p.dia, hora: p.hora, tipo_operacion: p.tipo_operacion, importe: p.importe, total: p.total, espera: fecha, neto: deCentavos(neto), fuente,
        pago_id: p.pago_id, cuenta_id: p.cuenta_acredita_id, con_efectivo: p.con_efectivo, en_lote: p.en_lote, liquidacion_id: lq ? lq.id : null,
        medio: p.medio, medio_original: p.medio_original, sistema: p.sistema });
      det.set(k, g);
    }
    // Con `porSede`, cada renglón es además de una filial (la del punto de venta), para mostrarlo por filial en Cajas y bancos.
    const destino = fecha < hoy ? atrasado : dias, clave = (fecha < hoy ? '' : fecha) + '|' + p.procesador + '|' + fuente + (porSede ? '|' + p.sede_id : '');
    const g = destino.get(clave) || { fecha: fecha < hoy ? null : fecha, desde: fecha, procesador: p.procesador, fuente, pagos: 0, bruto: 0n, neto: 0n, en_lote: 0,
      ...(porSede ? { sede_id: p.sede_id, sociedad_id: p.sociedad_id } : {}) };
    g.pagos++; g.bruto += bruto; g.neto += neto; if (p.en_lote) g.en_lote++; if (fecha < g.desde) g.desde = fecha;
    destino.set(clave, g);
  }
  const salida = g => ({ ...g, bruto: deCentavos(g.bruto), neto: deCentavos(g.neto) });
  return {
    hoy, pagos: tot.pagos, bruto: deCentavos(tot.bruto), neto: deCentavos(tot.neto),
    dias: [...dias.values()].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.procesador.localeCompare(b.procesador)).map(salida),
    atrasado: [...atrasado.values()].sort((a, b) => a.desde.localeCompare(b.desde)).map(salida),
    estimaciones: [...usadas.values()].sort((a, b) => a.procesador.localeCompare(b.procesador) || a.tipo_operacion.localeCompare(b.tipo_operacion)),
    ...(detalle ? { detalle: [...det.values()].sort((a, b) => a.procesador.localeCompare(b.procesador) || a.punto_venta.localeCompare(b.punto_venta))
      .map(g => ({ ...salida(g), saldo: deCentavos(g.saldo), ...(g.liquidaciones ? { liquidaciones: g.liquidaciones.sort((a, b) => a.desde.localeCompare(b.desde)) } : {}), ventas: g.ventas.sort((a, b) => a.dia.localeCompare(b.dia) || String(a.hora).localeCompare(String(b.hora))) })) } : {}),
  };
}
r.get('/fin/tesoreria/por-cobrar', h(async (req, res) => {
  res.json({ ok: true, ...(await porCobrar({ porSede: req.query.por_sede === '1', detalle: req.query.detalle === '1' })) });
}));

// Tablero de Cajas y bancos (pedido de Fer, 03/11/2026, con el estilo del de ventas). No guarda nada: sale de `fin.movimiento_tes`.
// Lo DISPONIBLE son los bancos y cajas (también las cuentas donde depositan los procesadores), sin el efectivo de los puntos de
// venta, de la filial elegida (la sede de la cuenta; 'sin' = las que no tienen). Entradas y salidas son lo que entra o sale de ese
// conjunto: una transferencia entre dos cuentas disponibles no es flujo, una desde "a acreditar" es una acreditación y una desde el
// efectivo de un punto de venta, una rendición. Una anulación resta en la categoría de lo que anula, en su fecha, así el saldo
// inicial más entradas menos salidas da el final. El saldo de apertura de un extracto no es flujo (se informa aparte).
const CATEGORIA_TES = `
  WITH esc AS (
    SELECT c.id FROM fin.cuenta c
     WHERE c.tipo IN ('banco', 'caja') AND NOT EXISTS (SELECT 1 FROM pos.integracion i WHERE i.cuenta_efectivo_id = c.id)
       AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1)),
  -- MATERIALIZED: sin eso Postgres repite la búsqueda de la otra pata en cada lugar donde se nombra "otra" (14 s con octubre).
  m AS MATERIALIZED (
    SELECT m.id, m.fecha, m.cuenta_id, m.concepto, m.anula_a IS NOT NULL AS anulacion, b.tipo, b.gasto, b.entrada > 0 AS es_entrada,
           CASE WHEN b.entrada > 0 THEN m.entrada - m.salida ELSE m.salida - m.entrada END AS valor,
           b.orden_pago_id, b.cheque_id, b.concepto AS concepto_base, b.id AS base_id,
           (SELECT t.cuenta_id FROM fin.movimiento_tes t WHERE t.transferencia_id = b.transferencia_id AND t.id <> b.id
               AND t.anula_a IS NULL AND (t.entrada > 0) <> (b.entrada > 0) LIMIT 1) AS otra
      FROM fin.movimiento_tes m JOIN fin.movimiento_tes b ON b.id = COALESCE(m.anula_a, m.id)
     WHERE m.cuenta_id IN (SELECT id FROM esc) AND m.fecha BETWEEN $2::date AND $3::date),
  k AS MATERIALIZED (
    SELECT m.*, oc.tipo AS otra_tipo, oc.nombre AS otra_nombre, ru.id AS rubro_id, ru.nombre AS rubro,
           (SELECT p.marca FROM fin.procesador p WHERE p.cuenta_id = m.otra LIMIT 1) AS marca,
           EXISTS (SELECT 1 FROM pos.integracion i WHERE i.cuenta_efectivo_id = m.otra) AS otra_efectivo,
           m.otra IN (SELECT id FROM esc) AS interna
      FROM m LEFT JOIN fin.cuenta oc ON oc.id = m.otra
      LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = m.base_id LEFT JOIN fin.rubro ru ON ru.id = cl.rubro_id),
  cat AS (
    SELECT k.*, CASE
        WHEN concepto_base = 'Saldo de apertura según extracto' THEN 'apertura'
        WHEN interna THEN 'interna'
        WHEN otra IS NOT NULL AND otra_tipo = 'cobranza' THEN 'acr:' || COALESCE(marca, 'otro')
        WHEN otra IS NOT NULL AND otra_efectivo THEN 'efectivo'
        WHEN otra IS NOT NULL THEN 'transf'
        WHEN rubro_id IS NOT NULL THEN 'rubro:' || rubro_id
        WHEN gasto IS NOT NULL THEN 'gasto:' || gasto
        WHEN orden_pago_id IS NOT NULL OR cheque_id IS NOT NULL THEN 'proveedores'
        WHEN tipo = 'cobro' THEN 'cobro'
        WHEN tipo = 'arqueo' THEN 'arqueo'
        ELSE 'sin' END AS cat
      FROM k)`;
const NOMBRE_CAT = { apertura: 'Saldo de apertura', efectivo: 'Rendiciones de efectivo', proveedores: 'Pagos a proveedores', cobro: 'Cobros de ventas',
  arqueo: 'Arqueos de caja', 'gasto:comision': 'Comisiones', 'gasto:iva_credito': 'IVA de comisiones', 'gasto:imp_debitos_creditos': 'Impuesto a los débitos y créditos',
  'gasto:retencion': 'Retenciones', 'gasto:otro': 'Otros gastos de cobro' };
const MARCA_NOMBRE = { mercadopago: 'Mercado Pago', pago24: 'Pago24', fudo: 'Fudo Pagos', getnet: 'Getnet', pedidosya: 'PedidosYa', otro: 'otros procesadores' };
const nombreCat = (cat, entrada, rubro) => cat.startsWith('acr:') ? `Acreditaciones ${MARCA_NOMBRE[cat.slice(4)] || cat.slice(4)}`
  : cat.startsWith('rubro:') ? rubro : cat === 'transf' ? (entrada ? 'Transferencias recibidas' : 'Transferencias a otras cuentas')
  : cat === 'sin' ? (entrada ? 'Otros ingresos sin clasificar' : 'Sin clasificar') : NOMBRE_CAT[cat] || cat;
function filialTes(v) {
  const f = texto(v) || '';
  if (f && f !== 'sin' && !/^[0-9a-f-]{36}$/i.test(f)) throw new ErrorUsuario('Filial inválida.');
  return f;
}
async function flujoTes(filial, desde, hasta, conCruce = false) {
  const [{ rows: [ini] }, { rows: dias }, { rows: cats }, { rows: cruce }] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(m.entrada - m.salida), 0)::text AS saldo FROM fin.movimiento_tes m JOIN fin.cuenta c ON c.id = m.cuenta_id
        WHERE c.tipo IN ('banco', 'caja') AND NOT EXISTS (SELECT 1 FROM pos.integracion i WHERE i.cuenta_efectivo_id = c.id)
          AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1) AND m.fecha < $2::date`, [filial, desde]),
    pool.query(`${CATEGORIA_TES}
      SELECT to_char(fecha, 'YYYY-MM-DD') AS dia,
             COALESCE(SUM(valor) FILTER (WHERE es_entrada AND cat NOT IN ('interna', 'apertura')), 0)::text AS entradas,
             COALESCE(SUM(valor) FILTER (WHERE NOT es_entrada AND cat NOT IN ('interna', 'apertura')), 0)::text AS salidas,
             COALESCE(SUM(CASE WHEN es_entrada THEN valor ELSE -valor END), 0)::text AS neto,
             COALESCE(SUM(CASE WHEN es_entrada THEN valor ELSE -valor END) FILTER (WHERE cat = 'apertura'), 0)::text AS apertura
        FROM cat GROUP BY fecha ORDER BY fecha`, [filial, desde, hasta]),
    pool.query(`${CATEGORIA_TES}
      SELECT es_entrada, cat, MIN(rubro) AS rubro, SUM(valor)::text AS importe, COUNT(*) FILTER (WHERE NOT anulacion)::int AS movimientos
        FROM cat WHERE cat NOT IN ('interna', 'apertura') GROUP BY es_entrada, cat HAVING SUM(valor) <> 0 ORDER BY SUM(valor) DESC`, [filial, desde, hasta]),
    // El cruce para las vistas de Entradas y Salidas (pedido de Fer, 16/11/2026: cómo entró la plata, por forma y por sociedad, y la
    // combinación): por día, lado, categoría y sociedad de la cuenta (sin sociedad = el grupo). La pantalla filtra y suma de ahí.
    conCruce ? pool.query(`${CATEGORIA_TES}
      SELECT to_char(cat.fecha, 'YYYY-MM-DD') AS dia, es_entrada, cat.cat, MIN(cat.rubro) AS rubro, cu.sociedad_id, so.nombre AS sociedad,
             SUM(valor)::text AS importe, COUNT(*) FILTER (WHERE NOT anulacion)::int AS movimientos
        FROM cat JOIN fin.cuenta cu ON cu.id = cat.cuenta_id LEFT JOIN org.sociedad so ON so.id = cu.sociedad_id
       WHERE cat NOT IN ('interna', 'apertura') GROUP BY 1, 2, 3, 5, 6 HAVING SUM(valor) <> 0`, [filial, desde, hasta]) : { rows: [] },
  ]);
  const tot = k => deCentavos(dias.reduce((t, d) => t + centavos(d[k]), 0n));
  return { desde, hasta, saldo_inicial: ini.saldo, entradas: tot('entradas'), salidas: tot('salidas'), apertura: tot('apertura'),
    saldo_final: deCentavos(centavos(ini.saldo) + dias.reduce((t, d) => t + centavos(d.neto), 0n)), dias,
    categorias: cats.map(c => ({ lado: c.es_entrada ? 'entrada' : 'salida', cat: c.cat, nombre: nombreCat(c.cat, c.es_entrada, c.rubro), importe: c.importe, movimientos: c.movimientos })),
    ...(conCruce ? { cruce: cruce.map(c => ({ dia: c.dia, lado: c.es_entrada ? 'entrada' : 'salida', cat: c.cat, nombre: nombreCat(c.cat, c.es_entrada, c.rubro),
      soc: c.sociedad_id || 'grupo', sociedad: c.sociedad || 'Grupo', importe: c.importe, movimientos: c.movimientos })) } : {}) };
}
const sumarDiasTes = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
r.get('/fin/tesoreria/tablero', h(async (req, res) => {
  const filial = filialTes(req.query.filial);
  const desde = fecha(req.query.desde, { campo: 'Desde', requerido: true }), hasta = fecha(req.query.hasta, { campo: 'Hasta', requerido: true });
  if (desde > hasta) throw new ErrorUsuario('"Desde" es posterior a "hasta".');
  // El período anterior, de la misma duración y pegado al elegido; lo que arranca el 1 de enero y dura más de un mes, contra el mismo
  // tramo del año anterior (como en todos los tableros, 16/11/2026).
  const largo = Math.round((Date.parse(hasta) - Date.parse(desde)) / 864e5) + 1;
  const anioAntes = f => { const a = String(Number(f.slice(0, 4)) - 1); return f.slice(5) === '02-29' ? a + '-02-28' : a + f.slice(4); };
  const [aDesde, aHasta] = desde.endsWith('-01-01') && largo > 31 ? [anioAntes(desde), anioAntes(hasta)] : [sumarDiasTes(desde, -largo), sumarDiasTes(desde, -1)];
  const [actual, anterior, { rows: donde }] = await Promise.all([flujoTes(filial, desde, hasta, true), flujoTes(filial, aDesde, aHasta),
    // Dónde está el disponible al cierre del período (pedido de Fer, 03/11/2026): el saldo de cada banco y caja a esa fecha.
    pool.query(
      `SELECT c.id, c.nombre, c.tipo, COALESCE(s.nombre, 'Grupo') AS sede, SUM(m.entrada - m.salida)::text AS saldo
         FROM fin.movimiento_tes m JOIN fin.cuenta c ON c.id = m.cuenta_id LEFT JOIN org.sociedad s ON s.id = c.sociedad_id
        WHERE c.tipo IN ('banco', 'caja') AND NOT EXISTS (SELECT 1 FROM pos.integracion i WHERE i.cuenta_efectivo_id = c.id)
          AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1) AND m.fecha <= $2::date
        GROUP BY c.id, s.nombre HAVING SUM(m.entrada - m.salida) <> 0 ORDER BY SUM(m.entrada - m.salida) DESC`, [filial, hasta])]);
  res.json({ ok: true, ...actual, anterior, donde });
}));
// Flujo planificado (pedido de Fer, 17/11/2026: lo primero es el disponible en tiempo real y lo que va a entrar y salir). Día por día
// desde hoy: entra lo por acreditar por el neto en la fecha en que se espera (`porCobrar`; lo atrasado, hoy, marcado) y sale lo
// comprometido: facturas pendientes por vencimiento (lo vencido, hoy) y cheques propios por fecha de pago. El saldo arranca en el
// disponible de hoy (bancos y cajas sin el efectivo de los puntos de venta). De la sociedad elegida: lo por acreditar, por la del
// punto de venta que cobró; facturas, por la suya; cheques y saldo, por la de la cuenta.
r.get('/fin/tesoreria/plan', h(async (req, res) => {
  const filial = filialTes(req.query.filial);
  const dias = Math.min(90, Math.max(7, Number(req.query.dias) || 30));
  const deSoc = sid => !filial || (filial === 'sin' ? !sid : sid === filial);
  const [pc, { rows: [{ hoy, disponible }] }, { rows: facturas }, { rows: cheques }, { rows: efectivos }] = await Promise.all([
    porCobrar({ porSede: true }),
    pool.query(
      `SELECT to_char(current_date, 'YYYY-MM-DD') AS hoy, COALESCE(SUM(sc.saldo), 0)::numeric(16,2)::text AS disponible
         FROM fin.saldo_cuenta sc JOIN fin.cuenta c ON c.id = sc.cuenta_id
        WHERE c.activa AND c.tipo IN ('banco', 'caja') AND NOT EXISTS (SELECT 1 FROM pos.integracion i WHERE i.cuenta_efectivo_id = c.id)
          AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1)`, [filial]),
    pool.query(
      `SELECT cp.comprobante_id AS id, pr.nombre AS proveedor, cp.tipo, cp.letra, cp.punto_venta, cp.numero,
              to_char(cp.vencimiento, 'YYYY-MM-DD') AS vencimiento, cp.pendiente::numeric(16,2)::text AS importe, cp.vencimiento < current_date AS vencida
         FROM fin.comprobante_pendiente cp JOIN logic.proveedor pr ON pr.id = cp.proveedor_id
        WHERE cp.pendiente > 0 AND cp.vencimiento < current_date + $2::int
          AND ($1::text = '' OR ($1 = 'sin' AND cp.sociedad_id IS NULL) OR cp.sociedad_id::text = $1)
        ORDER BY cp.vencimiento`, [filial, dias]),
    pool.query(
      `SELECT ch.id, ch.banco, ch.numero, to_char(GREATEST(ch.fecha_pago, current_date), 'YYYY-MM-DD') AS fecha, ch.importe::text AS importe,
              pr.nombre AS proveedor
         FROM fin.cheque ch JOIN fin.cuenta c ON c.id = ch.cuenta_id LEFT JOIN logic.proveedor pr ON pr.id = ch.proveedor_id
        WHERE ch.tipo = 'propio' AND ch.estado = 'emitido' AND ch.fecha_pago < current_date + $2::int
          AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1)`, [filial, dias]),
    // El efectivo de cada local a rendir: es por acreditar con demora cero (decisión de Fer, 23/11/2026), entra hoy.
    pool.query(
      `SELECT DISTINCT ON (c.id) c.id AS cuenta_id, i.nombre AS punto_venta, sc.saldo::numeric(16,2)::text AS saldo
         FROM pos.integracion i JOIN fin.cuenta c ON c.id = i.cuenta_efectivo_id JOIN fin.saldo_cuenta sc ON sc.cuenta_id = c.id
        WHERE i.sistema <> 'pedidosya' AND c.activa AND sc.saldo > 0
          AND ($1::text = '' OR ($1 = 'sin' AND c.sociedad_id IS NULL) OR c.sociedad_id::text = $1)
        ORDER BY c.id, i.activa DESC`, [filial]),
  ]);
  const fin = sumarDias(hoy, dias - 1), por = new Map();
  const dia = f => { if (!por.has(f)) por.set(f, { dia: f, entradas: 0n, salidas: 0n, acreditaciones: new Map(), facturas: [], cheques: [] }); return por.get(f); };
  // Lo por acreditar, por procesador y día (lo atrasado va hoy, con su marca).
  for (const [lista, atr] of [[pc.dias, false], [pc.atrasado, true]]) for (const x of lista) {
    if (!deSoc(x.sociedad_id)) continue;
    const f = atr ? hoy : x.fecha;
    if (f > fin) continue;
    const d = dia(f), k = x.procesador + (atr ? '|atr' : ''), a = d.acreditaciones.get(k) || { procesador: x.procesador, atrasado: atr, neto: 0n, pagos: 0, estimado: false };
    a.neto += centavos(x.neto); a.pagos += x.pagos; a.estimado ||= x.fuente !== 'informado'; d.acreditaciones.set(k, a);
    d.entradas += centavos(x.neto);
  }
  for (const x of efectivos) {
    const d = dia(hoy);
    d.acreditaciones.set('efe|' + x.cuenta_id, { procesador: 'Efectivo a rendir', punto_venta: x.punto_venta, efectivo: true, atrasado: false, neto: centavos(x.saldo), pagos: 0, estimado: false });
    d.entradas += centavos(x.saldo);
  }
  for (const x of facturas) { const d = dia(x.vencida ? hoy : x.vencimiento); d.facturas.push(x); d.salidas += centavos(x.importe); }
  for (const x of cheques) { const d = dia(x.fecha); d.cheques.push(x); d.salidas += centavos(x.importe); }
  let saldo = centavos(disponible), minimo = null;
  const serie = [];
  for (let i = 0; i < dias; i++) {
    const f = sumarDias(hoy, i), d = por.get(f) || { dia: f, entradas: 0n, salidas: 0n, acreditaciones: new Map(), facturas: [], cheques: [] };
    saldo += d.entradas - d.salidas;
    if (!minimo || saldo < minimo.saldo) minimo = { dia: f, saldo };
    serie.push({ dia: f, entradas: deCentavos(d.entradas), salidas: deCentavos(d.salidas), saldo: deCentavos(saldo),
      acreditaciones: [...d.acreditaciones.values()].map(a => ({ ...a, neto: deCentavos(a.neto) })), facturas: d.facturas, cheques: d.cheques });
  }
  const tot = k => deCentavos(serie.reduce((t, d) => t + centavos(d[k]), 0n));
  res.json({ ok: true, hoy, hasta: fin, disponible, entradas: tot('entradas'), salidas: tot('salidas'), saldo_final: serie[serie.length - 1].saldo,
    minimo: { dia: minimo.dia, saldo: deCentavos(minimo.saldo) }, dias: serie,
    efectivo: deCentavos(efectivos.reduce((t, x) => t + centavos(x.saldo), 0n)),
    atrasado: deCentavos(pc.atrasado.filter(x => deSoc(x.sociedad_id)).reduce((t, x) => t + centavos(x.neto), 0n)),
    vencido: deCentavos(facturas.filter(x => x.vencida).reduce((t, x) => t + centavos(x.importe), 0n)) });
}));
// Los movimientos detrás del tablero: los del período (un día, una categoría o un lado), sin las transferencias internas.
r.get('/fin/tesoreria/tablero/movimientos', h(async (req, res) => {
  const filial = filialTes(req.query.filial);
  const desde = fecha(req.query.desde, { campo: 'Desde', requerido: true }), hasta = fecha(req.query.hasta, { campo: 'Hasta', requerido: true });
  const lado = ['entrada', 'salida'].includes(req.query.lado) ? req.query.lado : null, cat = texto(req.query.cat);
  // La sociedad de la cuenta ('grupo' = sin sociedad), para el cruce de Entradas y Salidas.
  const soc = texto(req.query.soc);
  if (soc && soc !== 'grupo' && !/^[0-9a-f-]{36}$/i.test(soc)) throw new ErrorUsuario('Sociedad inválida.');
  const { rows } = await pool.query(`${CATEGORIA_TES}
    SELECT cat.id, to_char(cat.fecha, 'YYYY-MM-DD') AS fecha, cat.cuenta_id, cu.nombre AS cuenta, cat.concepto, cat.cat, cat.rubro, cat.anulacion,
           CASE WHEN es_entrada THEN 'entrada' ELSE 'salida' END AS lado, cat.valor::text AS importe, cat.otra_nombre,
           COALESCE(so.nombre, 'Grupo') AS sociedad
      FROM cat JOIN fin.cuenta cu ON cu.id = cat.cuenta_id LEFT JOIN org.sociedad so ON so.id = cu.sociedad_id
     WHERE cat NOT IN ('interna', 'apertura') AND ($4::text IS NULL OR cat = $4) AND ($5::text IS NULL OR es_entrada = ($5 = 'entrada'))
       AND ($6::text IS NULL OR ($6 = 'grupo' AND cu.sociedad_id IS NULL) OR cu.sociedad_id::text = $6)
     ORDER BY cat.fecha DESC, cat.id DESC LIMIT 1001`, [filial, desde, hasta, cat, lado, soc]);
  res.json({ ok: true, recortado: rows.length > 1000,
    movimientos: rows.slice(0, 1000).map(m => ({ ...m, categoria: nombreCat(m.cat, m.lado === 'entrada', m.rubro) })) });
}));

function leerCuenta(b) {
  const c = {
    nombre: texto(b.nombre, { campo: 'el nombre', requerido: true }),
    tipo: texto(b.tipo, { campo: 'el tipo', requerido: true }),
    sede_id: texto(b.sede_id), banco: texto(b.banco), numero: texto(b.numero),
    // Sin el campo se conserva la que tenía (o, al crearla, la de su sede).
    sociedad_id: b.sociedad_id === undefined ? undefined : texto(b.sociedad_id),
    cbu: texto(b.cbu) && texto(b.cbu).replace(/\D/g, ''), alias: texto(b.alias),
    activa: b.activa === undefined ? true : !!b.activa,
  };
  // Cobranza: tarjetas, QR y billeteras a acreditar. Lo cobrado por el POS entra ahí y pasa al banco
  // con una transferencia cuando se acredita.
  if (!['banco', 'caja', 'cobranza'].includes(c.tipo)) throw new ErrorUsuario('El tipo es banco, caja o cobranza (la cartera de cheques ya existe).');
  if (c.tipo === 'caja' && !c.sede_id) throw new ErrorUsuario('Una caja es de una sede: elegila.');
  if (c.cbu && c.cbu.length !== 22) throw new ErrorUsuario('El CBU tiene 22 dígitos.');
  return c;
}

r.post('/fin/cuentas', h(async (req, res) => {
  const c = leerCuenta(req.body);
  const { rows: [n] } = await pool.query(
    `INSERT INTO fin.cuenta (nombre, tipo, sede_id, banco, numero, cbu, alias, activa, sociedad_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9::uuid, (SELECT sociedad_id FROM org.sede WHERE id = $3::uuid))) RETURNING id`,
    [c.nombre, c.tipo, c.sede_id, c.banco, c.numero, c.cbu, c.alias, c.activa, c.sociedad_id ?? null]);
  res.status(201).json({ ok: true, id: n.id });
}));

// Una cuenta con saldo no se desactiva, y una con movimientos no cambia de tipo: los movimientos
// pasarían a significar otra cosa.
r.put('/fin/cuentas/:id', h(async (req, res) => {
  const c = leerCuenta(req.body);
  await enTransaccion(async cn => {
    const { rows: [ant] } = await cn.query(
      `SELECT c.tipo, sc.saldo, EXISTS (SELECT 1 FROM fin.movimiento_tes m WHERE m.cuenta_id = c.id) AS con_movs
         FROM fin.cuenta c JOIN fin.saldo_cuenta sc ON sc.cuenta_id = c.id WHERE c.id = $1::uuid FOR UPDATE OF c`, [req.params.id]);
    if (!ant) throw new ErrorUsuario('No existe esa cuenta.', 404);
    if (ant.tipo === 'cartera') throw new ErrorUsuario('La cartera de cheques no se edita.');
    if (ant.con_movs && ant.tipo !== c.tipo) throw new ErrorUsuario('La cuenta tiene movimientos: no cambia de tipo.');
    if (!c.activa && Number(ant.saldo) !== 0) throw new ErrorUsuario('La cuenta tiene saldo: transferilo antes de desactivarla.');
    await cn.query(`UPDATE fin.cuenta SET nombre=$1, tipo=$2, sede_id=$3, banco=$4, numero=$5, cbu=$6, alias=$7, activa=$8,
                           sociedad_id = CASE WHEN $11 THEN sociedad_id ELSE COALESCE($10::uuid, (SELECT sociedad_id FROM org.sede WHERE id = $3::uuid)) END WHERE id=$9`,
      [c.nombre, c.tipo, c.sede_id, c.banco, c.numero, c.cbu, c.alias, c.activa, req.params.id, c.sociedad_id ?? null, c.sociedad_id === undefined]);
  });
  res.json({ ok: true, id: req.params.id });
}));

r.get('/fin/cuentas/:id/movimientos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT m.id, m.fecha, m.ocurrido_en, m.tipo, m.entrada::text, m.salida::text, m.concepto, m.orden_pago_id,
              m.cheque_id, m.transferencia_id, m.anula_a, m.registrado_por,
              (SELECT pv.nombre FROM fin.orden_pago o JOIN logic.proveedor pv ON pv.id = o.proveedor_id WHERE o.id = m.orden_pago_id) AS proveedor,
              COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = m.registrado_por), m.registrado_por) AS registrado_por_nombre,
              -- Un movimiento anulado y su anulación suman cero y no cuentan en el saldo de cada renglón, aunque la anulación
              -- tenga otra fecha (pedido de Fer, 28/11/2026: el lote del 16/10 de SANTANDER, anulado el 28/11, desacomodaba
              -- el saldo de todo octubre y noviembre). El saldo final es el mismo.
              SUM(CASE WHEN m.anula_a IS NOT NULL OR EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id) THEN 0
                       ELSE m.entrada - m.salida END) OVER (ORDER BY m.fecha, m.ocurrido_en, m.id)::text AS saldo,
              EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id) AS conciliado,
              EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id) AS anulado
         FROM fin.movimiento_tes m WHERE m.cuenta_id = $1::uuid) t
      WHERE ($2::date IS NULL OR fecha >= $2) AND ($3::date IS NULL OR fecha <= $3)
      ORDER BY fecha DESC, ocurrido_en DESC, id DESC`,   // del más nuevo al más viejo (pedido de Fer, 23/11/2026)
    [req.params.id, fecha(req.query.desde, { campo: 'Desde' }), fecha(req.query.hasta, { campo: 'Hasta' })]);
  res.json({ ok: true, movimientos: rows });
}));

// Lo que falta conciliar de una cuenta (pedido de Fer, 19/11/2026: desde "N sin conciliar" del tablero): las líneas del
// extracto sin movimiento (las que cuenta lineas_sin_conciliar) y los movimientos que deberían estar en el extracto y no están
// (mismo criterio que /fin/conciliacion). Sin sugerencias: para resolver, Conciliación.
r.get('/fin/cuentas/:id/sin-conciliar', h(async (req, res) => {
  const [lineas, movs] = await Promise.all([
    pool.query(`SELECT l.id, l.fecha, CASE WHEN l.destinatario IS NOT NULL THEN l.concepto || ' · ' || l.destinatario ELSE l.concepto END AS concepto,
                       l.referencia, l.importe::text
                  FROM fin.extracto_linea l
                 WHERE l.cuenta_id = $1::uuid AND l.compensa_a IS NULL AND l.descartada IS NULL
                   AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
                 ORDER BY l.fecha, l.id`, [req.params.id]),
    pool.query(`SELECT m.id, m.fecha, m.tipo, m.concepto, (m.entrada - m.salida)::text AS importe FROM fin.movimiento_tes m
                 WHERE m.cuenta_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
                   AND m.tipo <> 'anulacion' AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
                   AND m.fecha >= (SELECT MIN(desde) FROM fin.extracto e WHERE e.cuenta_id = m.cuenta_id)
                   AND m.concepto IS DISTINCT FROM 'Saldo de apertura según extracto'
                 ORDER BY m.fecha, m.id`, [req.params.id]),
  ]);
  res.json({ ok: true, lineas: lineas.rows, movimientos: movs.rows });
}));

// El saldo de la cuenta contra el del último extracto (pedido de Fer, 28/11/2026: "no me cierra el saldo"), a la fecha hasta la
// que llega el extracto, y qué explica la diferencia: las líneas del extracto sin movimiento y los movimientos que el extracto no
// trae, hasta esa fecha. Lo que no explican (una anulación con otra fecha, un extracto que no empalma con el anterior) va en `sin_explicar`.
r.get('/fin/cuentas/:id/cuadre', h(async (req, res) => {
  const { rows: [e] } = await pool.query(
    `SELECT hasta, saldo_final FROM fin.extracto WHERE cuenta_id = $1::uuid AND hasta IS NOT NULL AND saldo_final IS NOT NULL
      ORDER BY hasta DESC, importado_en DESC LIMIT 1`, [req.params.id]);
  if (!e) return res.json({ ok: true, cuadre: null });
  const { rows: [x] } = await pool.query(
    `SELECT (SELECT COALESCE(SUM(entrada - salida), 0) FROM fin.movimiento_tes WHERE cuenta_id = $1::uuid AND fecha <= $2) AS sistema,
            (SELECT COALESCE(SUM(entrada - salida), 0) FROM fin.movimiento_tes WHERE cuenta_id = $1::uuid) AS hoy,
            (SELECT COUNT(*) FROM fin.movimiento_tes m WHERE m.cuenta_id = $1::uuid AND m.fecha > $2 AND m.tipo <> 'anulacion'
                AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)) AS despues,
            (SELECT COALESCE(SUM(l.importe) FILTER (WHERE l.importe > 0), 0) FROM fin.extracto_linea l
              WHERE l.cuenta_id = $1::uuid AND l.fecha <= $2 AND l.compensa_a IS NULL AND l.descartada IS NULL
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS lin_entra,
            (SELECT COALESCE(-SUM(l.importe) FILTER (WHERE l.importe < 0), 0) FROM fin.extracto_linea l
              WHERE l.cuenta_id = $1::uuid AND l.fecha <= $2 AND l.compensa_a IS NULL AND l.descartada IS NULL
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS lin_sale,
            (SELECT COUNT(*) FROM fin.extracto_linea l
              WHERE l.cuenta_id = $1::uuid AND l.fecha <= $2 AND l.compensa_a IS NULL AND l.descartada IS NULL
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS lineas,
            (SELECT COALESCE(SUM(m.entrada - m.salida), 0) FROM fin.movimiento_tes m
              WHERE m.cuenta_id = $1::uuid AND m.fecha <= $2 AND m.tipo <> 'anulacion'
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
                AND m.fecha >= (SELECT MIN(desde) FROM fin.extracto WHERE cuenta_id = m.cuenta_id)
                AND m.concepto IS DISTINCT FROM 'Saldo de apertura según extracto') AS mov_neto,
            (SELECT COUNT(*) FROM fin.movimiento_tes m
              WHERE m.cuenta_id = $1::uuid AND m.fecha <= $2 AND m.tipo <> 'anulacion'
                AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
                AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
                AND m.fecha >= (SELECT MIN(desde) FROM fin.extracto WHERE cuenta_id = m.cuenta_id)
                AND m.concepto IS DISTINCT FROM 'Saldo de apertura según extracto') AS movimientos`, [req.params.id, e.hasta]);
  const sis = centavos(x.sistema), ext = centavos(e.saldo_final), dif = sis - ext;
  const explicada = centavos(x.mov_neto) - (centavos(x.lin_entra) - centavos(x.lin_sale));
  res.json({ ok: true, cuadre: {
    // El saldo de hoy y lo que se movió después del extracto (Fer, 09/12/2026: pagó hoy y el cuadro, al día del extracto, parecía el saldo viejo).
    hoy: x.hoy, despues: Number(x.despues), despues_neto: deCentavos(centavos(x.hoy) - sis),
    al: e.hasta, sistema: deCentavos(sis), extracto: e.saldo_final, diferencia: deCentavos(dif),
    lineas: Number(x.lineas), lineas_entra: x.lin_entra, lineas_sale: x.lin_sale,
    movimientos: Number(x.movimientos), movimientos_neto: x.mov_neto, sin_explicar: deCentavos(dif - explicada) } });
}));

// ── Movimientos manuales, transferencias y arqueos ───────────────────────────────────────────
r.post('/fin/transferencias', h(async (req, res) => {
  const b = req.body;
  await pool.query('SELECT fin.transferir($1::uuid, $2::uuid, $3::numeric, COALESCE($4::date, current_date), $5)',
    [texto(b.origen_id, { campo: 'la cuenta de origen', requerido: true }), texto(b.destino_id, { campo: 'la cuenta de destino', requerido: true }),
     importe(b.importe, 'El importe'), fecha(b.fecha, { campo: 'Fecha' }), texto(b.concepto) || 'Transferencia entre cuentas']);
  res.status(201).json({ ok: true });
}));

// Ingresos y egresos que no son pagos a proveedores: comisiones, impuestos bancarios, aportes,
// gastos de caja. El concepto es obligatorio: un egreso sin explicación es lo que no se puede auditar.
r.post('/fin/movimientos', h(async (req, res) => {
  const b = req.body;
  const tipo = texto(b.tipo, { campo: 'el tipo', requerido: true });
  if (!['ingreso', 'egreso'].includes(tipo)) throw new ErrorUsuario('El tipo es ingreso o egreso.');
  const cuenta = texto(b.cuenta_id, { campo: 'la cuenta', requerido: true });
  const { rows: [c] } = await pool.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid', [cuenta]);
  if (!c) throw new ErrorUsuario('No existe esa cuenta.');
  if (c.tipo === 'cartera') throw new ErrorUsuario('La cartera de cheques se mueve cheque por cheque.');
  // Los socios le prestan a la sociedad y ella paga (Fer, 23/12/2026): préstamos de socios sólo se mueve con transferencias. Un gasto
  // pagado con su plata es primero el préstamo (transferencia a la caja o al banco) y después el egreso de esa cuenta.
  if (c.tipo === 'socios')
    throw new ErrorUsuario('Préstamos de socios sólo se mueve con transferencias: lo que ponen los socios es una transferencia a la caja o al banco donde entra, y el gasto sale de ahí.');
  if (c.tipo === 'inversion')
    throw new ErrorUsuario('Una cuenta de inversión sólo se mueve con transferencias: lo que se invierte sale de un banco o una caja hacia ella.');
  const imp = importe(b.importe, 'El importe');
  const fe = fecha(b.fecha, { campo: 'Fecha' }), concepto = texto(b.concepto, { campo: 'el concepto', requerido: true });
  const id = await enTransaccion(async t => {
    const dia = fe || (await t.query('SELECT current_date::text AS d')).rows[0].d;
    const cta = cuenta;
    const { rows: [m] } = await t.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [dia, cta, tipo, tipo === 'ingreso' ? imp : 0, tipo === 'egreso' ? imp : 0, concepto]);
    return m.id;
  });
  res.status(201).json({ ok: true, id });
}));

// Se anulan los movimientos manuales y las transferencias (las dos patas). Los de una orden de
// pago, un cheque o un arqueo se corrigen desde su documento.
r.post('/fin/movimientos/:id/anular', h(async (req, res) => {
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  await enTransaccion(async c => {
    const { rows: [m] } = await c.query('SELECT * FROM fin.movimiento_tes WHERE id = $1', [req.params.id]);
    if (!m) throw new ErrorUsuario('No existe ese movimiento.');
    if (!['ingreso', 'egreso', 'transferencia'].includes(m.tipo))
      throw new ErrorUsuario('Ese movimiento es de una orden de pago, un cheque o un arqueo: se corrige desde ahí.');
    if (m.ticket_pago_id || m.gasto)
      throw new ErrorUsuario('Ese movimiento lo creó la conciliación de un procesador: se deshace desde Conciliación (Deshacer en su línea).');
    const { rows: patas } = await c.query(
      m.transferencia_id ? 'SELECT * FROM fin.movimiento_tes WHERE transferencia_id = $1 AND anula_a IS NULL AND tipo <> \'anulacion\'' : 'SELECT * FROM fin.movimiento_tes WHERE id = $1',
      [m.transferencia_id || m.id]);
    for (const p of patas)
      await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a)
         VALUES (current_date, $1, 'anulacion', $2, $3, $4, $5, $6)`,
        [p.cuenta_id, p.salida, p.entrada, 'Anula: ' + (p.concepto || p.tipo) + ' — ' + motivo, p.transferencia_id, p.id]);
  });
  res.json({ ok: true });
}));

r.post('/fin/arqueos', h(async (req, res) => {
  const b = req.body;
  const { rows: [{ id }] } = await pool.query('SELECT fin.arquear($1::uuid, $2::numeric, $3) AS id',
    [texto(b.cuenta_id, { campo: 'la caja', requerido: true }),
     monto(b.contado, { campo: 'Lo contado', requerido: true }), texto(b.motivo, { campo: 'el motivo', requerido: true })]);
  const { rows: [a] } = await pool.query('SELECT sistema::text, contado::text, diferencia::text FROM fin.arqueo WHERE id = $1', [id]);
  res.status(201).json({ ok: true, arqueo: a });
}));

// Las últimas operaciones de tesorería (pedido de Fer, 04/12/2026: en Operaciones de tesorería, además de operar, ver lo último):
// transferencias (una fila con sus dos patas), ingresos y egresos sueltos y arqueos, por cuándo se registraron. Sin lo que arman
// los procesos de ventas (cobros, acreditaciones, cargos, lotes, liquidaciones de PedidosYa), las órdenes de pago ni los cheques.
r.get('/fin/operaciones', h(async (req, res) => {
  const clase = texto(req.query.clase);
  if (clase && !['transferencia', 'ingreso', 'egreso', 'arqueo'].includes(clase)) throw new ErrorUsuario('Clase de operación desconocida.');
  const limite = Math.min(Math.max(Number(req.query.limite) || 50, 10), 300);
  const { rows } = await pool.query(
    `WITH base AS (
       SELECT m.*, COALESCE(m.transferencia_id::text, m.id::text) AS grupo FROM fin.movimiento_tes m
        WHERE m.tipo IN ('transferencia', 'ingreso', 'egreso', 'arqueo') AND m.anula_a IS NULL
          AND m.ticket_pago_id IS NULL AND m.pos_cobro_id IS NULL AND m.gasto IS NULL AND m.orden_pago_id IS NULL AND m.cheque_id IS NULL
          AND m.concepto IS DISTINCT FROM 'Saldo de apertura según extracto'
          AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x JOIN fin.lote lo ON lo.movimiento_id = x.id OR lo.costo_movimiento_id = x.id
                           WHERE x.id = m.id OR x.transferencia_id = m.transferencia_id)
          AND NOT EXISTS (SELECT 1 FROM fin.liquidacion_costo lc WHERE lc.movimiento_id = m.id)
          AND ($1::text IS NULL OR m.tipo = $1))
     SELECT min(b.id) AS id, min(b.tipo) AS clase, max(b.ocurrido_en) AS ocurrido_en, to_char(min(b.fecha), 'YYYY-MM-DD') AS fecha,
            max(GREATEST(b.entrada, b.salida))::text AS importe, min(b.concepto) AS concepto, min(b.registrado_por) AS registrado_por,
            min(co.nombre) FILTER (WHERE b.salida > 0) AS sale, min(ci.nombre) FILTER (WHERE b.entrada > 0) AS entra,
            min(r.nombre) AS rubro, min(sd.nombre) AS sede,
            bool_or(EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = b.id)) AS conciliado,
            bool_or(EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = b.id)) AS anulado,
            min(ar.contado)::text AS contado, min(ar.sistema)::text AS sistema
       FROM base b
       LEFT JOIN fin.cuenta co ON co.id = b.cuenta_id AND b.salida > 0
       LEFT JOIN fin.cuenta ci ON ci.id = b.cuenta_id AND b.entrada > 0
       LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = b.id LEFT JOIN fin.rubro r ON r.id = cl.rubro_id
       LEFT JOIN org.sede sd ON sd.id = cl.sede_id
       LEFT JOIN fin.arqueo ar ON ar.movimiento_id = b.id
      GROUP BY b.grupo ORDER BY max(b.ocurrido_en) DESC, min(b.id) DESC LIMIT $2`, [clase, limite]);
  res.json({ ok: true, operaciones: rows });
}));

r.get('/fin/arqueos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id, a.ocurrido_en, c.nombre AS cuenta, a.sistema::text, a.contado::text, a.diferencia::text, a.motivo, a.registrado_por
       FROM fin.arqueo a JOIN fin.cuenta c ON c.id = a.cuenta_id
      WHERE ($1::uuid IS NULL OR a.cuenta_id = $1) ORDER BY a.ocurrido_en DESC LIMIT 100`, [texto(req.query.cuenta)]);
  res.json({ ok: true, arqueos: rows });
}));

// ── Cheques ──────────────────────────────────────────────────────────────────────────────────
r.get('/fin/cheques', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ch.id, ch.tipo, ch.formato, ch.banco, ch.numero, ch.librador, ch.cuit_librador, ch.importe::text,
            ch.fecha_emision, ch.fecha_pago, (ch.fecha_pago - current_date) AS dias, ch.estado, ch.recibido_de, ch.notas,
            ch.cuenta_id, cu.nombre AS cuenta, ch.proveedor_id, pv.nombre AS proveedor, ch.orden_pago_id, op.numero AS op_numero
       FROM fin.cheque ch
       LEFT JOIN fin.cuenta cu ON cu.id = ch.cuenta_id
       LEFT JOIN logic.proveedor pv ON pv.id = ch.proveedor_id
       LEFT JOIN fin.orden_pago op ON op.id = ch.orden_pago_id
      WHERE ($1::text IS NULL OR ch.tipo = $1) AND ($2::text IS NULL OR ch.estado = $2)
      ORDER BY ch.fecha_pago, ch.creado_en LIMIT 500`, [texto(req.query.tipo), texto(req.query.estado)]);
  res.json({ ok: true, cheques: rows.map(c => ({ ...c, op: c.op_numero && nroOP(c.op_numero) })) });
}));

r.post('/fin/cheques', h(async (req, res) => {
  const b = req.body;
  const formato = texto(b.formato) || 'fisico';
  if (!['fisico', 'echeq'].includes(formato)) throw new ErrorUsuario('El formato es físico o e-cheq.');
  const { rows: [{ id }] } = await pool.query(
    'SELECT fin.ingresar_cheque($1, $2, $3, $4, $5, $6::numeric, $7::date, $8::date, $9, $10) AS id',
    [formato, texto(b.banco, { campo: 'el banco', requerido: true }), texto(b.numero, { campo: 'el número', requerido: true }),
     texto(b.librador), texto(b.cuit_librador), importe(b.importe, 'El importe'), fecha(b.fecha_emision, { campo: 'Emisión' }),
     fecha(b.fecha_pago, { campo: 'Fecha de pago', requerido: true }), texto(b.recibido_de), texto(b.notas)]);
  res.status(201).json({ ok: true, id });
}));

r.post('/fin/cheques/:id/depositar', h(async (req, res) => {
  await pool.query('SELECT fin.depositar_cheque($1::uuid, $2::uuid, COALESCE($3::date, current_date))',
    [req.params.id, texto(req.body.cuenta_id, { campo: 'el banco', requerido: true }), fecha(req.body.fecha, { campo: 'Fecha' })]);
  res.json({ ok: true });
}));

r.post('/fin/cheques/:id/debitar', h(async (req, res) => {
  await pool.query('SELECT fin.debitar_cheque($1::uuid, COALESCE($2::date, current_date))', [req.params.id, fecha(req.body.fecha, { campo: 'Fecha' })]);
  res.json({ ok: true });
}));

// ── Órdenes de pago ──────────────────────────────────────────────────────────────────────────
r.get('/fin/ordenes-pago', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id, o.numero, o.fecha, o.estado, o.proveedor_id, pv.nombre AS proveedor, o.sociedad_id, so.nombre AS sociedad,
            -- Quién y cuándo (pedido de Fer, 18/12/2026): el nombre del usuario, no su login.
            COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.creado_por), o.creado_por) AS creado_por_nombre, o.creado_en, COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.registrado_por), o.registrado_por) AS registrado_por_nombre, o.registrado_en,
            COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.anulado_por), o.anulado_por) AS anulado_por_nombre, o.anulado_en,
            COALESCE(o.total_valores + o.total_retenciones,
                     (SELECT SUM(importe) FROM fin.orden_pago_valor v WHERE v.orden_pago_id = o.id), 0)::text AS total,
            -- Desde dónde salió y qué pagó (Fer, 01/12/2026: en la ficha del proveedor no se veía el detalle del pago).
            (SELECT string_agg(initcap(replace(v.medio, '_', ' ')) || COALESCE(' · ' || cu.nombre, '') || COALESCE(' · ' || v.referencia, ''), ', ' ORDER BY v.importe DESC)
               FROM fin.orden_pago_valor v LEFT JOIN fin.cuenta cu ON cu.id = v.cuenta_id WHERE v.orden_pago_id = o.id) AS valores,
            (SELECT string_agg(CASE c.tipo WHEN 'factura' THEN 'Factura' WHEN 'nota_debito' THEN 'ND' ELSE 'NC' END || ' ' || c.letra || ' '
                               || lpad(c.punto_venta::text, 5, '0') || '-' || lpad(c.numero::text, 8, '0'), ', ' ORDER BY c.fecha)
               FROM fin.orden_pago_aplicacion a JOIN fin.comprobante c ON c.id = a.comprobante_id WHERE a.orden_pago_id = o.id) AS aplica
       FROM fin.orden_pago o JOIN logic.proveedor pv ON pv.id = o.proveedor_id JOIN org.sociedad so ON so.id = o.sociedad_id
      WHERE ($1::uuid IS NULL OR o.proveedor_id = $1) AND ($2::text IS NULL OR o.estado = $2) AND ($3::uuid IS NULL OR o.sociedad_id = $3)
      ORDER BY o.fecha DESC, o.numero DESC LIMIT 300`, [texto(req.query.proveedor), texto(req.query.estado), texto(req.query.sociedad)]);
  res.json({ ok: true, ordenes: rows.map(o => ({ ...o, nro: nroOP(o.numero) })) });
}));

// Lo que se le puede pagar a un proveedor: facturas y notas de débito con pendiente, y notas de
// crédito sin factura con crédito disponible. Con ?sociedad=, sólo los de esa sociedad (una orden paga los de una sola).
r.get('/fin/pendientes', h(async (req, res) => {
  const proveedor = texto(req.query.proveedor, { campo: 'el proveedor', requerido: true }), soc = texto(req.query.sociedad);
  const [deudas, creditos, saldo] = await Promise.all([
    pool.query(`SELECT comprobante_id, tipo, letra, punto_venta, numero, fecha, vencimiento, pendiente::text, sociedad_id,
                       (vencimiento - current_date) AS dias
                  FROM fin.comprobante_pendiente WHERE proveedor_id = $1::uuid AND pendiente > 0 AND ($2::uuid IS NULL OR sociedad_id = $2)
                 ORDER BY vencimiento, fecha`, [proveedor, soc]),
    pool.query(`SELECT comprobante_id, 'nota_credito' AS tipo, letra, punto_venta, numero, fecha, disponible::text, sociedad_id
                  FROM fin.credito_pendiente WHERE proveedor_id = $1::uuid AND disponible > 0 AND ($2::uuid IS NULL OR sociedad_id = $2)
                 ORDER BY fecha`, [proveedor, soc]),
    pool.query(`SELECT COALESCE(SUM(saldo), 0)::text AS saldo FROM fin.saldo_proveedor_sociedad
                 WHERE proveedor_id = $1::uuid AND ($2::uuid IS NULL OR sociedad_id = $2)`, [proveedor, soc]),
  ]);
  res.json({ ok: true, deudas: deudas.rows.map(c => ({ ...c, nro: nroComp(c) })), creditos: creditos.rows.map(c => ({ ...c, nro: nroComp(c) })),
             saldo: saldo.rows[0] ? saldo.rows[0].saldo : '0' });
}));

r.get('/fin/ordenes-pago/:id', h(async (req, res) => {
  const { rows: [o] } = await pool.query(
    `SELECT o.*, o.total_valores::text, o.total_retenciones::text, o.total_aplicado::text, o.a_cuenta::text,
            pv.nombre AS proveedor, pv.cuit, so.nombre AS sociedad,
            COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.creado_por), o.creado_por) AS creado_por_nombre, COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.registrado_por), o.registrado_por) AS registrado_por_nombre, COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = o.anulado_por), o.anulado_por) AS anulado_por_nombre
       FROM fin.orden_pago o JOIN logic.proveedor pv ON pv.id = o.proveedor_id JOIN org.sociedad so ON so.id = o.sociedad_id
      WHERE o.id = $1::uuid`, [req.params.id]);
  if (!o) throw new ErrorUsuario('No existe esa orden de pago.', 404);
  const [ap, ret, val, tes] = await Promise.all([
    pool.query(`SELECT a.comprobante_id, a.importe::text, c.tipo, c.letra, c.punto_venta, c.numero, c.fecha, c.total::text
                  FROM fin.orden_pago_aplicacion a JOIN fin.comprobante c ON c.id = a.comprobante_id
                 WHERE a.orden_pago_id = $1 ORDER BY c.fecha`, [o.id]),
    pool.query(`SELECT id, impuesto, jurisdiccion, regimen, certificado, importe::text FROM fin.orden_pago_retencion WHERE orden_pago_id = $1`, [o.id]),
    pool.query(`SELECT v.id, v.medio, v.cuenta_id, cu.nombre AS cuenta, v.cheque_id, v.importe::text, v.referencia,
                       v.cheque_numero, v.cheque_formato, v.cheque_fecha_pago, ch.banco AS cheque_banco, ch.numero AS cheque_nro,
                       ch.fecha_pago AS cheque_pago, ch.estado AS cheque_estado
                  FROM fin.orden_pago_valor v LEFT JOIN fin.cuenta cu ON cu.id = v.cuenta_id LEFT JOIN fin.cheque ch ON ch.id = v.cheque_id
                 WHERE v.orden_pago_id = $1`, [o.id]),
    pool.query(`SELECT m.id, m.fecha, m.ocurrido_en, cu.nombre AS cuenta, m.tipo, m.entrada::text, m.salida::text, m.concepto,
                       COALESCE((SELECT u.nombre FROM org.usuario u WHERE u.usuario = m.registrado_por), m.registrado_por) AS registrado_por_nombre
                  FROM fin.movimiento_tes m JOIN fin.cuenta cu ON cu.id = m.cuenta_id WHERE m.orden_pago_id = $1 ORDER BY m.id`, [o.id]),
  ]);
  res.json({ ok: true, orden: { ...o, nro: nroOP(o.numero), aplicaciones: ap.rows.map(a => ({ ...a, nro: nroComp(a) })),
    retenciones: ret.rows, valores: val.rows, movimientos: tes.rows } });
}));

const IMPUESTOS = ['ganancias', 'iva', 'iibb', 'suss', 'otra'];
const MEDIOS = ['transferencia', 'efectivo', 'cheque_propio', 'cheque_tercero'];

function leerOrden(b) {
  const o = {
    proveedor_id: texto(b.proveedor_id, { campo: 'el proveedor', requerido: true }),
    // La sociedad que paga; sin elegir, la de los comprobantes que aplica (sociedadDeOrden).
    sociedad_id: texto(b.sociedad_id),
    fecha: fecha(b.fecha, { campo: 'Fecha' }), notas: texto(b.notas),
  };
  o.aplicaciones = (Array.isArray(b.aplicaciones) ? b.aplicaciones : []).filter(a => a.importe).map((a, i) => ({
    comprobante_id: texto(a.comprobante_id, { campo: `el comprobante ${i + 1}`, requerido: true }),
    importe: importe(a.importe, `Importe aplicado ${i + 1}`) }));
  o.retenciones = (Array.isArray(b.retenciones) ? b.retenciones : []).filter(x => x.importe).map((x, i) => {
    const t = { impuesto: texto(x.impuesto, { campo: `el impuesto de la retención ${i + 1}`, requerido: true }),
                jurisdiccion: texto(x.jurisdiccion), regimen: texto(x.regimen), certificado: texto(x.certificado),
                importe: importe(x.importe, `Importe de la retención ${i + 1}`) };
    if (!IMPUESTOS.includes(t.impuesto)) throw new ErrorUsuario(`Impuesto inválido en la retención ${i + 1}.`);
    return t;
  });
  o.valores = (Array.isArray(b.valores) ? b.valores : []).filter(x => x.importe || x.cheque_id).map((x, i) => {
    const v = { medio: texto(x.medio, { campo: `el medio del valor ${i + 1}`, requerido: true }), cuenta_id: texto(x.cuenta_id),
                cheque_id: texto(x.cheque_id), importe: importe(x.importe, `Importe del valor ${i + 1}`), referencia: texto(x.referencia),
                cheque_numero: texto(x.cheque_numero), cheque_formato: texto(x.cheque_formato) || null,
                cheque_fecha_pago: fecha(x.cheque_fecha_pago, { campo: `Fecha de pago del cheque ${i + 1}` }) };
    if (!MEDIOS.includes(v.medio)) throw new ErrorUsuario(`Medio de pago inválido en el valor ${i + 1}.`);
    if (v.medio !== 'cheque_tercero') v.cheque_id = null;
    if (v.medio === 'cheque_tercero') v.cuenta_id = null;
    if (v.medio !== 'cheque_propio') { v.cheque_numero = null; v.cheque_fecha_pago = null; v.cheque_formato = null; }
    if (v.medio !== 'cheque_tercero' && !v.cuenta_id) throw new ErrorUsuario(`Falta la cuenta del valor ${i + 1}.`);
    if (v.medio === 'cheque_tercero' && !v.cheque_id) throw new ErrorUsuario(`Falta elegir el cheque del valor ${i + 1}.`);
    if (v.medio === 'cheque_propio' && (!v.cheque_numero || !v.cheque_fecha_pago))
      throw new ErrorUsuario(`El cheque propio del valor ${i + 1} necesita número y fecha de pago.`);
    return v;
  });
  return o;
}

// La sociedad de la orden: la elegida o la de sus comprobantes (todos de la misma: lo controla la base).
async function sociedadDeOrden(c, o) {
  if (o.sociedad_id) return o.sociedad_id;
  const ids = o.aplicaciones.map(a => a.comprobante_id);
  const { rows } = ids.length ? await c.query('SELECT DISTINCT sociedad_id FROM fin.comprobante WHERE id = ANY($1::uuid[])', [ids]) : { rows: [] };
  if (rows.length > 1) throw new ErrorUsuario('Los comprobantes elegidos son de sociedades distintas: una orden de pago paga los de una sola.');
  if (!rows.length) throw new ErrorUsuario('Elegí la sociedad que paga.');
  return rows[0].sociedad_id;
}
async function guardarDetalleOrden(c, id, o) {
  for (const t of ['orden_pago_aplicacion', 'orden_pago_retencion', 'orden_pago_valor'])
    await c.query(`DELETE FROM fin.${t} WHERE orden_pago_id = $1`, [id]);
  for (const a of o.aplicaciones)
    await c.query('INSERT INTO fin.orden_pago_aplicacion (orden_pago_id, comprobante_id, importe) VALUES ($1,$2,$3)', [id, a.comprobante_id, a.importe]);
  for (const t of o.retenciones)
    await c.query('INSERT INTO fin.orden_pago_retencion (orden_pago_id, impuesto, jurisdiccion, regimen, certificado, importe) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, t.impuesto, t.jurisdiccion, t.regimen, t.certificado, t.importe]);
  for (const v of o.valores)
    await c.query(
      `INSERT INTO fin.orden_pago_valor (orden_pago_id, medio, cuenta_id, cheque_id, importe, referencia, cheque_numero, cheque_formato, cheque_fecha_pago)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, v.medio, v.cuenta_id, v.cheque_id, v.importe, v.referencia, v.cheque_numero, v.cheque_formato, v.cheque_fecha_pago]);
}

r.post('/fin/ordenes-pago', h(async (req, res) => {
  const o = leerOrden(req.body);
  const id = await enTransaccion(async c => {
    const { rows: [n] } = await c.query('INSERT INTO fin.orden_pago (proveedor_id, fecha, notas, sociedad_id) VALUES ($1,COALESCE($2::date, current_date),$3,$4) RETURNING id',
      [o.proveedor_id, o.fecha, o.notas, await sociedadDeOrden(c, o)]);
    await guardarDetalleOrden(c, n.id, o);
    return n.id;
  });
  res.status(201).json({ ok: true, id });
}));

r.put('/fin/ordenes-pago/:id', h(async (req, res) => {
  const o = leerOrden(req.body);
  await enTransaccion(async c => {
    // El detalle se borra antes de cambiar la cabecera: con renglones la orden no cambia de sociedad (lo controla la base).
    for (const t of ['orden_pago_aplicacion', 'orden_pago_retencion', 'orden_pago_valor'])
      await c.query(`DELETE FROM fin.${t} WHERE orden_pago_id = $1::uuid`, [req.params.id]);
    const { rowCount } = await c.query(
      `UPDATE fin.orden_pago SET proveedor_id=$1, fecha=COALESCE($2::date, fecha), notas=$3, sociedad_id=$5 WHERE id=$4::uuid AND estado = 'borrador'`,
      [o.proveedor_id, o.fecha, o.notas, req.params.id, await sociedadDeOrden(c, o)]);
    if (!rowCount) throw new ErrorUsuario('La orden de pago no existe o ya no está en borrador.');
    await guardarDetalleOrden(c, req.params.id, o);
  });
  res.json({ ok: true, id: req.params.id });
}));

r.delete('/fin/ordenes-pago/:id', h(async (req, res) => {
  const { rowCount } = await pool.query(`DELETE FROM fin.orden_pago WHERE id = $1::uuid AND estado = 'borrador'`, [req.params.id]);
  if (!rowCount) throw new ErrorUsuario('Sólo se borra una orden de pago en borrador.');
  res.json({ ok: true });
}));

r.post('/fin/ordenes-pago/:id/registrar', h(async (req, res) => {
  await pool.query('SELECT fin.registrar_orden_pago($1::uuid)', [req.params.id]);
  res.json({ ok: true });
}));

r.post('/fin/ordenes-pago/:id/anular', h(async (req, res) => {
  await pool.query('SELECT fin.anular_orden_pago($1::uuid, $2)', [req.params.id, texto(req.body.motivo, { campo: 'el motivo', requerido: true })]);
  res.json({ ok: true });
}));

// ── Retenciones practicadas (CSV para el contador) ───────────────────────────────────────────
r.get('/fin/retenciones', h(async (req, res) => {
  const mes = texto(req.query.mes, { campo: 'el mes', requerido: true });
  if (!/^\d{4}-\d{2}$/.test(mes)) throw new ErrorUsuario('El mes va como AAAA-MM.');
  // De una sociedad (el agente de retención es la sociedad que paga).
  const { rows: [so] } = await pool.query('SELECT id, nombre FROM org.sociedad WHERE id = $1::uuid',
    [texto(req.query.sociedad, { campo: 'la sociedad', requerido: true })]);
  if (!so) throw new ErrorUsuario('No existe esa sociedad.');
  const { rows } = await pool.query(
    `SELECT to_char(o.fecha, 'DD/MM/YYYY') AS fecha, o.numero, COALESCE(pv.razon_social, pv.nombre) AS proveedor, pv.cuit, r.impuesto, r.jurisdiccion,
            r.regimen, r.certificado, r.importe::text,
            (SELECT SUM(a.importe) FILTER (WHERE c.tipo <> 'nota_credito') - COALESCE(SUM(a.importe) FILTER (WHERE c.tipo = 'nota_credito'), 0)
               FROM fin.orden_pago_aplicacion a JOIN fin.comprobante c ON c.id = a.comprobante_id WHERE a.orden_pago_id = o.id)::text AS base
       FROM fin.orden_pago_retencion r JOIN fin.orden_pago o ON o.id = r.orden_pago_id JOIN logic.proveedor pv ON pv.id = o.proveedor_id
      WHERE o.estado = 'registrada' AND to_char(o.fecha, 'YYYY-MM') = $1 AND o.sociedad_id = $2 ORDER BY o.fecha, o.numero`, [mes, so.id]);
  const IMP = { ganancias: 'Ganancias', iva: 'IVA', iibb: 'Ingresos Brutos', suss: 'SUSS', otra: 'Otra' };
  const esc = s => s == null ? '' : /[;"\n]/.test(String(s)) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s);
  const csv = '﻿' + ['Fecha;Orden de pago;Proveedor;CUIT;Impuesto;Jurisdicción;Régimen;Certificado;Base (aplicado);Importe retenido',
    ...rows.map(x => [x.fecha, nroOP(x.numero), esc(x.proveedor), x.cuit || '', IMP[x.impuesto], esc(x.jurisdiccion), esc(x.regimen),
      esc(x.certificado), (x.base || '').replace('.', ','), x.importe.replace('.', ',')].join(';'))].join('\r\n') + '\r\n';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="retenciones-${so.nombre.replace(/[^A-Za-z0-9]+/g, '-').replace(/-+$/, '')}-${mes}.csv"`);
  res.send(csv);
}));

// ── Conciliación bancaria ────────────────────────────────────────────────────────────────────
// Importe del extracto -> texto NUMERIC. El usuario dice cuál es el separador decimal: "1.234" no
// se puede adivinar (¿mil doscientos treinta y cuatro, o uno con 234?). Paréntesis = negativo.
function importeExtracto(v, decimal, n) {
  let s = String(v ?? '').trim().replace(/[$\s]/g, '');
  // Vacío o un guion solo (Brubank pone "-" en la columna que no corresponde): no hay importe.
  if (!s || s === '-') return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  s = decimal === ',' ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new ErrorUsuario(`Fila ${n}: "${v}" no es un importe.`);
  return (neg ? '-' : '') + s;
}
function fechaExtracto(v, n) {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (!m) throw new ErrorUsuario(`Fila ${n}: "${v}" no es una fecha (se espera DD/MM/AAAA).`);
  const anio = m[3].length === 2 ? '20' + m[3] : m[3];
  const [d, mes] = [+m[1], +m[2]];
  if (mes < 1 || mes > 12 || d < 1 || d > new Date(Date.UTC(+anio, mes, 0)).getUTCDate())
    throw new ErrorUsuario(`Fila ${n}: "${v}" no es una fecha válida.`);
  return `${anio}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

// El número de operación del procesador al que se refiere una línea: un cargo o un impuesto lo nombran en la
// referencia ("Gasto por transferencia: 1580009466", "... Ingreso #1580009466", "Pago Cliente - 1580387104"); un
// ingreso es su propio número, el que va en el concepto ("Transferencia Bancaria Ingreso - 1580009466").
const numeroEnConcepto = l => (String(l.concepto).match(/\b(\d{6,})\b/) || [])[1] || null;
function operacionDe(l) {
  const m = String(l.referencia).match(/(?:#|Pago Cliente\s*-\s*|transferencia:\s*)(\d{6,})/i);
  return m ? m[1] : numeroEnConcepto(l);
}

// Un extracto con el formato de un procesador (el de Pago24 por sus conceptos; el de Mercado Pago lo reconoce la
// pantalla) va en la cuenta donde deposita ese procesador: en otra cuenta se conciliaría contra lo que no es (pasó con
// el de Pago24 importado en Brubank).
const FORMATOS = [
  { nombre: 'Pago24', marca: 'pago24',
    es: f => /^(recaudaci[oó]n|gasto transacci[oó]n|liquidaci[oó]n impuesto|pago cliente|transferencia bancaria (egreso|ingreso))\s*-\s*\d{6,}/i.test(String(f.concepto || '').trim())
      || /AR_(IVA|DCB|IIBB|GAN)\b/.test(String(f.referencia || '')) },
  { nombre: 'Mercado Pago', marca: 'mercadopago', es: f => /^(cobro|comisi[oó]n) mercado pago/i.test(String(f.concepto || '').trim()) },
];
async function exigirCuentaDelFormato(cuenta, filas, formato) {
  const conDatos = filas.filter(f => String(f.fecha ?? '').trim());
  const fmt = formato === 'mercadopago' ? FORMATOS[1]
    : FORMATOS.find(x => conDatos.length && conDatos.filter(x.es).length * 5 >= conDatos.length);   // la quinta parte alcanza
  if (!fmt) return;
  const { rows } = await pool.query(
    `SELECT p.nombre, p.marca, p.cuenta_acredita_id, c.nombre AS cuenta FROM fin.procesador p LEFT JOIN fin.cuenta c ON c.id = p.cuenta_acredita_id WHERE p.activo`);
  // Puede haber más de un procesador del mismo tipo (Mercado Pago de CORTAFUEGO y de SORELLE): vale la cuenta de cualquiera.
  const prs = rows.filter(x => x.marca === fmt.marca), pr = prs[0];
  if (!pr || prs.some(x => x.cuenta_acredita_id === cuenta)) return;
  const cuentas = prs.filter(x => x.cuenta_acredita_id).map(x => x.cuenta);
  if (!cuentas.length) throw new ErrorUsuario(`Es un extracto de ${fmt.nombre}: primero indicá en Medios de pago en qué cuenta deposita ${pr.nombre}.`);
  throw new ErrorUsuario(`Es un extracto de ${fmt.nombre}: va en ${cuentas.length > 1 ? 'una de las cuentas ' + cuentas.join(' o ') : 'la cuenta ' + cuentas[0]}, no en esta.`);
}

// Con dos cuentas de Mercado Pago (CORTAFUEGO y SORELLE), la marca no alcanza para saber cuál es (25/11/2026: el de SORELLE se importó
// en MERCADO PAGO CF y la conciliación automática asentó 230 cargos ajenos). Dos pistas, en orden:
//   1. el número de usuario de Mercado Pago que trae el nombre del archivo ("reserve-release-1966327435-…"): si ya se importó un
//      archivo con ese número en otra cuenta, va ahí;
//   2. el saldo: el inicial del archivo tiene que ser el final del último extracto de la cuenta; si coincide con el de otra cuenta
//      de Mercado Pago y no con el de ésta, va en la otra.
async function exigirCuentaMercadoPago(cuenta, archivo, saldoInicial) {
  const { rows: cuentas } = await pool.query(
    `SELECT DISTINCT c.id, c.nombre FROM fin.procesador p JOIN fin.cuenta c ON c.id = p.cuenta_acredita_id WHERE p.activo AND p.marca = 'mercadopago'`);
  if (cuentas.length < 2 || !cuentas.some(x => x.id === cuenta)) return;
  const otra = id => (cuentas.find(x => x.id === id) || {}).nombre;
  const nro = (String(archivo || '').match(/reserve-release-(\d+)-/) || [])[1];
  if (nro) {
    const { rows } = await pool.query(`SELECT DISTINCT cuenta_id FROM fin.extracto WHERE archivo LIKE $1 AND cuenta_id = ANY($2::uuid[])`,
      [`reserve-release-${nro}-%`, cuentas.map(x => x.id)]);
    const ids = rows.map(r => r.cuenta_id);
    if (ids.includes(cuenta)) return;
    if (ids.length) throw new ErrorUsuario(`Este reporte de Mercado Pago es de la cuenta ${nro}, que se importa en ${otra(ids[0])}: va ahí, no en esta.`);
  }
  if (!saldoInicial) return;
  const { rows: ult } = await pool.query(
    `SELECT DISTINCT ON (cuenta_id) cuenta_id, saldo_final::text FROM fin.extracto
      WHERE cuenta_id = ANY($1::uuid[]) AND saldo_final IS NOT NULL AND hasta < $2::date ORDER BY cuenta_id, hasta DESC, importado_en DESC`,
    [cuentas.map(x => x.id), saldoInicial.fecha]);
  const igual = ult.filter(u => centavos(u.saldo_final) === centavos(saldoInicial.saldo)).map(u => u.cuenta_id);
  const $p = v => '$' + Number(v).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (igual.length && !igual.includes(cuenta))
    throw new ErrorUsuario(`El saldo inicial del archivo (${$p(saldoInicial.saldo)}) es el saldo final del último extracto de ${otra(igual[0])}, `
      + `no el de esta cuenta: parece de la otra cuenta de Mercado Pago.`);
}

// Con la columna de saldo, cada fila tiene que cerrar con la anterior: saldo anterior + importe = saldo (en un archivo de
// la fecha más nueva a la más vieja, al revés). Si casi todas cierran restando, los débitos y los créditos quedaron
// cruzados al elegir las columnas (pasó con un extracto de Pago24: los cobros entraron como egresos y los cargos como
// ingresos, y no se pareó nada). Un archivo sin orden no se puede controlar y pasa.
function controlarSaldos(filas) {
  const pares = [];
  for (let i = 1; i < filas.length; i++) if (filas[i].imp !== null) pares.push([filas[i - 1], filas[i]]);
  if (pares.length < 5) return;
  const c = centavos, contar = f => pares.filter(f).length;
  const bien = Math.max(contar(([a, b]) => c(a.saldo) + c(b.imp) === c(b.saldo)),
                        contar(([a, b]) => a.imp !== null && c(b.saldo) + c(a.imp) === c(a.saldo)));
  const cruzado = Math.max(contar(([a, b]) => c(a.saldo) - c(b.imp) === c(b.saldo)),
                           contar(([a, b]) => a.imp !== null && c(b.saldo) - c(a.imp) === c(a.saldo)));
  if (cruzado >= pares.length * 0.8 && bien < pares.length * 0.2)
    throw new ErrorUsuario('Los débitos y los créditos están cruzados: según la columna de saldo, lo que figura como débito suma y lo que figura '
      + 'como crédito resta. Revisá las columnas (Débito y Crédito al revés, o el importe con el signo cambiado) y volvé a importar.');
}

// El período que declara el nombre del archivo ("2026-10-01 al 2026-10-31", "… a …"), si contiene todas las líneas, no es
// del futuro y no pasa de 62 días: si no, no se toma.
function periodoDeclarado(archivo, fechas) {
  const m = String(archivo || '').match(/(\d{4}-\d{2}-\d{2})\s+(?:al?|-)\s+(\d{4}-\d{2}-\d{2})/i);
  if (!m) return null;
  const [, desde, hasta] = m, hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  if (!(desde <= hasta) || hasta >= hoy || Number.isNaN(Date.parse(desde)) || Number.isNaN(Date.parse(hasta))) return null;
  if ((Date.parse(hasta) - Date.parse(desde)) / 864e5 > 62) return null;
  if (fechas.length && (fechas[0] < desde || fechas.at(-1) > hasta)) return null;
  return { desde, hasta };
}

// Importar un extracto ya separado en columnas (fecha, concepto, referencia, débito y crédito o importe, saldo): lo usan la
// pantalla (que mapea las columnas del archivo) y el portal de Pago24 (que baja el CSV). Reimportar no duplica.
// Huecos entre los extractos de una cuenta (Fer, 21/12/2026: faltó el reporte del 18/12 de MERCADO PAGO SORELLE y, como el último
// llegaba al 20/12, nada lo avisaba): días que ningún extracto cubre entre el primero y el último, y dos extractos seguidos cuyo
// saldo no cierra (el inicial de uno distinto del final del anterior). Sin movimientos de por medio, los saldos de los dos lados
// del hueco coinciden: se dice, pero el extracto falta igual.
async function huecosExtracto(q, cuenta) {
  const { rows } = await q.query(
    `WITH o AS (
       SELECT desde, hasta, saldo_inicial, saldo_final,
              MAX(hasta) OVER (ORDER BY desde, hasta, importado_en ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS cubierto,
              LAG(hasta) OVER (ORDER BY desde, hasta, importado_en) AS hasta_prev,
              LAG(saldo_final) OVER (ORDER BY desde, hasta, importado_en) AS saldo_prev
         FROM fin.extracto WHERE cuenta_id = $1::uuid AND desde IS NOT NULL AND hasta IS NOT NULL)
     SELECT 'dias' AS tipo, to_char(cubierto + 1, 'YYYY-MM-DD') AS desde, to_char(desde - 1, 'YYYY-MM-DD') AS hasta,
            saldo_prev::text AS saldo_antes, saldo_inicial::text AS saldo_despues
       FROM o WHERE desde > cubierto + 1
     UNION ALL
     SELECT 'saldo', to_char(hasta_prev, 'YYYY-MM-DD'), to_char(desde, 'YYYY-MM-DD'), saldo_prev::text, saldo_inicial::text
       FROM o WHERE desde = hasta_prev + 1 AND saldo_prev IS NOT NULL AND saldo_inicial IS NOT NULL AND saldo_prev <> saldo_inicial
     ORDER BY desde`, [cuenta]);
  const f = d => d.split('-').reverse().join('/');
  const $ = v => '$ ' + Number(v).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return rows.map(x => ({ ...x, texto: x.tipo === 'dias'
    ? `Falta el extracto ${x.desde === x.hasta ? `del ${f(x.desde)}` : `del ${f(x.desde)} al ${f(x.hasta)}`}`
      + (x.saldo_antes != null && x.saldo_antes === x.saldo_despues ? ' (los saldos de los dos lados coinciden: puede no tener movimientos)' : '')
    : `El extracto del ${f(x.hasta)} arranca en ${$(x.saldo_despues)} y el del ${f(x.desde)} terminó en ${$(x.saldo_antes)}: falta algo entre los dos` }));
}
async function importarExtracto(b) {
  const cuenta = texto(b.cuenta_id, { campo: 'la cuenta', requerido: true });
  const decimal = b.decimal === '.' ? '.' : ',';
  const filas = Array.isArray(b.filas) ? b.filas : [];
  // Un estado de cuenta de Brubank sin movimientos trae sólo el encabezado (pedido de Fer, 02/12/2026): vale igual, abajo.
  if (!filas.length && b.formato !== 'brubank') throw new ErrorUsuario('El extracto no tiene filas.');
  if (filas.length > 5000) throw new ErrorUsuario('Demasiadas filas: importá el extracto por mes.');
  await exigirCuentaDelFormato(cuenta, filas, b.formato);
  const lineas = [], vistas = new Map(), conSaldo = [];
  let saldoInicial = null, saldoFinal = null, finalFecha = null;
  filas.forEach((f, i) => {
    // Filas sin fecha: totales al pie y renglones en blanco.
    if (!String(f.fecha ?? '').trim()) return;
    // Los saldos que trae el extracto (si se indicó la columna): el inicial y el final, para controlar.
    if (f.saldo !== undefined && /saldo\s+inicial/i.test(f.concepto || '')) {
      saldoInicial = { fecha: fechaExtracto(f.fecha, i + 1), saldo: importeExtracto(f.saldo, decimal, i + 1) };
      conSaldo.push({ imp: null, saldo: saldoInicial.saldo }); return;
    }
    if (f.saldo !== undefined && /saldo\s+final/i.test(f.concepto || '')) { saldoFinal = importeExtracto(f.saldo, decimal, i + 1); finalFecha = fechaExtracto(f.fecha, i + 1); return; }
    // Débito y crédito en columnas separadas o un solo importe con signo: las dos formas existen.
    let imp = f.importe !== undefined && f.importe !== '' ? importeExtracto(f.importe, decimal, i + 1) : null;
    if (imp === null) {
      const deb = importeExtracto(f.debito, decimal, i + 1), cred = importeExtracto(f.credito, decimal, i + 1);
      if (deb && !/^-?0+(\.0+)?$/.test(deb)) imp = '-' + deb.replace('-', '');
      else if (cred && !/^-?0+(\.0+)?$/.test(cred)) imp = cred.replace('-', '');
    }
    if (imp === null || /^-?0+(\.0+)?$/.test(imp)) return;   // saldos iniciales, filas vacías
    const sal = f.saldo !== undefined && String(f.saldo).trim() !== '' && String(f.saldo).trim() !== '-' ? importeExtracto(f.saldo, decimal, i + 1) : null;
    if (sal !== null) conSaldo.push({ imp, saldo: sal });
    const l = { fecha: fechaExtracto(f.fecha, i + 1), concepto: String(f.concepto || '').trim().slice(0, 300),
                referencia: String(f.referencia || '').trim().slice(0, 100), importe: imp };
    l.operacion = operacionDe(l);
    // La hora de aprobación del cobro (Mercado Pago), para elegir la venta al conciliar; si no es una fecha y hora, no se toma.
    l.aprobada_en = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(f.aprobada_en || '')) && !isNaN(Date.parse(f.aprobada_en)) ? String(f.aprobada_en) : null;
    // El CBU o CVU de destino de una transferencia que sale (Mercado Pago, PAYOUT_BANK_ACCOUNT_NUMBER).
    l.cuenta_destino = /^\d{22}$/.test(String(f.cuenta_destino || '').trim()) ? String(f.cuenta_destino).trim() : null;
    const clave = [l.fecha, l.importe, l.concepto, l.referencia].join('|');
    l.ocurrencia = (vistas.get(clave) || 0) + 1; vistas.set(clave, l.ocurrencia);
    lineas.push(l);
  });
  controlarSaldos(conSaldo);
  // Sin filas de saldo inicial y final (Brubank trae el saldo en cada fila): salen de la columna de saldo, siempre que
  // todas las filas cierren con la anterior, en orden ascendente o descendente. Si no, no se adivina.
  if (!saldoInicial && conSaldo.length >= 2 && conSaldo.length === lineas.length) {
    // Hasta un centavo de diferencia por fila (26/12/2026: la billetera de PedidosYa redondea el saldo y una fila del 18/12 no cerraba
    // por un centavo, así que el extracto quedaba sin saldo inicial ni final).
    const k = centavos, n = conSaldo.length, casi = (a, b) => a - b <= 1n && b - a <= 1n;
    const sube = conSaldo.every((b, i) => i === 0 || casi(k(conSaldo[i - 1].saldo) + k(b.imp), k(b.saldo)));
    const baja = !sube && conSaldo.every((b, i) => i === 0 || casi(k(b.saldo) + k(conSaldo[i - 1].imp), k(conSaldo[i - 1].saldo)));
    if (sube || baja) {
      const [pri, ult] = sube ? [conSaldo[0], conSaldo[n - 1]] : [conSaldo[n - 1], conSaldo[0]];
      saldoInicial = { fecha: lineas.map(l => l.fecha).sort()[0], saldo: deCentavos(k(pri.saldo) - k(pri.imp)) };
      if (saldoFinal === null) saldoFinal = ult.saldo;
    }
  }
  // Brubank sin movimientos (pedido de Fer, 02/12/2026): no trae saldos, pero el nombre del archivo dice el período
  // ("[2026-11-29 al 2026-12-01]") y sin movimientos el saldo es el del último extracto. Así esos días quedan cubiertos.
  if (!lineas.length && !saldoInicial && b.formato === 'brubank') {
    const per = periodoDeclarado(b.archivo, []);
    if (!per) throw new ErrorUsuario('El extracto no tiene movimientos y el nombre del archivo no dice qué período cubre ("… 2026-11-29 al 2026-12-01 …"): bajalo de nuevo de Brubank sin cambiarle el nombre.');
    const { rows: [ult] } = await pool.query(
      `SELECT saldo_final::text AS saldo, to_char(hasta, 'YYYY-MM-DD') AS hasta FROM fin.extracto
        WHERE cuenta_id = $1::uuid AND saldo_final IS NOT NULL AND hasta IS NOT NULL ORDER BY hasta DESC, importado_en DESC LIMIT 1`, [cuenta]);
    if (!ult) throw new ErrorUsuario('El extracto no tiene movimientos y la cuenta no tiene otro extracto de donde tomar el saldo: importá primero uno con movimientos.');
    if (ult.hasta < per.desde && (Date.parse(per.desde) - Date.parse(ult.hasta)) / 864e5 > 1)
      throw new ErrorUsuario(`El extracto anterior llega hasta el ${ult.hasta.split('-').reverse().join('/')} y éste empieza el ${per.desde.split('-').reverse().join('/')}: falta el extracto del medio, que puede tener movimientos.`);
    saldoInicial = { fecha: per.desde, saldo: ult.saldo }; saldoFinal = ult.saldo;
  }
  // Sin movimientos vale si trae los saldos: el período queda cubierto (un día sin movimientos en Mercado Pago).
  if (!lineas.length && !(saldoInicial && saldoFinal !== null)) throw new ErrorUsuario('El extracto no tiene movimientos ni saldos.');
  if (b.formato === 'mercadopago') await exigirCuentaMercadoPago(cuenta, b.archivo, saldoInicial);
  const out = await enTransaccion(async c => {
    const { rows: [cu] } = await c.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid', [cuenta]);
    if (!cu || cu.tipo !== 'banco') throw new ErrorUsuario('El extracto es de una cuenta bancaria.');
    const fechas = lineas.map(l => l.fecha).sort();
    // El período del extracto: el de sus líneas, ampliado al que declara el nombre del archivo (Brubank: "[2026-10-01 al
    // 2026-10-31]"). Un fin de semana sin movimientos al final no es un día que falte (03/11/2026: el de octubre terminaba
    // el viernes 30 y el paso 3 pedía el 31).
    const per = periodoDeclarado(b.archivo, fechas);
    const desde = [(saldoInicial && saldoInicial.fecha) || fechas[0], per && per.desde].filter(Boolean).sort()[0] || null;
    // Un reporte de Mercado Pago sin movimientos no dice hasta qué día llega (sólo trae la fecha del saldo inicial): cubre hasta
    // el día anterior a cuando se generó, que va en el nombre ("reserve-release-<usuario>-manual-2026-11-28-121809.csv"). Pasó el
    // 28/11/2026: uno vacío del 25 al 27 quedó como del 25 y el paso 3 seguía pidiendo el extracto.
    const gen = !lineas.length && b.formato === 'mercadopago' && String(b.archivo || '').match(/reserve-release-\d+-\w+-(\d{4}-\d{2}-\d{2})-\d{6}/);
    const genHasta = gen ? new Date(Date.parse(gen[1] + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10) : null;
    const hasta = [fechas.at(-1), finalFecha, per && per.hasta, genHasta].filter(Boolean).sort().at(-1) || null;
    const { rows: [e] } = await c.query(
      'INSERT INTO fin.extracto (cuenta_id, archivo, saldo_inicial, saldo_final, desde, hasta) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [cuenta, texto(b.archivo), saldoInicial && saldoInicial.saldo, saldoFinal, desde, hasta]);
    // Una cuenta que recién empieza (sin movimientos) toma como apertura el saldo inicial del extracto, el día
    // anterior al período del extracto: así su saldo puede coincidir con el del extracto desde el primer día (decisión de Fer).
    // Antes del período, no de la primera línea (18/11/2026: el de Brubank de octubre empezaba el 01/10 por el nombre del
    // archivo y su primera línea era del 02/10; la apertura quedó el 01/10 y aparecía como "en el sistema, pero no en el extracto").
    let apertura = null;
    if (saldoInicial && !/^-?0+(\.0+)?$/.test(saldoInicial.saldo)) {
      // Lo anulado no cuenta: una cuenta a la que se le deshizo todo (03/11/2026, Pago24) vuelve a empezar.
      const { rows: [{ hay }] } = await c.query(
        `SELECT EXISTS (SELECT 1 FROM fin.movimiento_tes m WHERE m.cuenta_id = $1 AND m.anula_a IS NULL
                          AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)) AS hay`, [cuenta]);
      if (!hay) {
        const neg = saldoInicial.saldo.startsWith('-');
        await c.query(
          `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1::date - 1, $2, $3, $4, $5, 'Saldo de apertura según extracto')`,
          [desde || saldoInicial.fecha, cuenta, neg ? 'egreso' : 'ingreso', neg ? 0 : saldoInicial.saldo, neg ? saldoInicial.saldo.slice(1) : 0]);
        apertura = saldoInicial.saldo;
      }
    }
    let nuevas = 0, completadas = 0;
    for (const l of lineas) {
      // Una línea ya importada sin la hora de aprobación o sin la cuenta destino las toma al volver a importar el archivo.
      const { rows: [ins] } = await c.query(
        `INSERT INTO fin.extracto_linea (extracto_id, cuenta_id, fecha, concepto, referencia, importe, ocurrencia, operacion, aprobada_en, cuenta_destino)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (cuenta_id, fecha, importe, concepto, referencia, ocurrencia) DO UPDATE
           SET aprobada_en = COALESCE(fin.extracto_linea.aprobada_en, EXCLUDED.aprobada_en),
               cuenta_destino = COALESCE(fin.extracto_linea.cuenta_destino, EXCLUDED.cuenta_destino)
           WHERE (fin.extracto_linea.aprobada_en IS NULL AND EXCLUDED.aprobada_en IS NOT NULL)
              OR (fin.extracto_linea.cuenta_destino IS NULL AND EXCLUDED.cuenta_destino IS NOT NULL)
         RETURNING (xmax = 0) AS nueva`, [e.id, cuenta, l.fecha, l.concepto, l.referencia, l.importe, l.ocurrencia, l.operacion, l.aprobada_en, l.cuenta_destino]);
      if (ins && ins.nueva) nuevas++;
      else if (ins && l.cuenta_destino) completadas++;
    }
    await c.query('UPDATE fin.extracto SET lineas_nuevas = $1, lineas_repetidas = $2 WHERE id = $3', [nuevas, lineas.length - nuevas, e.id]);
    return { nuevas, repetidas: lineas.length - nuevas, cuentas_destino: completadas, apertura, saldo_final: saldoFinal };
  });
  out.huecos = (await huecosExtracto(pool, cuenta)).map(x => x.texto);
  return out;
}
// El resumen de cuenta de Mercado Pago importado solo (pedido de Fer, 10/11/2026): no crea líneas; completa a quién se pagó o de
// quién se recibió en las líneas que ya están, por el número de operación. Los impuestos, cargos y retenciones de esa operación
// no lo toman (no son el pago). Lo que ya tenía destinatario no se pisa.
r.post('/fin/extractos/destinatarios', h(async (req, res) => {
  const cuenta = texto(req.body.cuenta_id, { campo: 'la cuenta', requerido: true });
  const filas = (Array.isArray(req.body.filas) ? req.body.filas : []).filter(f => /^[\w-]{4,40}$/.test(String(f.operacion || '')) && String(f.destinatario || '').trim());
  if (!filas.length) throw new ErrorUsuario('El archivo no trae movimientos con número de operación.');
  if (filas.length > 20000) throw new ErrorUsuario('Demasiadas filas: importá el resumen por mes.');
  const out = await enTransaccion(async c => {
    const { rows: [cu] } = await c.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid', [cuenta]);
    if (!cu) throw new ErrorUsuario('No existe esa cuenta.');
    const { rowCount } = await c.query(
      `UPDATE fin.extracto_linea l SET destinatario = f.destinatario
         FROM (SELECT DISTINCT ON (x->>'operacion') x->>'operacion' AS operacion, left(btrim(x->>'destinatario'), 200) AS destinatario
                 FROM jsonb_array_elements($2::jsonb) x) f
        -- La operación es el número al final del concepto ("Transferencia a banco 5645… - 183103259706": el primero es la cuenta destino).
        WHERE l.cuenta_id = $1::uuid AND COALESCE(substring(l.concepto from ' - ([0-9A-Za-z]+)$'), l.operacion) = f.operacion AND l.destinatario IS NULL
          AND l.concepto !~* '^(impuesto|retenci|comisi|cargo|iva|percepci)'`, [cuenta, JSON.stringify(filas)]);
    const reglas = await aplicarReglas(c, cuenta);
    return { completadas: rowCount, reglas };
  });
  res.json({ ok: true, ...out });
}));
r.post('/fin/extractos', h(async (req, res) => { res.status(201).json({ ok: true, ...await importarExtracto(req.body) }); }));

// Lo que falta conciliar de una cuenta, con candidatos para cada línea: movimientos sin conciliar
// del mismo importe y cheques propios emitidos por ese importe, con la fecha más cercana primero.
r.get('/fin/conciliacion', h(async (req, res) => {
  const cuenta = texto(req.query.cuenta, { campo: 'la cuenta', requerido: true });
  const lado = ['ingresos', 'egresos'].includes(req.query.lado) ? req.query.lado : null;
  const [lineas, movs, cheques, hechas] = await Promise.all([
    // Con la cuenta de destino (15/11/2026): el proveedor que ya cobró en ese CBU (fin.proveedor_cbu) o la cuenta propia.
    pool.query(`SELECT l.id, l.fecha, CASE WHEN l.destinatario IS NOT NULL THEN l.concepto || ' · ' || l.destinatario ELSE l.concepto END AS concepto,
                       l.referencia, l.importe::text, l.cuenta_destino, l.operacion, l.aprobada_en, pc.proveedor_id AS proveedor_cbu_id, pv.nombre AS proveedor_cbu,
                       cp.id AS cuenta_propia_id, cp.nombre AS cuenta_propia
                  FROM fin.extracto_linea l
                  LEFT JOIN fin.proveedor_cbu pc ON pc.cbu = l.cuenta_destino LEFT JOIN logic.proveedor pv ON pv.id = pc.proveedor_id
                  LEFT JOIN LATERAL (SELECT id, nombre FROM fin.cuenta WHERE cbu = l.cuenta_destino AND id <> l.cuenta_id ORDER BY activa DESC LIMIT 1) cp ON true
                 WHERE l.cuenta_id = $1::uuid AND l.compensa_a IS NULL AND l.descartada IS NULL AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
                 ORDER BY l.fecha, l.id`, [cuenta]),
    // Los movimientos que deberían aparecer en el extracto: desde que empiezan los extractos importados (la apertura
    // y lo anterior no van a aparecer nunca), y sin los anulados ni sus anulaciones (se cancelan entre sí).
    pool.query(`SELECT m.id, m.fecha, m.tipo, m.concepto, m.gasto, (m.entrada - m.salida)::text AS importe FROM fin.movimiento_tes m
                 WHERE m.cuenta_id = $1::uuid AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
                   AND m.tipo <> 'anulacion' AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
                   AND m.fecha >= COALESCE((SELECT MIN(desde) FROM fin.extracto e WHERE e.cuenta_id = m.cuenta_id), '-infinity'::date)
                   AND m.concepto IS DISTINCT FROM 'Saldo de apertura según extracto'
                 ORDER BY m.fecha, m.id`, [cuenta]),
    pool.query(`SELECT id, numero, fecha_pago, (-importe)::text AS importe, proveedor_id FROM fin.cheque
                 WHERE cuenta_id = $1::uuid AND tipo = 'propio' AND estado = 'emitido'`, [cuenta]),
    pool.query(`SELECT COUNT(*)::int AS lineas, COALESCE(SUM(l.importe) FILTER (WHERE l.importe > 0), 0)::text AS ingresos,
                       COALESCE(-SUM(l.importe) FILTER (WHERE l.importe < 0), 0)::text AS egresos,
                       (SELECT COUNT(*)::int FROM fin.extracto_linea c WHERE c.cuenta_id = $1::uuid AND c.compensa_a IS NOT NULL) AS compensadas
                  FROM fin.extracto_linea l WHERE l.cuenta_id = $1::uuid AND EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`, [cuenta]),
  ]);
  // Importes exactos (texto NUMERIC normalizado), distancia de fechas en días: no hay float en juego.
  const norm = v => { let [e, d = ''] = String(v).split('.'); return e + '.' + (d + '00').slice(0, 2); };
  const dias = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);
  const out = lineas.rows.map(l => {
    const cand = [
      ...movs.rows.filter(m => norm(m.importe) === norm(l.importe) && dias(m.fecha, l.fecha) <= 10)
        .map(m => ({ tipo: 'movimiento', id: m.id, fecha: m.fecha, descripcion: m.concepto || m.tipo, dias: dias(m.fecha, l.fecha) })),
      ...cheques.rows.filter(ch => norm(ch.importe) === norm(l.importe))
        .map(ch => ({ tipo: 'cheque', id: ch.id, fecha: ch.fecha_pago, descripcion: `Cheque propio Nº ${ch.numero} (vence ${ch.fecha_pago})`, dias: dias(ch.fecha_pago, l.fecha) })),
    ].sort((a, b) => a.dias - b.dias);
    return { ...l, lado: ladoDe(l), candidatos: cand };
  }).filter(l => !lado || l.lado === lado);
  // Un movimiento que todavía no está en el extracto: lo que entra es de ingresos; lo que sale, de egresos.
  const movsLado = movs.rows.map(m => ({ ...m, lado: String(m.importe).startsWith('-') && !m.gasto ? 'egresos' : 'ingresos' }))
    .filter(m => !lado || m.lado === lado);
  const { rows: extractos } = await pool.query(
    `SELECT e.id, e.archivo, e.importado_en, e.importado_por, to_char(e.desde, 'YYYY-MM-DD') AS desde, to_char(e.hasta, 'YYYY-MM-DD') AS hasta,
            (SELECT COUNT(*)::int FROM fin.extracto_linea l WHERE l.extracto_id = e.id) AS lineas,
            (SELECT COUNT(*)::int FROM fin.extracto_linea l WHERE l.extracto_id = e.id
                AND (l.compensa_a IS NOT NULL OR l.descartada IS NOT NULL OR EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id))) AS conciliadas
       FROM fin.extracto e WHERE e.cuenta_id = $1::uuid ORDER BY e.importado_en DESC LIMIT 20`, [cuenta]);
  // Los cobros del procesador de la cuenta que esperan el extracto (no los de lotes): para parear a mano una línea, y los que
  // ya deberían estar (4 días después de la venta o de su liquidación, dentro del extracto), para resolverlos. Sin PedidosYa
  // (13/11/2026: en BRUBANK salían 35 pedidos como "no aparecen en el extracto"): paga por semana, contra la liquidación, y lo
  // que falta de una semana se ve en el paso 1 de Ingresos, no pedido por pedido.
  const { rows: cobros } = lado === 'egresos' ? { rows: [] } : await pool.query(
    `SELECT p.id, t.id_externo, to_char(t.dia, 'YYYY-MM-DD') AS dia, p.importe::text, mp.tipo_operacion, i.nombre AS punto_venta, pr.marca,
            to_char(p.a_plazo_en, 'YYYY-MM-DD') AS a_plazo_en, p.a_plazo_por,
            (i.cuenta_efectivo_id IS NOT NULL) AS con_efectivo,
            COALESCE(p.liquida_el, (SELECT op.liquida_el FROM fin.operacion_portal op WHERE op.ticket_pago_id = p.id), t.dia) + CASE WHEN pr.marca = 'mercadopago' AND (mp.tipo_operacion = ANY($3::text[]) OR p.a_plazo_en IS NOT NULL) THEN $4::int
                                                 WHEN mp.tipo_operacion = ANY($2::text[]) THEN 1 ELSE 4 END
              <= (SELECT MAX(e.hasta) FROM fin.extracto e WHERE e.cuenta_id = $1::uuid)
            -- Para revisar en la cuenta donde deposita: la de su procesador, o la del procesador del portal que informó la operación.
            AND COALESCE((SELECT x.cuenta_acredita_id FROM fin.operacion_portal op JOIN fin.procesador x ON x.id = op.procesador_id
                           WHERE op.ticket_pago_id = p.id), pr.cuenta_acredita_id) = $1::uuid AS revisar
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
       JOIN fin.procesador pr ON pr.id = mp.procesador_id AND pr.id IN ${PROCS_CUENTA} AND pr.marca <> 'pedidosya'
      WHERE NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
        AND p.lote_id IS NULL
      ORDER BY t.dia, t.id_externo`, [cuenta, INMEDIATOS, A_PLAZO_MP, MARGEN_MP]);
  // Los cobros pendientes cargados con un medio de otro procesador, en un sistema de venta que también cobra con uno de esta
  // cuenta (pedido de Fer, 04/12/2026: la venta #2862 se cargó en Fudo como Mercado Pago y entró por PAGO 24 BLUE): para el pareo
  // manual, que en la misma confirmación cambia el medio y acredita. Los últimos 45 días, sin PedidosYa ni medios ya cambiados.
  const { rows: cobrosOtros } = lado === 'egresos' ? { rows: [] } : await pool.query(
    `SELECT p.id, t.id_externo, to_char(t.dia, 'YYYY-MM-DD') AS dia, p.importe::text, mp.tipo_operacion, i.nombre AS punto_venta,
            pr.nombre AS procesador, pr.marca, m.nombre AS medio
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
       JOIN fin.procesador pr ON pr.id = mp.procesador_id AND pr.id NOT IN ${PROCS_CUENTA} AND pr.marca <> 'pedidosya'
      WHERE NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
        AND p.importe > 0 AND p.lote_id IS NULL AND p.medio_original_id IS NULL AND i.sistema <> 'pedidosya'
        AND t.dia >= current_date - 45
        AND EXISTS (SELECT 1 FROM pos.medio m2 JOIN fin.medio_pago mp2 ON mp2.id = m2.medio_pago_id
                     WHERE m2.integracion_id = t.integracion_id AND m2.cuenta_id IS NOT NULL AND mp2.procesador_id IN ${PROCS_CUENTA})
      ORDER BY t.dia, t.id_externo`, [cuenta]);
  const { rows: descartadas } = await pool.query(
    `SELECT l.id, l.fecha, l.concepto, l.referencia, l.importe::text, l.descartada, l.descartada_por, l.descartada_en FROM fin.extracto_linea l
      WHERE l.cuenta_id = $1::uuid AND l.descartada IS NOT NULL ORDER BY l.fecha, l.id`, [cuenta]);
  res.json({ ok: true, cuenta_id: cuenta, lado, lineas: out, movimientos: movsLado, conciliado: hechas.rows[0], procesador: await resumenProcesador(cuenta),
    descartadas: descartadas.map(l => ({ ...l, lado: ladoDe(l) })).filter(l => !lado || l.lado === lado),
    sugerencias: lado === 'egresos' ? [] : await conDatosDeVenta(await sugerenciasProcesador(cuenta)), extractos, cobros, cobros_otros: cobrosOtros,
    perdidos: lado === 'egresos' ? [] : (await pool.query(PERDIDO_SQL, [cuenta])).rows,
    transferencias: (await transferenciasPropias(cuenta)).filter(x => !lado || ladoDe(x.linea) === lado),
    pagos_otra_cuenta: lado === 'ingresos' ? [] : await pagosEnOtraCuenta(pool, cuenta),
    pagar_facturas: lado === 'ingresos' ? [] : await facturasParaLineas(pool, cuenta),
    pagos_parecidos: lado === 'ingresos' ? [] : await pagosParecidos(pool, cuenta),
    // El cargo que el procesador suma a los pagos que salen de esta cuenta (PAGO 24 BLUE, 1%): la grilla de egresos lo separa.
    cargo_pagos: (await pool.query(`SELECT max(cargo_pagos)::text AS pct, min(nombre) AS procesador FROM fin.procesador
                                     WHERE cuenta_acredita_id = $1::uuid AND activo AND cargo_pagos IS NOT NULL`, [cuenta])).rows[0] });
}));

// Un pago a proveedor registrado desde otra cuenta (pedido de Fer, 02/12/2026: OP-000016 de SanCayetano quedó desde BRUBANK y la plata
// salió de MERCADO PAGO SORELLE). Una línea de egreso sin conciliar de esta cuenta cuyo número de operación, concepto o referencia
// contiene la referencia de un valor (transferencia o efectivo) de una orden de pago registrada desde OTRA cuenta, por el mismo
// importe, hasta 5 días de distancia, con el movimiento del pago sin conciliar. Sólo por referencia: el importe solo no alcanza.
async function pagosEnOtraCuenta(c, cuenta, lineaId = null) {
  const { rows } = await c.query(
    `SELECT l.id AS linea_id, o.id AS orden_pago_id, 'OP-' || lpad(o.numero::text, 6, '0') AS orden, pv.nombre AS proveedor,
            v.id AS valor_id, cu.id AS cuenta_id, cu.nombre AS cuenta, m.id AS movimiento_id, to_char(o.fecha, 'YYYY-MM-DD') AS fecha, v.referencia,
            (v.importe <> -l.importe) AS con_impuesto, (-l.importe)::text AS importe_linea, (v.importe + l.importe)::text AS impuesto
       FROM fin.extracto_linea l
       -- El impuesto que el banco debita aparte por la misma operación (Mercado Pago: débitos y créditos, 0,6%).
       CROSS JOIN LATERAL (SELECT coalesce(sum(-t.importe), 0) AS imp FROM fin.extracto_linea t
                            WHERE t.cuenta_id = l.cuenta_id AND t.operacion = l.operacion AND t.id <> l.id AND t.importe < 0
                              AND t.concepto ILIKE 'Impuesto%') ti
       JOIN fin.orden_pago_valor v ON v.medio IN ('transferencia', 'efectivo') AND length(v.referencia) >= 4
            AND ((v.importe = -l.importe AND v.cuenta_id <> l.cuenta_id)
                 OR (ti.imp > 0 AND abs(v.importe - (-l.importe + ti.imp)) <= 1))
            AND (coalesce(l.operacion, '') || ' ' || coalesce(l.concepto, '') || ' ' || coalesce(l.referencia, '')) LIKE '%' || v.referencia || '%'
       JOIN fin.orden_pago o ON o.id = v.orden_pago_id AND o.estado = 'registrada' AND abs(o.fecha - l.fecha) <= 5
       JOIN logic.proveedor pv ON pv.id = o.proveedor_id
       JOIN fin.cuenta cu ON cu.id = v.cuenta_id
       JOIN fin.movimiento_tes m ON m.orden_pago_id = o.id AND m.cuenta_id = v.cuenta_id AND m.tipo = 'pago' AND m.salida = v.importe AND m.anula_a IS NULL
      WHERE l.cuenta_id = $1::uuid AND l.importe < 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND ($2::bigint IS NULL OR l.id = $2::bigint)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id)
        AND NOT EXISTS (SELECT 1 FROM fin.orden_pago_valor w WHERE w.orden_pago_id = o.id AND w.medio NOT IN ('transferencia', 'efectivo'))
      ORDER BY l.id, abs(o.fecha - l.fecha)`, [cuenta, lineaId]);
  // Una línea, una orden: si hay más de una posible, ninguna (que se resuelva a mano).
  const porLinea = new Map();
  for (const r of rows) porLinea.set(r.linea_id, porLinea.has(r.linea_id) ? null : r);
  return [...porLinea.values()].filter(Boolean);
}

// Un pago ya registrado en la cuenta que no coincide exacto con la línea (Fer, 24/12/2026: la OP-000090 a Pilotti es de $3.646.637 y
// MERCADO PAGO SORELLE debitó $3.646.647; la automática sólo admite $1 de redondeo y la pantalla no dejaba elegir el pago). Para una
// línea de egreso sin conciliar, el egreso sin conciliar de la misma cuenta (pago de una orden, egreso manual o débito de cheque) más
// parecido, hasta 5 días de distancia y una diferencia de hasta $1.000 o el 1%. Cada movimiento para una sola línea, del más
// parecido al menos. Nunca automático: se confirma en la grilla de egresos y la diferencia va a Gastos bancarios.
async function pagosParecidos(c, cuenta, lineaId = null) {
  const { rows } = await c.query(
    `SELECT l.id AS linea_id, m.id AS movimiento_id, to_char(m.fecha, 'YYYY-MM-DD') AS fecha, m.salida::text AS importe, m.concepto,
            (-l.importe - m.salida)::text AS diferencia, 'OP-' || lpad(o.numero::text, 6, '0') AS orden, pv.nombre AS proveedor
       FROM fin.extracto_linea l
       JOIN fin.movimiento_tes m ON m.cuenta_id = l.cuenta_id AND m.anula_a IS NULL AND m.salida > 0 AND m.tipo IN ('pago', 'egreso', 'debito_cheque')
            AND abs(m.fecha - l.fecha) <= 5 AND m.salida <> -l.importe AND abs(-l.importe - m.salida) <= greatest(1000, -l.importe * 0.01)
       LEFT JOIN fin.orden_pago o ON o.id = m.orden_pago_id LEFT JOIN logic.proveedor pv ON pv.id = o.proveedor_id
      WHERE l.cuenta_id = $1::uuid AND l.importe < 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND ($2::bigint IS NULL OR l.id = $2::bigint)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id)
      ORDER BY abs(-l.importe - m.salida), abs(m.fecha - l.fecha), l.id, m.id`, [cuenta, lineaId]);
  const usL = new Set(), usM = new Set(), out = [];
  for (const r of rows) {
    if (usL.has(r.linea_id) || usM.has(r.movimiento_id)) continue;
    usL.add(r.linea_id); usM.add(r.movimiento_id); out.push(r);
  }
  return out;
}
r.post('/fin/conciliacion/pago-parecido', h(async (req, res) => {
  const linea = numero(req.body.linea_id, { campo: 'la línea', requerido: true });
  const mov = numero(req.body.movimiento_id, { campo: 'el pago', requerido: true });
  const out = await enTransaccion(async c => {
    const { rows: [l] } = await c.query('SELECT id, cuenta_id, fecha FROM fin.extracto_linea WHERE id = $1 FOR UPDATE', [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea.', 404);
    const p = (await pagosParecidos(c, l.cuenta_id, linea)).find(x => String(x.movimiento_id) === String(mov));
    if (!p) throw new ErrorUsuario('La línea ya no corresponde a ese pago: volvé a cargar la pantalla.');
    await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, mov]);
    const dif = centavos(p.diferencia), abs = deCentavos(dif < 0n ? -dif : dif);
    const { rows: [g] } = await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [l.fecha, l.cuenta_id, dif > 0n ? 'egreso' : 'ingreso', dif > 0n ? 0 : abs, dif > 0n ? abs : 0,
       `Diferencia con el pago · ${p.orden ? p.orden + ' ' + p.proveedor : p.concepto || 'pago'}`.slice(0, 300)]);
    const { rows: [rb] } = await c.query(`SELECT id FROM fin.rubro WHERE clave = 'bancario'`);
    if (rb) await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id) VALUES ($1,$2)', [g.id, rb.id]);
    await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, g.id]);
    return { orden: p.orden, diferencia: p.diferencia };
  });
  res.json({ ok: true, ...out });
}));

// Pasar el pago a la cuenta de la línea: se anula la orden de pago (vuelve lo pendiente de sus facturas y el movimiento de la otra
// cuenta) y se registra otra igual, con ese valor desde esta cuenta, conciliada con la línea. Todo en una transacción.
r.post('/fin/conciliacion/mover-pago', h(async (req, res) => {
  const linea = numero(req.body.linea_id, { campo: 'la línea', requerido: true });
  const out = await enTransaccion(async c => {
    const { rows: [l] } = await c.query('SELECT id, cuenta_id FROM fin.extracto_linea WHERE id = $1 FOR UPDATE', [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea.', 404);
    const [p] = await pagosEnOtraCuenta(c, l.cuenta_id, linea);
    if (!p || p.orden_pago_id !== texto(req.body.orden_pago_id, { campo: 'la orden de pago', requerido: true }))
      throw new ErrorUsuario('La línea ya no corresponde a ese pago: volvé a cargar la pantalla.');
    const { rows: [{ nombre: aca }] } = await c.query('SELECT nombre FROM fin.cuenta WHERE id = $1', [l.cuenta_id]);
    await c.query('SELECT fin.anular_orden_pago($1::uuid, $2)', [p.orden_pago_id, p.con_impuesto
      ? `Incluía ${p.impuesto} de impuesto que el banco debita aparte: se vuelve a registrar por ${p.importe_linea} desde la conciliación`
      : `Se pagó desde ${aca}, no desde ${p.cuenta}: se vuelve a registrar desde la conciliación`]);
    const { rows: [n] } = await c.query(
      `INSERT INTO fin.orden_pago (proveedor_id, fecha, notas, sociedad_id)
       SELECT proveedor_id, fecha, concat_ws(' · ', notas, 'Reemplaza a ' || $2::text || ' (estaba desde ' || $3::text || ')'), sociedad_id
         FROM fin.orden_pago WHERE id = $1::uuid RETURNING id, 'OP-' || lpad(numero::text, 6, '0') AS nro`, [p.orden_pago_id, p.orden, p.cuenta]);
    for (const t of ['orden_pago_aplicacion', 'orden_pago_retencion']) {
      const cols = t === 'orden_pago_aplicacion' ? 'comprobante_id, importe' : 'impuesto, jurisdiccion, regimen, certificado, importe';
      await c.query(`INSERT INTO fin.${t} (orden_pago_id, ${cols}) SELECT $1, ${cols} FROM fin.${t} WHERE orden_pago_id = $2`, [n.id, p.orden_pago_id]);
    }
    // Con el impuesto adentro (Fer, 07/12/2026: el pago a Metrogas se cargó por los $557.475,84 que muestra Mercado Pago, y la línea es
    // $554.150,93 más $3.324,91 de impuesto, que ya se asienta aparte): el valor pasa a ser lo de la línea y lo aplicado baja lo mismo,
    // desde la última factura. Lo que la factura quede debiendo se avisa.
    if (p.con_impuesto) {
      let sobra = centavos(p.impuesto);
      const { rows: aps } = await c.query(
        `SELECT a.comprobante_id AS id, a.importe::text FROM fin.orden_pago_aplicacion a JOIN fin.comprobante cp ON cp.id = a.comprobante_id
          WHERE a.orden_pago_id = $1 ORDER BY cp.fecha DESC, cp.numero DESC`, [n.id]);
      for (const a of aps) {
        if (sobra <= 0n) break;
        const imp = centavos(a.importe), baja = sobra < imp ? sobra : imp;
        if (baja === imp) await c.query('DELETE FROM fin.orden_pago_aplicacion WHERE orden_pago_id = $1 AND comprobante_id = $2', [n.id, a.id]);
        else await c.query('UPDATE fin.orden_pago_aplicacion SET importe = $3 WHERE orden_pago_id = $1 AND comprobante_id = $2', [n.id, a.id, deCentavos(imp - baja)]);
        sobra -= baja;
      }
    }
    await c.query(
      `INSERT INTO fin.orden_pago_valor (orden_pago_id, medio, cuenta_id, importe, referencia)
       SELECT $1, CASE WHEN id = $3 THEN 'transferencia' ELSE medio END, CASE WHEN id = $3 THEN $4::uuid ELSE cuenta_id END,
              CASE WHEN id = $3 AND $5::numeric IS NOT NULL THEN $5::numeric ELSE importe END, referencia
         FROM fin.orden_pago_valor WHERE orden_pago_id = $2`, [n.id, p.orden_pago_id, p.valor_id, l.cuenta_id, p.con_impuesto ? p.importe_linea : null]);
    await c.query('SELECT fin.registrar_orden_pago($1::uuid)', [n.id]);
    const { rows: [m] } = await c.query(
      `SELECT id FROM fin.movimiento_tes WHERE orden_pago_id = $1 AND cuenta_id = $2 AND tipo = 'pago' AND salida = (SELECT -importe FROM fin.extracto_linea WHERE id = $3)
        ORDER BY id LIMIT 1`, [n.id, l.cuenta_id, linea]);
    if (!m) throw new ErrorUsuario('No se encontró el movimiento del pago nuevo.');
    await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, m.id]);
    return { anulada: p.orden, nueva: n.nro, nueva_id: n.id, desde: p.cuenta, impuesto: p.con_impuesto ? p.impuesto : null };
  });
  res.json({ ok: true, ...out });
}));

// Facturas por pagar que puede estar pagando una línea de egreso (pedido de Fer, 07/12/2026: "si hay una transferencia que coincide o
// es parecida a una cuenta por pagar, que sugiera la conciliación"). Nunca automático: la grilla de egresos lo propone y se confirma.
// El proveedor se reconoce por el CBU de destino (`fin.proveedor_cbu`), su nombre o razón social en la línea (todas sus palabras
// significativas), o su CUIT. Con el proveedor reconocido: una factura o una combinación de hasta 4 de la misma sociedad que dé el
// importe (hasta $1, o el importe más el cargo de la cuenta, PAGO 24 BLUE 1%), o una sola por un importe parecido (hasta 3% o $1.000:
// se paga lo que salió; lo que falta queda pendiente y lo que sobra, a cuenta). Sin reconocerlo, sólo una factura del mismo importe,
// única de los dos lados. La factura no puede ser de más de 10 días después de la línea.
const PALABRAS_VACIAS = new Set(['s', 'a', 'sa', 'srl', 'sas', 'sh', 'sociedad', 'anonima', 'responsabilidad', 'limitada', 'de', 'del', 'la',
  'el', 'los', 'las', 'y', 'e', 'cia', 'hnos', 'transferencia', 'enviada', 'pago']);
const palabras = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
function nombreEnTexto(nombre, enTexto) {
  const ps = palabras(nombre).filter(p => p.length >= 3 && !PALABRAS_VACIAS.has(p));
  return ps.length > 0 && ps.some(p => p.length >= 4) && ps.every(p => enTexto.has(p));
}
async function facturasParaLineas(c, cuenta, lineaId = null) {
  const { rows: lineas } = await c.query(
    `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, (-l.importe)::text AS importe, l.cuenta_destino,
            concat_ws(' ', l.concepto, l.referencia, l.destinatario, l.operacion) AS texto
       FROM fin.extracto_linea l
      WHERE l.cuenta_id = $1::uuid AND l.importe < 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND ($2::bigint IS NULL OR l.id = $2::bigint)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`, [cuenta, lineaId]);
  if (!lineas.length) return [];
  const { rows: pend } = await c.query(
    `SELECT cp.comprobante_id AS id, cp.proveedor_id, pv.nombre AS proveedor, pv.razon_social, pv.cuit, cp.sociedad_id, s.nombre AS sociedad,
            to_char(cp.fecha, 'YYYY-MM-DD') AS fecha, cp.pendiente::text AS pendiente,
            CASE cp.tipo WHEN 'nota_debito' THEN 'ND' ELSE 'FC' END || ' ' || cp.letra || ' '
              || coalesce(lpad(cp.punto_venta::text, 5, '0') || '-', '') || lpad(cp.numero::text, 8, '0') AS comprobante,
            (SELECT array_agg(pc.cbu) FROM fin.proveedor_cbu pc WHERE pc.proveedor_id = cp.proveedor_id) AS cbus
       FROM fin.comprobante_pendiente cp JOIN logic.proveedor pv ON pv.id = cp.proveedor_id
       LEFT JOIN org.sociedad s ON s.id = cp.sociedad_id
      WHERE cp.pendiente > 0
      ORDER BY cp.fecha, cp.numero`);
  if (!pend.length) return [];
  const { rows: [pc] } = await c.query(
    `SELECT p.nombre, p.cargo_pagos::text AS pct FROM fin.procesador p WHERE p.cuenta_acredita_id = $1::uuid AND p.activo AND p.cargo_pagos IS NOT NULL
      ORDER BY p.nombre LIMIT 1`, [cuenta]);
  const pct = pc ? centavos(pc.pct) : null;   // 1.00 → 100n
  const conCargo = v => pct === null ? null : (v * (10000n + pct) + 5000n) / 10000n;
  const cerca = (a, b) => (a - b <= 100n && b - a <= 100n);
  // Cuánto paga la combinación y cuánto es cargo o redondeo; null si no cierra.
  const cierra = (a, suma) => cerca(a, suma) ? { pago: suma, cargo: a - suma, como: a === suma ? 'exacto' : 'redondeo' }
    : (pct !== null && cerca(a, conCargo(suma)) ? { pago: suma, cargo: a - suma, como: 'cargo' } : null);
  const porProv = new Map();
  for (const p of pend) { p.c = centavos(p.pendiente); const k = p.proveedor_id + '|' + p.sociedad_id; if (!porProv.has(k)) porProv.set(k, []); porProv.get(k).push(p); }
  const sug = [], sueltas = [];
  for (const l of lineas) {
    const a = centavos(l.importe), enTexto = new Set(palabras(l.texto)), digitos = String(l.texto).replace(/\D/g, '');
    const ok = p => p.fecha <= sumarDias(l.fecha, 10);
    const conocidos = [];
    for (const [, ps] of porProv) {
      const p0 = ps[0];
      const por = l.cuenta_destino && (p0.cbus || []).includes(l.cuenta_destino) ? 'cbu'
        : (p0.cuit && digitos.includes(p0.cuit)) ? 'cuit'
        : (nombreEnTexto(p0.proveedor, enTexto) || (p0.razon_social && nombreEnTexto(p0.razon_social, enTexto))) ? 'nombre' : null;
      if (por) conocidos.push({ por, ps: ps.filter(ok) });
    }
    let mejor = null;
    for (const { por, ps } of conocidos) {
      // Una sola factura primero; después combinaciones de 2 a 4 (de las 12 más viejas).
      for (const p of ps) { const x = cierra(a, p.c); if (x && !mejor) mejor = { por, fs: [p], ...x }; }
      if (!mejor) {
        const base = ps.slice(0, 12);
        const rec = (i, sel, suma) => {
          if (mejor || sel.length > 4) return;
          if (sel.length >= 2) { const x = cierra(a, suma); if (x) { mejor = { por, fs: [...sel], ...x }; return; } }
          for (let j = i; j < base.length; j++) { sel.push(base[j]); rec(j + 1, sel, suma + base[j].c); sel.pop(); }
        };
        rec(0, [], 0n);
      }
      if (!mejor) {
        // Parecido: la factura de importe más cercano, hasta 3% o $1.000.
        let pp = null;
        for (const p of ps) { const d = a > p.c ? a - p.c : p.c - a; if ((d * 100n <= p.c * 3n || d <= 100000n) && (!pp || d < pp.d)) pp = { p, d }; }
        if (pp) mejor = { por, fs: [pp.p], pago: a, cargo: 0n, como: 'parecido' };
      }
      if (mejor) break;
    }
    if (mejor) { sug.push({ l, ...mejor }); continue; }
    if (!conocidos.length) for (const p of pend) if (ok(p)) { const x = cierra(a, p.c); if (x && x.como !== 'cargo') sueltas.push({ l, por: 'importe', fs: [p], ...x }); }
  }
  // Sólo por importe: única de los dos lados (y la factura no la toma ya una línea con el proveedor reconocido).
  const tomadas = new Set(sug.flatMap(s => s.fs.map(p => p.id)));
  const nL = new Map(), nF = new Map();
  for (const s of sueltas) { nL.set(s.l.id, (nL.get(s.l.id) || 0) + 1); nF.set(s.fs[0].id, (nF.get(s.fs[0].id) || 0) + 1); }
  if (!lineaId) for (const s of sueltas) if (nL.get(s.l.id) === 1 && nF.get(s.fs[0].id) === 1 && !tomadas.has(s.fs[0].id)) sug.push(s);
  if (lineaId) for (const s of sueltas) if (nL.get(s.l.id) === 1) sug.push(s);
  return sug.map(s => {
    const total = s.fs.reduce((t, p) => t + p.c, 0n);
    return { linea_id: s.l.id, por: s.por, como: s.como, proveedor_id: s.fs[0].proveedor_id, proveedor: s.fs[0].proveedor,
      sociedad_id: s.fs[0].sociedad_id, sociedad: s.fs[0].sociedad,
      comprobantes: s.fs.map(p => ({ id: p.id, comprobante: p.comprobante, fecha: p.fecha, pendiente: p.pendiente })),
      pendiente: deCentavos(total), pago: deCentavos(s.pago), cargo: deCentavos(s.cargo),
      // En un pago parecido: lo que queda pendiente (positivo) o a cuenta (negativo).
      diferencia: deCentavos(total - s.pago), procesador: s.como === 'cargo' ? pc.nombre : null, pct: s.como === 'cargo' ? pc.pct : null };
  });
}

// Pagar las facturas sugeridas con la línea: una orden de pago de la sociedad de las facturas, fechada el día de la línea, con una
// transferencia desde la cuenta de la línea por lo que se paga, aplicada de la más vieja a la más nueva (lo que sobra queda a cuenta),
// conciliada con la línea; el cargo o el redondeo, un egreso (o ingreso) a Gastos bancarios conciliado con la misma línea.
r.post('/fin/conciliacion/pagar-facturas', h(async (req, res) => {
  const linea = numero(req.body.linea_id, { campo: 'la línea', requerido: true });
  const pedidas = (Array.isArray(req.body.comprobantes) ? req.body.comprobantes : []).map(String).sort().join(',');
  const out = await enTransaccion(async c => {
    const { rows: [l] } = await c.query('SELECT id, cuenta_id, fecha, operacion, concepto FROM fin.extracto_linea WHERE id = $1 FOR UPDATE', [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea.', 404);
    const [s] = await facturasParaLineas(c, l.cuenta_id, linea);
    if (!s || s.comprobantes.map(x => x.id).sort().join(',') !== pedidas)
      throw new ErrorUsuario('La línea ya no corresponde a esas facturas: volvé a cargar la pantalla.');
    const ref = (l.operacion || (String(l.concepto).match(/(\d{6,})/) || [])[1] || '').slice(0, 60) || null;
    const { rows: [o] } = await c.query(
      `INSERT INTO fin.orden_pago (proveedor_id, fecha, notas, sociedad_id) VALUES ($1, $2, $3, $4)
       RETURNING id, 'OP-' || lpad(numero::text, 6, '0') AS nro`,
      [s.proveedor_id, l.fecha, 'Desde la conciliación de egresos', s.sociedad_id]);
    let resto = centavos(s.pago);
    for (const p of s.comprobantes) {
      const imp = resto < centavos(p.pendiente) ? resto : centavos(p.pendiente);
      if (imp <= 0n) break;
      await c.query('INSERT INTO fin.orden_pago_aplicacion (orden_pago_id, comprobante_id, importe) VALUES ($1,$2,$3)', [o.id, p.id, deCentavos(imp)]);
      resto -= imp;
    }
    await c.query(`INSERT INTO fin.orden_pago_valor (orden_pago_id, medio, cuenta_id, importe, referencia) VALUES ($1, 'transferencia', $2, $3, $4)`,
      [o.id, l.cuenta_id, s.pago, ref]);
    await c.query('SELECT fin.registrar_orden_pago($1::uuid)', [o.id]);
    const { rows: [m] } = await c.query(`SELECT id FROM fin.movimiento_tes WHERE orden_pago_id = $1 AND cuenta_id = $2 AND tipo = 'pago' ORDER BY id LIMIT 1`,
      [o.id, l.cuenta_id]);
    if (!m) throw new ErrorUsuario('No se encontró el movimiento del pago.');
    await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, m.id]);
    const dif = centavos(s.cargo);
    if (dif !== 0n) {
      const abs = deCentavos(dif < 0n ? -dif : dif);
      const { rows: [g] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [l.fecha, l.cuenta_id, dif > 0n ? 'egreso' : 'ingreso', dif > 0n ? 0 : abs, dif > 0n ? abs : 0,
         (s.como === 'cargo' ? `Cargo de ${s.procesador} (${Number(s.pct).toLocaleString('es-AR')}%) · ${o.nro} ${s.proveedor}` : `Redondeo del débito · ${o.nro} ${s.proveedor}`).slice(0, 300)]);
      const { rows: [rb] } = await c.query(`SELECT id FROM fin.rubro WHERE clave = 'bancario'`);
      if (rb) await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id) VALUES ($1,$2)', [g.id, rb.id]);
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, g.id]);
    }
    return { orden: o.nro, orden_pago_id: o.id, proveedor: s.proveedor };
  });
  res.json({ ok: true, ...out });
}));

// Transferencias entre cuentas propias (pedido de Fer, 10/11/2026: "De una cuenta tuya - MercadoPago" en BRUBANK y "Transferencia
// a banco" en MERCADO PAGO CF eran la misma plata, resuelta a mano de los dos lados). Una línea sin conciliar de esta cuenta se
// propone como transferencia con:
//   * una línea sin conciliar de otra cuenta propia por el importe opuesto, hasta 2 días de distancia (la más cercana); o
//   * si es una reserva o un retiro del apartado de Mercado Pago, la cuenta del apartado de la misma sociedad (no tiene extracto).
// Nunca automático: se confirman juntas desde la conciliación.
async function transferenciasPropias(cuenta) {
  const { rows: lineas } = await pool.query(
    `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.concepto, l.referencia, cp.id AS cbu_cuenta_id, cp.nombre AS cbu_cuenta
       FROM fin.extracto_linea l
       LEFT JOIN LATERAL (SELECT id, nombre FROM fin.cuenta WHERE cbu = l.cuenta_destino AND id <> l.cuenta_id ORDER BY activa DESC LIMIT 1) cp ON true
      WHERE l.cuenta_id = $1::uuid AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) ORDER BY l.fecha, l.id`, [cuenta]);
  if (!lineas.length) return [];
  // La cuenta de destino es una cuenta nuestra (15/11/2026: SORELLE transfirió $2.500.000 de Mercado Pago a BRUBANK de CORTAFUEGO):
  // es una transferencia aunque sea entre sociedades, porque el CBU lo confirma. Se busca la entrada en esa cuenta.
  const porCbu = lineas.filter(l => l.cbu_cuenta_id);
  const { rows: delCbu } = porCbu.length ? await pool.query(
    `SELECT l.id, l.cuenta_id, cu.nombre AS cuenta, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.concepto FROM fin.extracto_linea l
       JOIN fin.cuenta cu ON cu.id = l.cuenta_id
      WHERE l.cuenta_id = ANY($1::uuid[]) AND l.compensa_a IS NULL AND l.descartada IS NULL AND l.importe = ANY($2::numeric[])
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`,
    [[...new Set(porCbu.map(l => l.cbu_cuenta_id))], porCbu.map(l => opuesto(l.importe))]) : { rows: [] };
  const { rows: otras } = await pool.query(
    // Sólo entre cuentas de la misma sociedad (o del grupo): una transferencia entre sociedades no es "entre cuentas propias", y
    // un importe redondo coincide seguido (un retiro del apartado de SORELLE con un pago de CORTAFUEGO por el mismo importe).
    `SELECT l.id, l.cuenta_id, cu.nombre AS cuenta, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.concepto FROM fin.extracto_linea l
       JOIN fin.cuenta cu ON cu.id = l.cuenta_id JOIN fin.cuenta yo ON yo.id = $1::uuid
      WHERE l.cuenta_id <> $1::uuid AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND (cu.sociedad_id IS NULL OR yo.sociedad_id IS NULL OR cu.sociedad_id = yo.sociedad_id
             -- Entre sociedades, si la salida trae como destino el CBU de esta cuenta (12/12/2026: SORELLE pasó $1.000.000 de Mercado
             -- Pago a BRUBANK y en BRUBANK quedaba como ingreso sin identificar: la entrada no trae CBU de origen).
             OR (yo.cbu IS NOT NULL AND l.cuenta_destino = yo.cbu))
        AND l.importe = ANY($2::numeric[]) AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`,
    [cuenta, lineas.map(l => opuesto(l.importe))]);
  const { rows: [apartado] } = await pool.query(
    `SELECT a.id, a.nombre FROM fin.cuenta a JOIN fin.cuenta c ON c.id = $1::uuid
      WHERE a.id <> c.id AND a.activa AND a.nombre ILIKE '%apartado%' AND a.sociedad_id IS NOT DISTINCT FROM c.sociedad_id
      ORDER BY a.nombre LIMIT 1`, [cuenta]);
  const dias = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
  const usadas = new Set(), out = [];
  for (const l of lineas) {
    if (apartado && /apartado/i.test(l.concepto || '')) { out.push({ linea_id: l.id, linea: l, cuenta_id: apartado.id, cuenta: apartado.nombre, otra_linea: null }); continue; }
    if (l.cbu_cuenta_id) {
      const o = delCbu.filter(x => !usadas.has(x.id) && x.cuenta_id === l.cbu_cuenta_id && centavos(x.importe) === -centavos(l.importe) && dias(x.fecha, l.fecha) <= 3)
        .sort((a, b) => dias(a.fecha, l.fecha) - dias(b.fecha, l.fecha))[0];
      if (o) usadas.add(o.id);
      out.push({ linea_id: l.id, linea: l, cuenta_id: l.cbu_cuenta_id, cuenta: l.cbu_cuenta, otra_linea: o || null, por_cbu: true });
      continue;
    }
    const o = otras.filter(x => !usadas.has(x.id) && !/apartado/i.test(x.concepto || '') && centavos(x.importe) === -centavos(l.importe) && dias(x.fecha, l.fecha) <= 2)
      .sort((a, b) => dias(a.fecha, l.fecha) - dias(b.fecha, l.fecha))[0];
    if (o) { usadas.add(o.id); out.push({ linea_id: l.id, linea: l, cuenta_id: o.cuenta_id, cuenta: o.cuenta, otra_linea: o }); }
  }
  return out;
}
r.post('/fin/conciliacion/transferencias', h(async (req, res) => {
  const pares = Array.isArray(req.body.pares) ? req.body.pares : [];
  if (!pares.length || pares.length > 200) throw new ErrorUsuario('Elegí entre una y 200 transferencias.');
  let hechas = 0; const errores = [];
  for (const x of pares) try {
    const linea = numero(x.linea_id, { campo: 'la línea', requerido: true }), otraId = x.otra_linea_id == null ? null : numero(x.otra_linea_id, { campo: 'la otra línea' });
    const otraCuenta = texto(x.cuenta_id, { campo: 'la otra cuenta', requerido: true });
    await enTransaccion(async c => {
      const { rows: ls } = await c.query(
        `SELECT l.*, to_char(l.fecha, 'YYYY-MM-DD') AS dia, l.importe::text AS imp, EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada
           FROM fin.extracto_linea l WHERE l.id = ANY($1::bigint[]) ORDER BY l.id FOR UPDATE`, [[linea, otraId].filter(v => v != null)]);
      const l = ls.find(v => String(v.id) === String(linea)), o = otraId != null ? ls.find(v => String(v.id) === String(otraId)) : null;
      if (!l || (otraId != null && !o)) throw new ErrorUsuario('Alguna de las líneas no existe.');
      for (const v of [l, o].filter(Boolean)) if (v.conciliada || v.compensa_a || v.descartada) throw new ErrorUsuario(`La línea del ${v.dia} ya está resuelta.`);
      if (o && (o.cuenta_id !== otraCuenta || centavos(o.imp) !== -centavos(l.imp))) throw new ErrorUsuario('Las dos líneas no son la misma transferencia.');
      if (otraCuenta === l.cuenta_id) throw new ErrorUsuario('Elegí otra cuenta.');
      const sale = l.imp.startsWith('-'), imp = sale ? l.imp.slice(1) : l.imp;
      // La fecha de la salida (la plata sale de una y entra en la otra; si el banco la registra al día siguiente, se ve en la línea).
      const fechaT = o ? (sale ? l.dia : o.dia) : l.dia;
      const concepto = `Transferencia entre cuentas propias · ${(sale ? l.concepto : (o && o.concepto) || l.concepto) || ''}`.slice(0, 300);
      const { rows: [{ tr }] } = await c.query('SELECT fin.transferir($1::uuid, $2::uuid, $3::numeric, $4::date, $5) AS tr',
        sale ? [l.cuenta_id, otraCuenta, imp, fechaT, concepto] : [otraCuenta, l.cuenta_id, imp, fechaT, concepto]);
      const { rows: patas } = await c.query('SELECT id, cuenta_id FROM fin.movimiento_tes WHERE transferencia_id = $1', [tr]);
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [l.id, patas.find(p => p.cuenta_id === l.cuenta_id).id]);
      if (o) await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [o.id, patas.find(p => p.cuenta_id === o.cuenta_id).id]);
    });
    hechas++;
  } catch (e) { if (!(e instanceof ErrorUsuario) && !e.code) throw e; errores.push(e.message); }
  if (!hechas && errores.length) throw new ErrorUsuario(errores[0]);
  res.json({ ok: true, hechas, errores });
}));

// Descartar un extracto importado por error (un archivo equivocado, o el resumen de Mercado Pago sin las
// liquidaciones): se borran sus líneas, que son datos de recepción, no del libro mayor. Sólo si ninguna está
// conciliada ni compensada: si no, primero se deshace eso. La apertura que haya creado queda (es un movimiento).
r.post('/fin/extractos/:id/descartar', h(async (req, res) => {
  await enTransaccion(async c => {
    const { rows: [e] } = await c.query('SELECT id FROM fin.extracto WHERE id = $1::uuid FOR UPDATE', [req.params.id]);
    if (!e) throw new ErrorUsuario('No existe ese extracto.', 404);
    const { rows: [{ n }] } = await c.query(
      `SELECT COUNT(*)::int AS n FROM fin.extracto_linea l WHERE l.extracto_id = $1
          AND (l.compensa_a IS NOT NULL OR EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
               OR EXISTS (SELECT 1 FROM pos.ticket_pago p WHERE p.acreditado_linea_id = l.id))`, [e.id]);
    if (n) throw new ErrorUsuario(`El extracto tiene ${n} línea(s) conciliadas: deshacelas primero (en "Lo conciliado").`);
    await c.query('DELETE FROM fin.extracto_linea WHERE extracto_id = $1', [e.id]);
    await c.query('DELETE FROM fin.extracto WHERE id = $1', [e.id]);
  });
  res.json({ ok: true });
}));

// Lo ya conciliado, para consultar: de a 100, lo último primero, con búsqueda por concepto o importe.
r.get('/fin/conciliacion/hechas', h(async (req, res) => {
  const cuenta = texto(req.query.cuenta, { campo: 'la cuenta', requerido: true });
  const q = texto(req.query.q), desde = Math.max(0, Number(req.query.desde) || 0);
  const { rows } = await pool.query(
    `SELECT l.id AS linea_id, l.fecha, l.concepto, l.referencia, l.importe::text, string_agg(m.concepto, ' + ' ORDER BY m.id) AS movimiento,
            max(k.conciliado_por) AS conciliado_por, max(k.conciliado_en) AS conciliado_en
       FROM fin.conciliacion k JOIN fin.extracto_linea l ON l.id = k.linea_id JOIN fin.movimiento_tes m ON m.id = k.movimiento_id
      WHERE l.cuenta_id = $1::uuid
      GROUP BY l.id
     HAVING $2::text IS NULL OR l.concepto ILIKE '%' || $2 || '%' OR string_agg(m.concepto, ' ') ILIKE '%' || $2 || '%' OR l.importe::text LIKE '%' || replace($2, '.', '') || '%'
      ORDER BY l.fecha DESC, l.id DESC LIMIT 101 OFFSET $3`, [cuenta, q, desde]);
  res.json({ ok: true, conciliadas: rows.slice(0, 100), hay_mas: rows.length > 100 });
}));

r.post('/fin/conciliacion', h(async (req, res) => {
  const b = req.body;
  const linea = numero(b.linea_id, { campo: 'la línea', requerido: true });
  const out = await enTransaccion(async c => {
    const { rows: [l] } = await c.query('SELECT * FROM fin.extracto_linea WHERE id = $1 FOR UPDATE', [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea del extracto.');
    if (l.descartada) throw new ErrorUsuario('La línea está descartada: volvela a pendiente primero.');
    let mov = texto(b.movimiento_id);
    if (b.cheque_id) {
      // El débito del cheque aparece en el extracto: recién ahí sale del banco.
      ({ rows: [{ id: mov }] } = await c.query('SELECT fin.debitar_cheque($1::uuid, $2::date) AS id', [b.cheque_id, l.fecha]));
    } else if (b.crear) {
      // Línea sin movimiento: comisión, impuesto, interés, acreditación. Se registra desde acá con su rubro (estado de
      // resultados) y, si se pide, una regla para que las próximas iguales se clasifiquen y concilien solas.
      const concepto = texto(b.crear.concepto, { campo: 'el concepto', requerido: true });
      const rubro = await rubroValido(c, b.crear.rubro_id);
      const sale = String(l.importe).startsWith('-');
      ({ rows: [{ id: mov }] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [l.fecha, l.cuenta_id, sale ? 'egreso' : 'ingreso', sale ? 0 : l.importe, sale ? String(l.importe).slice(1) : 0, concepto]));
      await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id) VALUES ($1,$2,$3)', [mov, rubro, texto(b.crear.sede_id)]);
    } else if (b.transferir) {
      // Línea que es una transferencia con otra cuenta propia (el apartado de Mercado Pago, otro banco): se asientan las dos
      // patas con la fecha de la línea y se concilia la de esta cuenta. La otra queda para conciliarse con su extracto.
      const otra = texto(b.transferir.cuenta_id, { campo: 'la otra cuenta', requerido: true });
      if (otra === l.cuenta_id) throw new ErrorUsuario('Elegí otra cuenta.');
      const sale = String(l.importe).startsWith('-'), imp = sale ? String(l.importe).slice(1) : String(l.importe);
      const concepto = texto(b.transferir.concepto) || l.concepto || 'Transferencia entre cuentas';
      const { rows: [{ tr }] } = await c.query('SELECT fin.transferir($1::uuid, $2::uuid, $3::numeric, $4::date, $5) AS tr',
        sale ? [l.cuenta_id, otra, imp, l.fecha, concepto] : [otra, l.cuenta_id, imp, l.fecha, concepto]);
      ({ rows: [{ id: mov }] } = await c.query('SELECT id FROM fin.movimiento_tes WHERE transferencia_id = $1 AND cuenta_id = $2', [tr, l.cuenta_id]));
    }
    if (!mov) throw new ErrorUsuario('Falta el movimiento a conciliar.');
    await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, mov]);
    const regla = b.crear && b.crear.regla
      ? await crearRegla(c, { cuenta_id: l.cuenta_id, sentido: String(l.importe).startsWith('-') ? 'egreso' : 'ingreso', patron: b.crear.regla,
                              rubro_id: b.crear.rubro_id, sede_id: b.crear.sede_id }) : null;
    return { regla, mov };
  });
  res.status(201).json({ ok: true, regla: out.regla || null, movimiento_id: out.mov });
}));

// Una línea que junta varios gastos (pedido de Fer, 18/11/2026: una "Recaudacion" de Pago24 de $4.816.700 pagó varias cosas): se
// registra en partes, cada una su egreso con su rubro y local, todas conciliadas con la línea (la suma la controla la base al final,
// `fin.conciliacion_suma`). Los importes van en pesos enteros; si la línea tiene centavos, la última parte se los lleva.
r.post('/fin/conciliacion/partes', h(async (req, res) => {
  const b = req.body, linea = numero(b.linea_id, { campo: 'la línea', requerido: true });
  const partes = Array.isArray(b.partes) ? b.partes : [];
  if (partes.length < 1 || partes.length > 30) throw new ErrorUsuario('Dividí la línea en hasta 30 partes.');
  const movs = await enTransaccion(async c => {
    const { rows: [l] } = await c.query(
      `SELECT l.*, EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada FROM fin.extracto_linea l WHERE l.id = $1 FOR UPDATE`, [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea del extracto.');
    if (l.descartada) throw new ErrorUsuario('La línea está descartada: volvela a pendiente primero.');
    if (l.conciliada || l.compensa_a) throw new ErrorUsuario('La línea ya está conciliada.');
    const sale = String(l.importe).startsWith('-'), total = centavos(sale ? String(l.importe).slice(1) : String(l.importe));
    const ps = [];
    for (const [i, x] of partes.entries()) {
      const n = `la parte ${i + 1}`;
      // Una parte puede ser una transferencia a otra cuenta propia (pedido de Fer, 18/11/2026) en lugar de un gasto.
      const otra = texto(x.cuenta_id);
      if (otra === l.cuenta_id) throw new ErrorUsuario(`La transferencia de ${n} tiene que ser a otra cuenta.`);
      ps.push({ imp: centavos(monto(x.importe, { campo: `el importe de ${n}`, requerido: true, positivo: true })), concepto: texto(x.concepto, { campo: `el concepto de ${n}`, requerido: true }),
        otra, rubro: otra ? null : await rubroValido(c, x.rubro_id), sede: otra ? null : texto(x.sede_id) });
    }
    const resto = total - ps.reduce((t, x) => t + x.imp, 0n);
    if (resto <= -100n || resto >= 100n) throw new ErrorUsuario(`Las partes suman ${deCentavos(total - resto)} y la línea es de ${deCentavos(total)}.`);
    ps[ps.length - 1].imp += resto;
    if (ps.at(-1).imp <= 0n) throw new ErrorUsuario('La última parte quedó en cero.');
    const ids = [];
    for (const x of ps) {
      let id;
      if (x.otra) {
        // Las dos patas con la fecha de la línea; la de la otra cuenta queda para conciliarse con su extracto.
        const { rows: [{ tr }] } = await c.query('SELECT fin.transferir($1::uuid, $2::uuid, $3::numeric, $4::date, $5) AS tr',
          sale ? [l.cuenta_id, x.otra, deCentavos(x.imp), l.fecha, x.concepto] : [x.otra, l.cuenta_id, deCentavos(x.imp), l.fecha, x.concepto]);
        ({ rows: [{ id }] } = await c.query('SELECT id FROM fin.movimiento_tes WHERE transferencia_id = $1 AND cuenta_id = $2', [tr, l.cuenta_id]));
        ids.push(id);
        await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, id]);
        continue;
      }
      ({ rows: [{ id }] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [l.fecha, l.cuenta_id, sale ? 'egreso' : 'ingreso', sale ? 0 : deCentavos(x.imp), sale ? deCentavos(x.imp) : 0, x.concepto]));
      await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id) VALUES ($1,$2,$3)', [id, x.rubro, x.sede]);
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, id]);
      ids.push(id);
    }
    return ids;
  });
  res.status(201).json({ ok: true, movimiento_ids: movs });
}));

// Deshacer un pareo. Si el movimiento lo creó la conciliación de un procesador (una acreditación o un cargo), no
// alcanza con separarlo de la línea: se anula (las dos patas de la acreditación, con su misma fecha) y el pago de la
// venta vuelve a quedar sin acreditar, para que la línea se pueda volver a conciliar.
r.delete('/fin/conciliacion/:linea', h(async (req, res) => {
  await deshacerConciliacion(numero(req.params.linea, { campo: 'la línea', requerido: true }));
  res.json({ ok: true });
}));

// ── Deshacer lo registrado en el proceso de egresos (pedido de Fer, 25/11/2026) ──────────────────────────────────────────────
// "Registrar" en la grilla crea el egreso (o la transferencia), lo concilia con la línea y, con proveedor, arma su comprobante X
// pagado con ese egreso. Desvincular el pago y anular la factura a mano dejaba el egreso vigente y conciliado: la línea no volvía
// a la grilla. Deshacer hace todo en una transacción: desvincula los pagos, anula los comprobantes X que quedan sin pagos (uno
// fiscal sólo se desvincula), anula el egreso (o las dos patas de la transferencia) y la línea vuelve a estar pendiente.
// Sólo lo que se registra desde una línea: egresos e ingresos manuales y transferencias, sin cobros de ventas ni órdenes de pago.
const REGISTRADO_SQL = `
  SELECT k.linea_id, m.*,
         EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id) AS anulado
    FROM fin.conciliacion k JOIN fin.movimiento_tes m ON m.id = k.movimiento_id`;
const deshacible = m => !m.anulado && !m.ticket_pago_id && !m.gasto && !m.orden_pago_id && !m.cheque_id && !m.pos_cobro_id
  && ['egreso', 'ingreso', 'transferencia'].includes(m.tipo);

r.get('/fin/egresos/registrados', h(async (req, res) => {
  const dias = Math.min(90, Math.max(1, Number(req.query.dias) || 30));
  const { rows } = await pool.query(
    `WITH ls AS (
       SELECT l.id, l.fecha, l.importe::text, l.concepto, l.destinatario, l.operacion, l.cuenta_id, cu.nombre AS cuenta,
              max(k.conciliado_en) AS conciliado_en, max(k.conciliado_por) AS conciliado_por
         FROM fin.conciliacion k JOIN fin.extracto_linea l ON l.id = k.linea_id JOIN fin.cuenta cu ON cu.id = l.cuenta_id
        WHERE l.importe < 0 AND k.conciliado_en >= now() - make_interval(days => $1)
        GROUP BY l.id, cu.nombre)
     SELECT ls.*, json_agg(json_build_object(
              'id', m.id, 'tipo', m.tipo, 'concepto', m.concepto, 'importe', (m.salida - m.entrada)::text,
              'rubro', r.nombre, 'local', s.nombre, 'regla', cl.regla_id IS NOT NULL,
              'otra_cuenta', (SELECT o.nombre FROM fin.movimiento_tes x JOIN fin.cuenta o ON o.id = x.cuenta_id
                               WHERE m.transferencia_id IS NOT NULL AND x.transferencia_id = m.transferencia_id AND x.id <> m.id
                                 AND x.tipo <> 'anulacion' LIMIT 1),
              'comprobantes', (SELECT json_agg(json_build_object('proveedor', pv.nombre, 'letra', co.letra,
                                 'numero', lpad(co.punto_venta::text, 5, '0') || '-' || lpad(co.numero::text, 8, '0')))
                                 FROM fin.pago_previo pp JOIN fin.comprobante co ON co.id = pp.comprobante_id
                                 JOIN logic.proveedor pv ON pv.id = co.proveedor_id WHERE pp.movimiento_id = m.id),
              'deshacible', NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = m.id)
                AND m.ticket_pago_id IS NULL AND m.gasto IS NULL AND m.orden_pago_id IS NULL AND m.cheque_id IS NULL AND m.pos_cobro_id IS NULL
                AND m.tipo IN ('egreso', 'ingreso', 'transferencia')) ORDER BY m.id) AS movimientos
       FROM ls JOIN fin.conciliacion k ON k.linea_id = ls.id JOIN fin.movimiento_tes m ON m.id = k.movimiento_id
       LEFT JOIN fin.clasificacion cl ON cl.movimiento_id = m.id LEFT JOIN fin.rubro r ON r.id = cl.rubro_id
       LEFT JOIN org.sede s ON s.id = cl.sede_id
      GROUP BY ls.id, ls.fecha, ls.importe, ls.concepto, ls.destinatario, ls.operacion, ls.cuenta_id, ls.cuenta, ls.conciliado_en, ls.conciliado_por
      ORDER BY ls.conciliado_en DESC, ls.id DESC LIMIT 300`, [dias]);
  // Sólo las que se pueden deshacer enteras desde acá (las de una orden de pago o un cheque se deshacen en Conciliación).
  res.json({ ok: true, lineas: rows.filter(l => l.movimientos.every(m => m.deshacible)) });
}));

r.post('/fin/egresos/deshacer', h(async (req, res) => {
  const linea = numero(req.body.linea_id, { campo: 'la línea', requerido: true });
  const out = await enTransaccion(async c => {
    await c.query('SELECT org.exigir_finanzas()');
    const { rows: [l] } = await c.query('SELECT * FROM fin.extracto_linea WHERE id = $1 FOR UPDATE', [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea del extracto.', 404);
    const { rows: movs } = await c.query(REGISTRADO_SQL + ' WHERE k.linea_id = $1 FOR UPDATE OF k', [linea]);
    if (!movs.length) throw new ErrorUsuario('La línea ya no está conciliada.');
    const otro = movs.find(m => !deshacible(m));
    if (otro) throw new ErrorUsuario('La línea está conciliada con un movimiento que no se registró desde acá (cobro, cargo de una venta, orden de pago o cheque): deshacela en Conciliación.');
    // La otra pata de una transferencia, si ya está conciliada con el extracto de su cuenta, se deshace allá primero.
    for (const m of movs.filter(x => x.transferencia_id)) {
      const { rows: [o] } = await c.query(
        `SELECT cu.nombre FROM fin.movimiento_tes x JOIN fin.conciliacion k ON k.movimiento_id = x.id JOIN fin.cuenta cu ON cu.id = x.cuenta_id
          WHERE x.transferencia_id = $1 AND x.id <> $2 LIMIT 1`, [m.transferencia_id, m.id]);
      if (o) throw new ErrorUsuario(`La otra pata de la transferencia está conciliada con el extracto de ${o.nombre}: deshacela ahí primero.`);
    }
    const ids = movs.map(m => m.id);
    // Los pagos vinculados a comprobantes: se desvinculan con su anulación en la cuenta corriente.
    const { rows: pps } = await c.query(
      `SELECT pp.*, m.proveedor_id, m.detalle, m.debe FROM fin.pago_previo pp JOIN fin.movimiento_cc m ON m.id = pp.cc_movimiento_id
        WHERE pp.movimiento_id = ANY($1::bigint[]) FOR UPDATE OF pp`, [ids]);
    for (const pp of pps) {
      await c.query(`INSERT INTO fin.movimiento_cc (fecha, proveedor_id, tipo, comprobante_id, debe, haber, detalle, anula_a)
                     VALUES (current_date, $1, 'anulacion', $2, 0, $3, $4, $5)`,
        [pp.proveedor_id, pp.comprobante_id, pp.debe, 'Desvincula: ' + pp.detalle, pp.cc_movimiento_id]);
      await c.query('DELETE FROM fin.pago_previo WHERE comprobante_id = $1 AND movimiento_id = $2', [pp.comprobante_id, pp.movimiento_id]);
    }
    // Un comprobante X que quedó sin pagos se anula (lo armó el registro); uno fiscal queda, sólo desvinculado.
    const anulados = [], desvinculados = [];
    for (const cid of [...new Set(pps.map(p => p.comprobante_id))]) {
      const { rows: [co] } = await c.query(
        `SELECT co.*, pv.nombre AS proveedor, EXISTS (SELECT 1 FROM fin.pago_previo x WHERE x.comprobante_id = co.id) AS con_pagos
           FROM fin.comprobante co JOIN logic.proveedor pv ON pv.id = co.proveedor_id WHERE co.id = $1`, [cid]);
      if (co.letra === 'X' && co.estado === 'registrado' && !co.con_pagos) {
        await c.query('SELECT fin.anular_comprobante($1::uuid, $2)', [cid, 'Se deshizo el registro del egreso en el proceso de egresos']);
        anulados.push(co.proveedor);
      } else desvinculados.push(co.proveedor);
    }
    await c.query('DELETE FROM fin.conciliacion WHERE linea_id = $1', [linea]);
    // El egreso se anula; una transferencia, con sus dos patas.
    for (const m of movs) {
      const { rows: patas } = await c.query(
        `SELECT * FROM fin.movimiento_tes x WHERE ${m.transferencia_id ? 'x.transferencia_id = $1' : 'x.id = $1'}
            AND x.tipo <> 'anulacion' AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)`,
        [m.transferencia_id || m.id]);
      for (const p of patas)
        await c.query(
          `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a)
           VALUES ($1, $2, 'anulacion', $3, $4, $5, $6, $7)`,
          [p.fecha, p.cuenta_id, p.salida, p.entrada, 'Anula (se deshizo el registro): ' + (p.concepto || p.tipo), p.transferencia_id, p.id]);
    }
    return { anulados, desvinculados, movimientos: movs.length };
  });
  res.json({ ok: true, ...out });
}));
// Líneas que no se tienen en cuenta (decisión de Fer, 09/11/2026): cobros de ventas anteriores al inicio de los cobros, lo
// anterior al inicio del control de la cuenta (se resuelve con el saldo inicial). No mueve plata: es una marca con motivo
// sobre la línea, que deja de estar pendiente, y se deshace.
r.post('/fin/conciliacion/descartar', h(async (req, res) => {
  const ids = (Array.isArray(req.body.linea_ids) ? req.body.linea_ids : []).map(x => numero(x, { campo: 'la línea', requerido: true }));
  if (!ids.length || ids.length > 500) throw new ErrorUsuario('Elegí entre una y 500 líneas.');
  const motivo = texto(req.body.motivo, { campo: 'el motivo', requerido: true });
  const n = await enTransaccion(async c => {
    const { rows } = await c.query(
      `SELECT l.id, l.descartada, l.compensa_a, EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada
         FROM fin.extracto_linea l WHERE l.id = ANY($1::bigint[]) FOR UPDATE`, [ids]);
    if (rows.length !== new Set(ids).size) throw new ErrorUsuario('Alguna de las líneas no existe.');
    if (rows.some(l => l.conciliada || l.compensa_a)) throw new ErrorUsuario('Alguna de las líneas ya está conciliada.');
    const { rowCount } = await c.query(
      `UPDATE fin.extracto_linea SET descartada = $2, descartada_por = org.usuario_actual(), descartada_en = now()
        WHERE id = ANY($1::bigint[]) AND descartada IS NULL`, [ids, motivo]);
    return rowCount;
  });
  res.json({ ok: true, descartadas: n });
}));
r.delete('/fin/conciliacion/descartada/:linea', h(async (req, res) => {
  const { rowCount } = await pool.query(
    'UPDATE fin.extracto_linea SET descartada = NULL, descartada_por = NULL, descartada_en = NULL WHERE id = $1 AND descartada IS NOT NULL',
    [numero(req.params.linea, { campo: 'la línea', requerido: true })]);
  if (!rowCount) throw new ErrorUsuario('Esa línea no está descartada.');
  res.json({ ok: true });
}));

async function deshacerConciliacion(linea) {
  await enTransaccion(async c => {
    const { rows: movs } = await c.query(
      `SELECT m.* FROM fin.conciliacion k JOIN fin.movimiento_tes m ON m.id = k.movimiento_id WHERE k.linea_id = $1 FOR UPDATE OF k`, [linea]);
    // Una acreditación en partes concilia varias líneas con patas de la misma transferencia: se deshace entera.
    const trs = [...new Set(movs.filter(m => m.transferencia_id && m.ticket_pago_id).map(m => m.transferencia_id))];
    const { rows: grupo } = trs.length ? await c.query(
      `SELECT DISTINCT k.linea_id FROM fin.conciliacion k JOIN fin.movimiento_tes x ON x.id = k.movimiento_id WHERE x.transferencia_id = ANY($1::uuid[])`, [trs]) : { rows: [] };
    const lineas = [...new Set([linea, ...grupo.map(g => Number(g.linea_id))])];
    await c.query('DELETE FROM fin.conciliacion WHERE linea_id = ANY($1::bigint[])', [lineas]);
    // La cabecera de un grupo que se compensa con diferencia (migración 20261175): las líneas del grupo vuelven a pendientes y el
    // movimiento de la diferencia se anula más abajo.
    const { rowCount: grupoComp } = await c.query(
      `UPDATE fin.extracto_linea o SET compensa_a = NULL
        WHERE o.compensa_a = ANY($1::bigint[]) AND (SELECT l.compensa_a FROM fin.extracto_linea l WHERE l.id = o.compensa_a) IS NULL`, [lineas]);
    const anular = async m => {
      const { rows: patas } = await c.query(
        m.transferencia_id ? `SELECT * FROM fin.movimiento_tes x WHERE transferencia_id = $1 AND anula_a IS NULL AND tipo <> 'anulacion'
                                AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)`
          : `SELECT * FROM fin.movimiento_tes x WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)`,
        [m.transferencia_id || m.id]);
      for (const p of patas)
        await c.query(
          `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a)
           VALUES ($1, $2, 'anulacion', $3, $4, $5, $6, $7)`,
          [p.fecha, p.cuenta_id, p.salida, p.entrada, 'Anula (se deshizo la conciliación): ' + (p.concepto || p.tipo), p.transferencia_id, p.id]);
    };
    // Lo que creó la conciliación se anula: acreditaciones y cargos (y la diferencia confirmada de un lote). Un lote
    // confirmado con el depósito vuelve a esperado: se anulan su acreditación y su costo. Un lote armado al confirmar
    // el depósito (un cobro sin neto informado) se deshace entero y el cobro vuelve a pendiente.
    // También lo que asentó una regla: si no, quedaría un movimiento suelto sin su línea.
    const { rows: deRegla } = await c.query('SELECT movimiento_id FROM fin.clasificacion WHERE movimiento_id = ANY($1::bigint[]) AND regla_id IS NOT NULL',
      [movs.map(m => m.id)]);
    const porRegla = new Set(deRegla.map(x => Number(x.movimiento_id)));
    for (const m of movs) if (m.ticket_pago_id || m.gasto || porRegla.has(Number(m.id)) || grupoComp) await anular(m);
    const { rows: confirmados } = await c.query('SELECT * FROM fin.lote WHERE movimiento_id = ANY($1::bigint[]) AND desde_linea_id IS NULL',
      [movs.map(m => m.id)]);
    for (const l of confirmados) {
      await anular(movs.find(m => Number(m.id) === Number(l.movimiento_id)));
      if (l.costo_movimiento_id) await anular({ id: l.costo_movimiento_id });
      await c.query('UPDATE fin.lote SET movimiento_id = NULL, costo_movimiento_id = NULL WHERE id = $1', [l.id]);
    }
    const { rows: armados } = await c.query('SELECT * FROM fin.lote WHERE desde_linea_id = $1', [linea]);
    for (const l of armados) {
      await anular({ id: l.movimiento_id, transferencia_id: (movs.find(m => Number(m.id) === Number(l.movimiento_id)) || {}).transferencia_id });
      if (l.costo_movimiento_id) await anular({ id: l.costo_movimiento_id });
      await c.query('UPDATE pos.ticket_pago SET lote_id = NULL, neto = NULL, liquida_el = NULL WHERE lote_id = $1', [l.id]);
      await c.query('DELETE FROM fin.lote WHERE id = $1', [l.id]);
    }
    await c.query('UPDATE pos.ticket_pago SET acreditado_linea_id = NULL WHERE acreditado_linea_id = ANY($1::bigint[])', [lineas]);
  });
}

// ── Conciliación de la cuenta de un procesador ──────────────────────────────────────────────
// El extracto de la cuenta donde deposita un procesador (Pago24, Mercado Pago…) se concilia solo contra los pagos de
// las ventas (decisiones de Fer, 25/10/2026):
//   1. un movimiento y su reverso (mismo concepto, importe opuesto, uno dice "reverso") se compensan;
//   2. cada ingreso se parea con un pago de la venta cobrado con ese procesador: mismo importe, del día de la venta
//      hasta 4 días después (la tarjeta de crédito liquida a los 2 días), el más cercano primero. Pasa de la cuenta
//      "a acreditar" a la cuenta real con una transferencia, y el pago queda acreditado con esa línea;
//   3. cargos, IVA de los cargos, impuesto a los débitos y créditos y retenciones se asientan como egresos
//      clasificados de la cuenta real, atados al pago por el número de operación del procesador;
//   4. lo demás queda sin conciliar (los pagos que salen de esa cuenta, por ejemplo), para hacerlo a mano.
const GASTOS = [
  ['iva_credito', /AR_IVA|cobro\s+iva|iva\s+\d+%?\s*(por|s\/)/i],
  ['imp_debitos_creditos', /AR_DCB|deb\/cred|d[eé]b(itos)?\s*y\s*cr[eé]d|ley\s*25\.?413/i],
  ['retencion', /SIRCREB|AR_IIBB|AR_GAN|retenci[oó]n\s+(de\s+)?(iibb|ingresos\s+brutos|ganancias|iva)|retenci[oó]n\s+de\s+impuestos|percepci[oó]n/i],
  ['comision', /cargo\s+de|gasto\s+transacci|comisi[oó]n|arancel/i],
];
// Lotes abiertos que explican un depósito: uno, o 2 o 3 que suman exacto su importe, todos del día del depósito a 5
// días antes (o el día siguiente); entre los que cumplen, el más cercano en fecha.
// Hasta $10 de diferencia entre el depósito y sus lotes es redondeo (28/11/2026: los pagos de PedidosYa a BRUBANK del 20/11 y el
// 27/11 llegaron con 5 y 6 centavos de diferencia y quedaron sin confirmar, con $2,9 M en "a acreditar" que ya estaban en el banco). Primero
// lo exacto; si no hay, lo más chico. Devuelve los lotes con la diferencia (depósito − lotes) en `dif`.
const REDONDEO_LOTE = 1000n; // centavos: $10 (Fer, 28/11/2026: 99 centavos era poco)
function grupoDeLotes(lotes, l) {
  const dias = x => (Date.parse(l.fecha) - Date.parse(x.fecha)) / 864e5, L = centavos(l.importe);
  const cand = lotes.filter(x => dias(x) >= -1 && dias(x) <= 5 && centavos(x.neto) <= L + REDONDEO_LOTE);
  let mejor = null;
  const probar = g => {
    const D = L - g.reduce((s, x) => s + centavos(x.neto), 0n), absD = D < 0n ? -D : D;
    if (absD > REDONDEO_LOTE) return;
    const lejos = Math.max(...g.map(x => Math.abs(dias(x))));
    if (!mejor || absD < mejor.absD || (absD === mejor.absD && (lejos < mejor.lejos || (lejos === mejor.lejos && g.length < mejor.g.length))))
      mejor = { lejos, g, D, absD };
  };
  for (let i = 0; i < cand.length; i++) {
    probar([cand[i]]);
    for (let j = i + 1; j < cand.length; j++) {
      probar([cand[i], cand[j]]);
      if (cand.length <= 30) for (let k = j + 1; k < cand.length; k++) probar([cand[i], cand[j], cand[k]]);
    }
  }
  return mejor && Object.assign(mejor.g, { dif: mejor.D });
}
const clasificar = l => (GASTOS.find(([, re]) => re.test(`${l.concepto} ${l.referencia}`)) || [])[0] || null;
// De qué proceso es una línea pendiente (decisión de Fer, 03/11/2026): los cobros, lo que entra y los costos de la venta
// (cargos, IVA, impuestos y retenciones) son del proceso de ingresos; lo demás que sale (transferencias, pagos, débitos),
// del proceso de egresos.
const ladoDe = l => !String(l.importe).startsWith('-') || clasificar(l) ? 'ingresos' : 'egresos';
const esReverso = l => /reverso/i.test(`${l.concepto} ${l.referencia}`);
const normImp = v => { let [e, d = ''] = String(v).split('.'); return e + '.' + (d + '00').slice(0, 2); };
const opuesto = v => String(v).startsWith('-') ? String(v).slice(1) : '-' + v;

// La conciliación automática de una cuenta (botón de la pantalla, y después de importar el extracto del portal de Pago24).
// Al cobrar días de venta, se concilian en el acto las cuentas donde depositan esos cobros, si ya tienen ingresos del extracto sin
// conciliar desde el primer día cobrado (30/11/2026: la corrida del portal de las 05:02 trajo el extracto del 29/11 y los cobros de
// ese día se procesaron a mano a las 06:41; quedaron $1.228.000 sin acreditar hasta conciliar de nuevo). Así el orden entre traer
// el extracto y cobrar los días no importa. Una falla no deshace el cobro: se registra y la conciliación queda para "Conciliar de nuevo".
async function conciliarTrasCobrar(req, cobroIds) {
  if (!cobroIds || !cobroIds.length) return [];
  const { rows: cuentas } = await pool.query(
    `WITH pr AS (
       SELECT mp.procesador_id, MIN(t.dia) AS desde
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
         JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
        WHERE p.cobro_id = ANY($1::uuid[]) GROUP BY 1),
     cu AS (
       SELECT x.cuenta_acredita_id AS cuenta, pr.desde FROM pr JOIN fin.procesador x ON x.id = pr.procesador_id OR x.cobros_de = pr.procesador_id
        WHERE x.cuenta_acredita_id IS NOT NULL AND x.marca <> 'pedidosya')
     SELECT cu.cuenta, MIN(cu.desde) AS desde FROM cu
      WHERE EXISTS (SELECT 1 FROM fin.extracto_linea l WHERE l.cuenta_id = cu.cuenta AND l.importe > 0 AND l.fecha >= cu.desde
                       AND l.compensa_a IS NULL AND l.descartada IS NULL AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id))
      GROUP BY cu.cuenta`, [cobroIds]);
  const out = [];
  for (const { cuenta } of cuentas) {
    try { const r = await conciliarAutomatica(req, cuenta); out.push({ cuenta, procesador: r.procesador, acreditadas: r.acreditadas, acreditado: r.acreditado }); }
    catch (e) { console.error('conciliar tras cobrar', cuenta, e.message); out.push({ cuenta, error: e.message }); }
  }
  return out;
}

// Egresos del extracto que ya están registrados en el sistema (Fer, 01/12/2026: el pago a Disval de $1.113.132, hecho con una orden de
// pago desde MERCADO PAGO SORELLE, quedó en la conciliación de egresos aunque la orden ya había asentado la salida). Un egreso de la
// cuenta sin conciliar (pago de una orden, egreso manual, transferencia o débito de cheque, no anulado) se concilia con la línea del
// mismo importe hasta 5 días de distancia si la referencia del pago aparece en la operación o el concepto de la línea, o si es el único
// candidato de los dos lados. Si hay dudas (dos pagos iguales sin referencia), queda para resolver a mano.
async function parearEgresosDelSistema(c, cuenta) {
  // Un pago a un colaborador se reconoce además por su nombre en la línea (Fer, 05/12/2026: cinco sueldos de $1.000.000 por BRUBANK el
  // 04/12, "Sueldo - Ruben Cesar Velazquez"; con el mismo importe ninguno era único y las reglas los registraron otra vez).
  // Con cargo sobre los pagos (PAGO 24 BLUE suma un 1%; Fer, 02/12/2026), la línea es el pago más el cargo: se concilia con el pago y
  // un egreso por la diferencia, a Gastos bancarios. Hasta $1 de redondeo.
  // Los ingresos también (Fer, 03/12/2026: la transferencia de $1.000.000 de PAGO 24 ACEPTO a BRUBANK, cargada en Operaciones de
  // tesorería, quedaba para confirmar a mano): una línea de ingreso se concilia con un ingreso manual, una transferencia o un depósito
  // de cheque sin conciliar del mismo importe, con el mismo criterio (único de los dos lados, hasta 5 días). Corre después del pareo
  // con las ventas, así un cobro no se confunde con una transferencia.
  const { rows: [pc] } = await c.query(
    `SELECT p.nombre, p.cargo_pagos::text AS pct FROM fin.procesador p WHERE p.cuenta_acredita_id = $1::uuid AND p.activo AND p.cargo_pagos IS NOT NULL
      ORDER BY p.nombre LIMIT 1`, [cuenta]);
  let n = 0, rubroBanc = null;
  // Redondeo (Fer, 03/12/2026: Metrogas debitó $226.948,37 y la orden de pago, en pesos enteros, es de $226.948): en una segunda vuelta,
  // un egreso que difiere hasta $1 del pago se concilia con él y la diferencia va a Gastos bancarios.
  for (const [egreso, redondeo] of [[true, false], [true, true], [false, false]]) {
    const { rows: pares } = await c.query(
      `WITH l AS (
         SELECT l.id, l.fecha, abs(l.importe) AS importe, coalesce(l.operacion, '') || ' ' || l.concepto || ' ' || l.referencia AS texto, l.cuenta_destino
           FROM fin.extracto_linea l
          WHERE l.cuenta_id = $1::uuid AND (CASE WHEN $3 THEN l.importe < 0 ELSE l.importe > 0 END) AND l.compensa_a IS NULL AND l.descartada IS NULL
            AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)),
       m AS (
         SELECT m.id, m.fecha, CASE WHEN $3 THEN m.salida ELSE m.entrada END AS importe, m.concepto,
                (SELECT string_agg(v.referencia, ' ') FROM fin.orden_pago_valor v
                  WHERE v.orden_pago_id = m.orden_pago_id AND v.cuenta_id = m.cuenta_id AND length(v.referencia) >= 4) AS refs,
                (SELECT translate(lower(co.nombre), 'áéíóúüñ', 'aeiouun') FROM rrhh.pago pg JOIN rrhh.colaborador co ON co.id = pg.colaborador_id
                  WHERE pg.movimiento_id = m.id) AS colab,
                (SELECT co.cbu FROM rrhh.pago pg JOIN rrhh.colaborador co ON co.id = pg.colaborador_id WHERE pg.movimiento_id = m.id) AS colab_cbu
           FROM fin.movimiento_tes m
          WHERE m.cuenta_id = $1::uuid AND m.anula_a IS NULL
            AND (CASE WHEN $3 THEN m.salida > 0 AND m.tipo IN ('pago', 'egreso', 'transferencia', 'debito_cheque')
                      ELSE m.entrada > 0 AND m.tipo IN ('ingreso', 'transferencia', 'deposito_cheque') END)
            AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id)
            AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id))
       SELECT l.id AS linea, m.id AS mov, abs(l.fecha - m.fecha) AS dias, (l.importe - m.importe)::text AS cargo, m.concepto,
              to_char(l.fecha, 'YYYY-MM-DD') || '|' || l.importe::text AS grupo,
              ((m.refs IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(string_to_array(m.refs, ' ')) r WHERE r <> '' AND l.texto LIKE '%' || r || '%'))
               OR (m.colab IS NOT NULL AND translate(lower(l.texto), 'áéíóúüñ', 'aeiouun') LIKE '%' || m.colab || '%')
               OR (m.colab_cbu IS NOT NULL AND l.cuenta_destino = m.colab_cbu)) AS por_ref
         FROM l JOIN m ON abs(l.fecha - m.fecha) <= 5
          AND (CASE WHEN $4 THEN l.importe <> m.importe AND abs(l.importe - m.importe) <= 1
                    ELSE m.importe = l.importe OR ($3 AND $2::numeric IS NOT NULL AND abs(l.importe - round(m.importe * (1 + $2::numeric / 100), 2)) <= 1) END)
        ORDER BY 7 DESC, 3, l.id, m.id`, [cuenta, pc ? pc.pct : null, egreso, redondeo]);
    const nL = new Map(), nM = new Map();
    for (const p of pares) { nL.set(p.linea, (nL.get(p.linea) || 0) + 1); nM.set(p.mov, (nM.get(p.mov) || 0) + 1); }
    const usL = new Set(), usM = new Set();
    // Intercambiables (Fer, 07/12/2026: tres sueldos de $1.000.000 por MERCADO PAGO SORELLE el 04/12, sin nombre en las líneas): si
    // las líneas del mismo día e importe y los movimientos de ese día por ese importe se corresponden todos entre sí y son tantos
    // de un lado como del otro, da igual cuál con cuál: se parean en orden.
    const enGrupo = new Map();
    if (!redondeo) {
      const g = new Map();
      for (const p of pares) if (p.dias === 0 && centavos(p.cargo) === 0n) {
        if (!g.has(p.grupo)) g.set(p.grupo, { ls: new Set(), ms: new Set(), n: 0 });
        const x = g.get(p.grupo); x.ls.add(p.linea); x.ms.add(p.mov); x.n++;
      }
      for (const [, x] of g) {
        const ls = [...x.ls], ms = [...x.ms];
        if (ls.length < 2 || ls.length !== ms.length || x.n !== ls.length * ms.length) continue;
        // Que ninguno tenga otra opción fuera del grupo.
        if (ls.some(l => nL.get(l) !== ms.length) || ms.some(m => nM.get(m) !== ls.length)) continue;
        ls.sort((a, b) => Number(a) - Number(b)); ms.sort((a, b) => Number(a) - Number(b));
        ls.forEach((l, i) => enGrupo.set(l + '|' + ms[i], true));
      }
    }
    for (const p of pares) {
      if (usL.has(p.linea) || usM.has(p.mov)) continue;
      if (!p.por_ref && !enGrupo.has(p.linea + '|' + p.mov) && (nL.get(p.linea) > 1 || nM.get(p.mov) > 1)) continue;
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [p.linea, p.mov]);
      if (egreso && centavos(p.cargo) !== 0n) {
        const { rows: [l] } = await c.query('SELECT fecha FROM fin.extracto_linea WHERE id = $1', [p.linea]);
        const dif = centavos(p.cargo), abs = deCentavos(dif < 0n ? -dif : dif);
        const { rows: [g] } = await c.query(
          `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [l.fecha, cuenta, dif > 0n ? 'egreso' : 'ingreso', dif > 0n ? 0 : abs, dif > 0n ? abs : 0,
           (redondeo ? `Redondeo del débito · ${p.concepto || 'pago'}` : `Cargo de ${pc.nombre} (${Number(pc.pct).toLocaleString('es-AR')}%) · ${p.concepto || 'pago'}`).slice(0, 300)]);
        if (!rubroBanc) ({ rows: [rubroBanc] } = await c.query(`SELECT id FROM fin.rubro WHERE clave = 'bancario'`));
        if (rubroBanc) await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id) VALUES ($1,$2)', [g.id, rubroBanc.id]);
        await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [p.linea, g.id]);
      }
      usL.add(p.linea); usM.add(p.mov); n++;
    }
    if (egreso && redondeo) n += await parearEgresosEnSuma(c, cuenta, pc, () => rubroBanc ? rubroBanc : c.query(`SELECT id FROM fin.rubro WHERE clave = 'bancario'`).then(r => (rubroBanc = r.rows[0])));
  }
  return n;
}

// Una línea de egreso que paga varias órdenes juntas (Fer, 03/12/2026: una "Recaudacion" de PAGO 24 BLUE de $3.867.818 pagó la OP-000020
// a Pilotti y la OP-000021 a Desarrollos Vilara, más el 1%): se concilia con 2 o 3 egresos sin conciliar de la cuenta, hasta 5 días antes
// o después, cuya suma da la línea (o la suma más el cargo de la cuenta, hasta $1). Sólo si hay una única combinación para la línea.
async function parearEgresosEnSuma(c, cuenta, pc, rubroBancario) {
  const { rows: lineas } = await c.query(
    `SELECT l.id, l.fecha, -l.importe AS importe FROM fin.extracto_linea l
      WHERE l.cuenta_id = $1::uuid AND l.importe < 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) ORDER BY l.fecha, l.id`, [cuenta]);
  if (!lineas.length) return 0;
  const { rows: movs } = await c.query(
    `SELECT m.id, m.fecha, m.salida AS importe, m.concepto FROM fin.movimiento_tes m
      WHERE m.cuenta_id = $1::uuid AND m.salida > 0 AND m.anula_a IS NULL AND m.tipo IN ('pago', 'egreso', 'transferencia', 'debito_cheque')
        AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes x WHERE x.anula_a = m.id)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.movimiento_id = m.id)`, [cuenta]);
  const pct = pc ? Number(pc.pct) : null, usados = new Set();
  const cent = v => centavos(String(v));
  let n = 0;
  for (const l of lineas) {
    const dl = Date.parse(l.fecha), L = cent(l.importe);
    const cand = movs.filter(m => !usados.has(m.id) && Math.abs(Date.parse(m.fecha) - dl) <= 5 * 864e5 && cent(m.importe) < L);
    if (cand.length < 2 || cand.length > 30) continue;
    const combos = [];
    const prueba = sel => {
      const S = sel.reduce((a, m) => a + cent(m.importe), 0n);
      if (S === L) return combos.push({ sel, cargo: 0n });
      if (pct != null) {
        const conCargo = BigInt(Math.round(Number(S) * (1 + pct / 100)));
        const d = L - conCargo;
        if (d >= -100n && d <= 100n) combos.push({ sel, cargo: L - S });
      }
    };
    for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
      prueba([cand[i], cand[j]]);
      for (let k = j + 1; k < cand.length; k++) prueba([cand[i], cand[j], cand[k]]);
    }
    if (combos.length !== 1) continue;
    const { sel, cargo } = combos[0];
    for (const m of sel) { await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [l.id, m.id]); usados.add(m.id); }
    if (cargo > 0n) {
      const { rows: [g] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto) VALUES ($1,$2,'egreso',$3,$4) RETURNING id`,
        [l.fecha, cuenta, deCentavos(cargo), `Cargo de ${pc.nombre} (${pct.toLocaleString('es-AR')}%) · ${sel.map(m => m.concepto || 'pago').join(' + ')}`.slice(0, 300)]);
      const rb = await rubroBancario();
      if (rb) await c.query('INSERT INTO fin.clasificacion (movimiento_id, rubro_id) VALUES ($1,$2)', [g.id, rb.id]);
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [l.id, g.id]);
    }
    n++;
  }
  return n;
}

async function conciliarAutomatica(req, cuenta) {
  // Si el procesador liquida por lotes, primero se liquidan los que ya llegaron a su fecha. Una cuenta que no es de un
  // procesador sólo pasa por las reglas de clasificación.
  const { rows: [prl] } = await pool.query(`SELECT id FROM fin.procesador WHERE cuenta_acredita_id = $1::uuid ORDER BY marca = 'transferencia', nombre LIMIT 1`, [cuenta]);
  const liquidados = prl ? await acreditarLotes(req, prl.id) : null;
  const out = await enTransaccion(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['conciliar:' + cuenta]);
    const { rows: [pr] } = await c.query(
      `SELECT p.id, p.nombre, cu.nombre AS cuenta FROM fin.procesador p JOIN fin.cuenta cu ON cu.id = p.cuenta_acredita_id WHERE p.cuenta_acredita_id = $1::uuid
        ORDER BY p.marca = 'transferencia', p.nombre LIMIT 1`, [cuenta]);
    // Todos los procesadores que depositan en la cuenta (BRUBANK: Fudo Pagos y la transferencia directa): sus cobros se parean
    // uno a uno; los lotes y el costo, del principal.
    const { rows: deCuenta } = await c.query(`SELECT id, nombre FROM fin.procesador WHERE id IN ${PROCS_CUENTA}`, [cuenta]);
    // Una cuenta que no es de un procesador (un banco): sólo las reglas de clasificación.
    if (!pr) return { procesador: null, compensadas: 0, acreditadas: 0, acreditado: '0.00', lotes_confirmados: 0, gastos: {},
      egresos_registrados: await parearEgresosDelSistema(c, cuenta), reglas: await aplicarReglas(c, cuenta),
      quedan: Number((await c.query(`SELECT COUNT(*) AS n FROM fin.extracto_linea l WHERE l.cuenta_id = $1 AND l.compensa_a IS NULL AND l.descartada IS NULL
                                       AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`, [cuenta])).rows[0].n) };
    const { rows: todas } = await c.query(
      `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.concepto, l.referencia, l.importe::text, l.operacion, l.compensa_a, l.descartada, l.aprobada_en,
              EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada
         FROM fin.extracto_linea l WHERE l.cuenta_id = $1 ORDER BY l.fecha, l.id`, [cuenta]);
    const pend = todas.filter(l => !l.conciliada && !l.compensa_a && !l.descartada), usadas = new Set();
    const conciliar = (linea, mov) => c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [linea, mov]);

    // 1. Reversos.
    let compensadas = 0;
    for (const rv of pend.filter(esReverso)) {
      if (usadas.has(rv.id)) continue;
      const o = pend.find(l => !usadas.has(l.id) && l.id !== rv.id && !esReverso(l) && l.concepto === rv.concepto && normImp(l.importe) === normImp(opuesto(rv.importe)));
      if (!o) continue;
      await c.query('UPDATE fin.extracto_linea SET compensa_a = CASE id WHEN $1::bigint THEN $2::bigint ELSE $1::bigint END WHERE id IN ($1, $2)', [rv.id, o.id]);
      usadas.add(rv.id); usadas.add(o.id); compensadas += 2;
    }

    // 2. Ingresos contra los pagos de las ventas (sólo los ya procesados: su bruto está en "a acreditar").
    const { rows: pagos } = await c.query(
      `SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, m.cuenta_id, pr.nombre AS procesador, mp.tipo_operacion,
              extract(epoch FROM t.abierto_en) * 1000 AS abierto, extract(epoch FROM COALESCE(t.cerrado_en, t.abierto_en)) * 1000 AS cerrado
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
         JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
        WHERE mp.procesador_id = ANY($1::uuid[]) AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
          AND p.liquida_el IS NULL AND p.lote_id IS NULL
          -- PedidosYa deposita la liquidación de varios días junta: sus pedidos no se parean uno a uno (un ingreso cualquiera del
          -- mismo importe que un pedido se tomaría por él).
          AND pr.marca <> 'pedidosya' AND ${SIN_OP_AJENA(2)}
        ORDER BY t.dia, t.cerrado_en FOR UPDATE OF p`, [deCuenta.map(x => x.id), cuenta]);
    const libres = new Set(pagos.map(p => p.id));
    // Operación del procesador -> pago de la venta, con lo acreditado antes (para atar costos que llegan después).
    const { rows: previos } = await c.query(
      `SELECT l.operacion, p.id FROM pos.ticket_pago p JOIN fin.extracto_linea l ON l.id = p.acreditado_linea_id
        WHERE l.cuenta_id = $1 AND l.operacion IS NOT NULL`, [cuenta]);
    const pagoDe = new Map(previos.map(x => [x.operacion, x.id]));
    let acreditadas = 0, acreditado = 0n;
    // Cada ingreso con los cobros del mismo importe de su ventana. Si el extracto dice el día de la venta ("venta del AAAA-MM-DD":
    // Mercado Pago libera el crédito del Point a los ~10 días), se parea contra ese día (o el anterior, una mesa abierta antes de
    // medianoche); si no, hasta 4 días antes. Entre varios del mismo importe (pedido de Fer, 10/11/2026: un QR se pareó con una
    // venta con débito y la venta QR quedó pendiente), primero la venta que estaba abierta cuando se aprobó el cobro (hora de
    // aprobación de Mercado Pago), después la del mismo tipo de operación (QR, Point = débito o crédito, online), después la más
    // cercana en hora o en días. Se asigna de a pares, el mejor primero, así una línea no le quita la venta a otra que encaja mejor.
    // "online" (cobro sin punto de venta) puede ser un link, una transferencia o un QR: sin preferencia. Un medio "otro" (SIN NOMBRE)
    // no dice cómo se cobró: no pierde contra nadie.
    const TIPOS_CANAL = { QR: ['qr', 'transferencia', 'otro'], Point: ['debito', 'credito', 'otro'] };
    // Las operaciones del portal ya cruzadas con su venta (Pago24): la línea con ese número de operación va con esa venta y con
    // ninguna otra, y esa venta no va con otra línea.
    const { rows: opsCuenta } = await c.query(
      `SELECT o.pago_cliente, o.ticket_pago_id FROM fin.operacion_portal o JOIN fin.procesador x ON x.id = o.procesador_id
        WHERE x.cuenta_acredita_id = $1 AND o.ticket_pago_id IS NOT NULL AND o.pago_cliente IS NOT NULL`, [cuenta]);
    const pagoDeOp = new Map(opsCuenta.map(o => [o.pago_cliente, o.ticket_pago_id])), opDePago = new Map(opsCuenta.map(o => [o.ticket_pago_id, o.pago_cliente]));
    const pares = [];
    for (const l of pend.filter(l => !usadas.has(l.id) && !l.importe.startsWith('-'))) {
      const diaVenta = (String(l.concepto).match(/venta del (\d{4}-\d{2}-\d{2})/) || [])[1];
      const dias = p => (Date.parse(diaVenta || l.fecha) - Date.parse(p.dia)) / 864e5;
      const tipos = TIPOS_CANAL[l.referencia], ap = l.aprobada_en ? new Date(l.aprobada_en).getTime() : null;
      const deOp = l.operacion ? pagoDeOp.get(l.operacion) : null;
      for (const p of pagos) {
        if (deOp ? deOp !== p.id : opDePago.has(p.id) && l.operacion && opDePago.get(p.id) !== l.operacion) continue;
        if (deOp && normImp(p.importe) === normImp(l.importe) && dias(p) >= 0 && dias(p) <= 15) { pares.push({ l, p, clave: [-1, 0, 0] }); continue; }
        if (normImp(p.importe) !== normImp(l.importe) || dias(p) < 0 || dias(p) > (diaVenta ? 1 : 4)) continue;
        const ab = Number(p.abierto) || null, ce = Number(p.cerrado) || ab;
        const lejos = ap != null && ab != null ? (ap < ab ? ab - ap : ap > ce + 15 * 60e3 ? ap - ce - 15 * 60e3 : 0) : null;
        pares.push({ l, p, clave: [lejos === 0 ? 0 : 1, tipos && !tipos.includes(p.tipo_operacion) ? 1 : 0, lejos ?? dias(p) * 864e5] });
      }
    }
    pares.sort((a, b) => a.clave[0] - b.clave[0] || a.clave[1] - b.clave[1] || a.clave[2] - b.clave[2]);
    const elegido = new Map();
    for (const x of pares) if (libres.has(x.p.id) && !elegido.has(x.l.id)) { elegido.set(x.l.id, x.p); libres.delete(x.p.id); }
    for (const l of pend.filter(l => elegido.has(l.id))) {
      const p = elegido.get(l.id);
      const concepto = `Acreditación ${p.procesador} · venta ${p.id_externo} del ${p.dia}`;
      const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
      await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6)`,
        [l.fecha, p.cuenta_id, l.importe, concepto, tr, p.id]);
      const { rows: [ent] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6) RETURNING id`,
        [l.fecha, cuenta, l.importe, concepto, tr, p.id]);
      await conciliar(l.id, ent.id);
      await c.query('UPDATE pos.ticket_pago SET acreditado_linea_id = $1 WHERE id = $2', [l.id, p.id]);
      if (l.operacion) pagoDe.set(l.operacion, p.id);
      usadas.add(l.id); acreditadas++; acreditado += centavos(l.importe);
    }

    // 2b. Depósitos de lotes esperados (procesadores que liquidan por lotes: Fudo Pagos, y las liquidaciones semanales de
    // PedidosYa, de cualquier procesador que deposita en la cuenta): mismo neto, del día del lote a 5 días después. Al
    // parearlo, el lote se asienta con la fecha del depósito.
    const { rows: lotesAbiertos } = await c.query(
      `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.neto::text FROM fin.lote l
        WHERE l.procesador_id = ANY($1::uuid[]) AND l.movimiento_id IS NULL ORDER BY l.fecha`, [deCuenta.map(x => x.id)]);
    // Un depósito puede juntar varios lotes del mismo día (un crédito de una venta anterior con los débitos del día):
    // un lote, o la suma exacta de 2 o 3, el grupo más cercano en fecha.
    let lotesConfirmados = 0;
    for (const l of pend.filter(l => !usadas.has(l.id) && !l.importe.startsWith('-'))) {
      const grupo = grupoDeLotes(lotesAbiertos.filter(x => !x.usado), l);
      if (!grupo) continue;
      usadas.add(l.id); lotesConfirmados += grupo.length;
      for (const x of grupo) { x.usado = true; await conciliar(l.id, await asentarLote(c, x.id, l.fecha)); }
      // El redondeo, como una diferencia confirmada a mano (Diferencias de acreditación).
      if (grupo.dif !== 0n) {
        const neg = grupo.dif < 0n, abs = neg ? -grupo.dif : grupo.dif;
        const { rows: [dm] } = await c.query(
          `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto) VALUES ($1,$2,$3,$4,$5,$6,'otro') RETURNING id`,
          [l.fecha, cuenta, neg ? 'egreso' : 'ingreso', neg ? 0 : deCentavos(abs), neg ? deCentavos(abs) : 0, `Diferencia con el lote del ${grupo[0].fecha}: redondeo`]);
        await conciliar(l.id, dm.id);
      }
    }

    // 3. Cargos, IVA, impuestos y retenciones. El IVA de un cargo viene en su propia línea (que nombra al cargo) o
    // incluido en el cargo (Pago24 en las transferencias: "Cargo de Pago24" es 3% + IVA).
    const opDeNumero = new Map(todas.map(l => [numeroEnConcepto(l), l.operacion]).filter(([k]) => k));
    const conIvaAparte = new Set(todas.filter(l => clasificar(l) === 'iva_credito').map(l => l.operacion));
    const gastos = {};
    for (const l of pend.filter(l => !usadas.has(l.id) && l.importe.startsWith('-'))) {
      const g = clasificar(l); if (!g) continue;
      const op = g === 'iva_credito' && opDeNumero.has(l.operacion) ? opDeNumero.get(l.operacion) : l.operacion;
      const ivaIncluido = g === 'comision' && !conIvaAparte.has(numeroEnConcepto(l));
      const { rows: [mov] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, gasto, iva, ticket_pago_id)
         VALUES ($1, $2, 'egreso', $3::numeric, $4, $5, CASE WHEN $6 THEN round($3::numeric * 21 / 121, 2) END, $7) RETURNING id`,
        // Con el nombre de la cuenta: en un banco donde deposita el procesador (Brubank) el cargo puede ser del banco.
        [l.fecha, cuenta, l.importe.slice(1), `${pr.cuenta} · ${l.concepto}`.slice(0, 300), g, ivaIncluido, pagoDe.get(op) || null]);
      await conciliar(l.id, mov.id);
      usadas.add(l.id); gastos[g] = (gastos[g] || 0n) + centavos(l.importe.slice(1));
    }
    // 4. Egresos que ya están registrados en el sistema (pagos a proveedores, egresos manuales, transferencias): se concilian con ellos.
    const egresosRegistrados = await parearEgresosDelSistema(c, cuenta);
    // 5. Lo que quedó y reconoce una regla (VEP, mantenimiento de cuenta, transferencias propias…): se clasifica y concilia.
    const reglas = await aplicarReglas(c, cuenta);
    const quedan = pend.filter(l => !usadas.has(l.id)).length - reglas - egresosRegistrados;
    return { procesador: pr.nombre, compensadas, acreditadas, acreditado: deCentavos(acreditado), quedan, lotes_confirmados: lotesConfirmados, reglas,
             egresos_registrados: egresosRegistrados,
             gastos: Object.fromEntries(Object.entries(gastos).map(([k, v]) => [k, deCentavos(v)])) };
  });
  return { ...out, lotes_liquidados: liquidados ? liquidados.lotes.length : 0 };
}
r.post('/fin/conciliacion/automatica', h(async (req, res) => {
  res.status(201).json({ ok: true, ...await conciliarAutomatica(req, texto(req.body.cuenta_id, { campo: 'la cuenta', requerido: true })) });
}));

// Pareos sugeridos (decisión de Fer, 25/10/2026): lo que la conciliación automática no parea porque no coincide
// exacto, se propone para confirmar con un toque. Nunca se aplica solo.
//   · división: una venta pagada en partes (2 o 3 ingresos que suman exacto un cobro sin acreditar);
//   · diferencia: un ingreso que difiere del cobro hasta el 10% o $5.000 (lo que sea mayor); al confirmar se dice
//     el motivo. Ventana de fechas, la de la automática: del día de la venta hasta 4 días después.
const TOLERANCIA = P => { const d = P / 10n; return d > 500000n ? d : 500000n; };   // centavos
// Un cobro cargado en el sistema de venta con otro procesador: en la venta quedó anulado un pago de este procesador
// por el mismo importe y el válido es de otro (pasó en CORTAFUEGO: la venta #1276 entró por Mercado Pago y en Fudo quedó
// como Pago24). La plata llegó acá, así que se acredita acá, saliendo del "a acreditar" del otro procesador.
const OTRO_PROCESADOR_SQL = `
  SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, mp.tipo_operacion, m.cuenta_id, opr.nombre AS procesador_cargado
    FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
    JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador opr ON opr.id = mp.procesador_id
   WHERE mp.procesador_id <> $1 AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
     AND p.liquida_el IS NULL AND p.lote_id IS NULL
     AND EXISTS (SELECT 1 FROM pos.ticket_pago a JOIN pos.medio am ON am.id = a.medio_id JOIN fin.medio_pago amp ON amp.id = am.medio_pago_id
                  WHERE a.ticket_id = p.ticket_id AND a.anulado AND amp.procesador_id = $1 AND a.importe = p.importe)`;

// Un cobro por fecha e importe (pedido de Fer, 13/11/2026: en CORTAFUEGO, con Pago24 caído, los clientes transfirieron directo
// a BRUBANK ventas que en Fudo quedaron como Pago24, y algunas aparecieron en el banco días después: la del 06/11 por $240.000,
// el 11/11). Cobros pendientes de los puntos de venta que cobran con algún procesador que deposita acá, sin PedidosYa ni lo que
// liquida por lotes: los de otro procesador, si su cuenta ya tiene extracto pasado el día de la venta (si no, puede llegar
// todavía por su lado), y los de un procesador de esta cuenta (también uno que ya se pasó a "Transferencia Brubank") que quedaron
// fuera de la ventana del pareo normal. Es la excepción: importe exacto, hasta una semana, y se confirma a mano (nunca solo).
const OTRO_POR_FECHA_SQL = `
  SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, mp.tipo_operacion, m.cuenta_id, opr.nombre AS procesador_cargado,
         i.nombre AS punto_venta, opr.cuenta_acredita_id IS NOT DISTINCT FROM $1::uuid AS propio
    FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
    JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador opr ON opr.id = mp.procesador_id
    JOIN pos.integracion i ON i.id = t.integracion_id
   WHERE opr.marca <> 'pedidosya'
     AND (opr.cuenta_acredita_id = $1::uuid
          OR EXISTS (SELECT 1 FROM fin.extracto_linea x WHERE x.cuenta_id = opr.cuenta_acredita_id AND x.fecha >= t.dia + 1))
     AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
     AND p.liquida_el IS NULL AND p.lote_id IS NULL AND ${SIN_OP_AJENA(1)}
     AND i.id IN (SELECT pm.integracion_id FROM pos.medio pm JOIN fin.medio_pago pmp ON pmp.id = pm.medio_pago_id JOIN fin.procesador pp ON pp.id = pmp.procesador_id
                   WHERE pp.cuenta_acredita_id = $1::uuid)`;
const DIAS_OTRO_POR_FECHA = 7;
// La venta tiene que poder ser la del cobro (15/11/2026: un cobro de Mercado Pago aprobado el 27/10 y liberado el 14/11 se pareó con
// una venta del 13/11): si el extracto dice el día de la venta ("venta del"), ese día o el anterior (una mesa abierta antes de
// medianoche); si no, del día de la línea hasta DIAS_OTRO_POR_FECHA días antes. Devuelve la distancia en días, o null.
const distanciaPorFecha = (l, p) => {
  const d = (Date.parse(diaVentaDe(l)) - Date.parse(p.dia)) / 864e5;
  return d >= 0 && d <= (/venta del \d{4}-\d{2}-\d{2}/.test(String(l.concepto)) ? 1 : DIAS_OTRO_POR_FECHA) ? d : null;
};

// Un cobro del procesador que en el sistema de venta quedó como efectivo (decisión de Fer, 02/11/2026: el efectivo de octubre
// no se controló al detalle; si importe y día coinciden, estaba mal cargado). Pagos en efectivo ya procesados de los puntos de
// venta que cobran con el procesador de la cuenta (SORELLE BODEGON Y SUSHI y SORELLE CAFETERIA comparten la cuenta de Mercado
// Pago); se acredita saliendo de la cuenta de efectivo del punto de venta.
const EN_EFECTIVO_SQL = `
  SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, mp.tipo_operacion, m.cuenta_id, i.nombre AS punto_venta
    FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
    JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN pos.integracion i ON i.id = t.integracion_id
   WHERE mp.tipo_operacion = 'efectivo' AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
     AND i.id IN (SELECT pm.integracion_id FROM pos.medio pm JOIN fin.medio_pago pmp ON pmp.id = pm.medio_pago_id JOIN fin.procesador pr ON pr.id = pmp.procesador_id
                   WHERE pr.cuenta_acredita_id = $1::uuid)`;
// Días hábiles (lunes a viernes, sin feriados) desde `desde` (excluido) hasta `hasta` (incluido), en fechas AAAA-MM-DD.
const diasHabiles = (desde, hasta) => {
  let n = 0;
  for (let d = new Date(desde + 'T00:00:00Z'); d.toISOString().slice(0, 10) < hasta;) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() % 6) n++;
  }
  return n;
};
// El día de la venta de una línea: el que dice el concepto ("venta del AAAA-MM-DD", Mercado Pago) o el de la línea.
const diaVentaDe = l => (String(l.concepto).match(/venta del (\d{4}-\d{2}-\d{2})/) || [])[1] || l.fecha;

// Cómo quedó cargada en el sistema cada venta de una sugerencia (pedido de Fer, 15/11/2026: que se vea claro qué encontró): el
// punto de venta, la hora, el medio tal como lo escribió el sistema de venta y el procesador al que lo asignamos.
async function conDatosDeVenta(sug) {
  const ids = [...new Set(sug.map(x => x.pago && x.pago.id).filter(Boolean))];
  if (!ids.length) return sug;
  const { rows } = await pool.query(
    `SELECT p.id, i.nombre AS punto_venta, m.nombre AS medio_sistema, pr.nombre AS procesador, mp.tipo_operacion,
            to_char(COALESCE(t.abierto_en, t.cerrado_en) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora, t.mesa
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
      WHERE p.id = ANY($1::uuid[])`, [ids]);
  const por = new Map(rows.map(r => [String(r.id), r]));
  return sug.map(x => x.pago && por.has(String(x.pago.id)) ? { ...x, pago: { ...por.get(String(x.pago.id)), ...x.pago, venta: por.get(String(x.pago.id)) } } : x);
}
// Cobros de los procesadores que depositan en la cuenta ($1) que se dieron por perdidos ("No va a llegar").
const PERDIDO_SQL = `SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, mp.tipo_operacion, m.cuenta_id,
         mv.concepto AS resuelto_concepto
    FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
    JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.movimiento_tes mv ON mv.id = p.resuelto_movimiento_id
   WHERE mp.procesador_id IN (SELECT x.id FROM fin.procesador x WHERE x.id IN ${PROCS_CUENTA} AND x.marca <> 'pedidosya')
     AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL
     AND p.resuelto_como = 'no_llega' AND p.lote_id IS NULL
   ORDER BY t.dia`;
// Deshace "se cobró en efectivo" o "no va a llegar" de un cobro: anula lo que se asentó y el cobro vuelve a pendiente.
async function deshacerResuelto(c, pagoId) {
  const { rows: [p] } = await c.query(
    `SELECT p.resuelto_movimiento_id AS mov, m.transferencia_id FROM pos.ticket_pago p JOIN fin.movimiento_tes m ON m.id = p.resuelto_movimiento_id
      WHERE p.id = $1::uuid FOR UPDATE OF p`, [pagoId]);
  if (!p) throw new ErrorUsuario('Ese cobro no está resuelto.');
  const { rows: patas } = await c.query(
    `SELECT * FROM fin.movimiento_tes x WHERE (x.id = $1 OR ($2::uuid IS NOT NULL AND x.transferencia_id = $2::uuid)) AND x.tipo <> 'anulacion'
        AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)`, [p.mov, p.transferencia_id]);
  for (const x of patas)
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a) VALUES ($1,$2,'anulacion',$3,$4,$5,$6,$7)`,
      [x.fecha, x.cuenta_id, x.salida, x.entrada, 'Anula (se deshizo): ' + x.concepto, x.transferencia_id, x.id]);
  await c.query('UPDATE pos.ticket_pago SET resuelto_movimiento_id = NULL, resuelto_como = NULL WHERE id = $1', [pagoId]);
}
async function sugerenciasProcesador(cuenta) {
  const { rows: [pr] } = await pool.query(`SELECT id FROM fin.procesador WHERE cuenta_acredita_id = $1::uuid ORDER BY marca = 'transferencia', nombre LIMIT 1`, [cuenta]);
  if (!pr) return [];
  const [{ rows: lineas }, { rows: pagos }] = await Promise.all([
    pool.query(`SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.concepto FROM fin.extracto_linea l
                 WHERE l.cuenta_id = $1::uuid AND l.importe > 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
                   AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) ORDER BY l.fecha, l.id`, [cuenta]),
    pool.query(`SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, mp.tipo_operacion
                  FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
                  JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                 WHERE mp.procesador_id IN (SELECT x.id FROM fin.procesador x WHERE x.id IN ${PROCS_CUENTA} AND x.marca <> 'pedidosya') AND NOT p.anulado AND t.estado = 'cerrado'
                   AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
                   AND p.liquida_el IS NULL AND p.lote_id IS NULL AND ${SIN_OP_AJENA(1)}
                 ORDER BY t.dia`, [cuenta]),
  ]);
  // Contra el día de la venta que dice el extracto ("venta del", Mercado Pago libera el crédito del Point a los ~10 días):
  // ese día o el siguiente, como la conciliación automática; si no lo dice, hasta 4 días después de la venta. Medido contra la
  // fecha de la línea, un cobro de una venta vieja se pareaba con otra venta de la fecha de la liberación (pasó el 04/11/2026).
  const conDia = l => /venta del \d{4}-\d{2}-\d{2}/.test(String(l.concepto));
  const dias = (l, p) => (Date.parse(diaVentaDe(l)) - Date.parse(p.dia)) / 864e5,
    enVentana = (l, p) => dias(l, p) >= 0 && dias(l, p) <= (conDia(l) ? 1 : 4);
  const abs = v => v < 0n ? -v : v, sug = [];
  // Un procesador que liquida por lotes no se parea cobro por cobro: sus sugerencias son las de lote (más abajo). Sólo cuentan
  // los cobros procesados (18/11/2026: ventas históricas de septiembre con fecha de liquidación de Fudo apagaban las sugerencias
  // de Pago24).
  const { rows: [{ por_lotes: porLotes }] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM fin.lote WHERE procesador_id = $1) OR EXISTS (
              SELECT 1 FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
               WHERE mp.procesador_id = $1 AND p.liquida_el IS NOT NULL AND p.cobro_id IS NOT NULL) AS por_lotes`, [pr.id]);
  if (porLotes) pagos.length = 0;
  for (const p of pagos) {
    const P = centavos(p.importe), ls = lineas.filter(l => enVentana(l, p) && centavos(l.importe) < P);
    let mejor = null;
    const probar = grupo => {
      if (grupo.reduce((s, l) => s + centavos(l.importe), 0n) !== P) return;
      const lejos = Math.max(...grupo.map(l => dias(l, p)));
      if (!mejor || lejos < mejor.lejos || (lejos === mejor.lejos && grupo.length < mejor.lineas.length)) mejor = { lejos, lineas: grupo };
    };
    for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
      probar([ls[i], ls[j]]);
      if (ls.length <= 40) for (let k = j + 1; k < ls.length; k++) probar([ls[i], ls[j], ls[k]]);
    }
    if (mejor) sug.push({ tipo: 'division', pago: p, lineas: mejor.lineas.map(l => l.id) });
  }
  // Depósitos de procesadores que liquidan por lotes y que no coinciden exacto con sus lotes (lo exacto lo hace la
  // automática): el lote del día más un cobro pendiente sin neto informado (Fudo no informa el neto de algunos) que
  // explica la diferencia con un costo de hasta el 15%; si no, el lote con la diferencia, a confirmar con su motivo.
  // Los lotes de todos los procesadores que depositan en la cuenta, como la automática (14/11/2026: el pago de PedidosYa a
  // BRUBANK llegó con 6 centavos de diferencia y no se proponía, porque sólo se miraban los lotes de Fudo).
  const { rows: lotesAb } = await pool.query(
    `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.neto::text, l.pagos FROM fin.lote l
      WHERE l.procesador_id IN (SELECT x.id FROM fin.procesador x WHERE x.cuenta_acredita_id = $1::uuid) AND l.movimiento_id IS NULL
      ORDER BY l.fecha`, [cuenta]);
  if (lotesAb.length) {
    const { rows: sinNeto } = await pool.query(
      `SELECT p.id, p.importe::text, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo, m.nombre AS medio
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
         JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
        WHERE mp.procesador_id = $1 AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
          AND p.lote_id IS NULL AND p.neto IS NULL ORDER BY t.dia`, [pr.id]);
    // Cada depósito con cada lote de su ventana: lo que explica un cobro sin neto, o una diferencia razonable (hasta el
    // 15% del lote o $5.000). Después, cada lote y cada cobro se proponen una sola vez, primero los pares que mejor
    // se explican (un cobro antes que una diferencia; la diferencia más chica).
    // Un cobro con neto informado que Fudo liquidó antes de la fecha que había informado (18/11/2026: un crédito del 07/11
    // informado para el 25/11 llegó el 17/11 con el lote del día): se propone si su neto explica exacto la diferencia.
    const { rows: adelantados } = await pool.query(
      `SELECT p.id, p.importe::text, p.neto::text, to_char(p.liquida_el, 'YYYY-MM-DD') AS liquida_el, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.id_externo,
              m.nombre AS medio, mp.tipo_operacion
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
         JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
        WHERE mp.procesador_id = $1 AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
          AND p.lote_id IS NULL AND p.neto IS NOT NULL AND p.liquida_el IS NOT NULL ORDER BY t.dia`, [pr.id]);
    // Los lotes de un mismo día se proponen también juntos (18/11/2026: dos sincronizaciones armaron dos lotes del 16/11 y el
    // banco los depositó en una sola transferencia, con un cobro sin neto encima).
    const porDia = new Map();
    for (const x of lotesAb) porDia.set(x.fecha, [...(porDia.get(x.fecha) || []), x]);
    const conjuntos = [...lotesAb.map(x => [x]), ...[...porDia.values()].filter(xs => xs.length > 1)];
    const cand = [];
    for (const l of lineas) {
      const dias = x => (Date.parse(l.fecha) - Date.parse(x.fecha)) / 864e5, L = centavos(l.importe);
      for (const ls of conjuntos.filter(xs => dias(xs[0]) >= -1 && dias(xs[0]) <= 5)) {
        const N = ls.reduce((t, x) => t + centavos(x.neto), 0n), D = L - N, absD = D < 0n ? -D : D, d = Math.abs(dias(ls[0]));
        if (D === 0n) continue;
        const cobros = D > 0n ? sinNeto.filter(p => (Date.parse(l.fecha) - Date.parse(p.dia)) / 864e5 >= 0 && centavos(p.importe) >= D && D * 100n >= centavos(p.importe) * 85n) : [];
        for (const p of cobros) cand.push({ orden: 0, peso: Number(centavos(p.importe) - D), dias: d, l, ls, p, D });
        for (const p of adelantados.filter(p => centavos(p.neto) === D && p.liquida_el > l.fecha && p.dia <= l.fecha))
          cand.push({ orden: 0, peso: -1, dias: d, l, ls, p, D, adelantado: true });
        if (absD * 100n <= N * 15n || absD <= 500000n) cand.push({ orden: 1, peso: Number(absD), dias: d, l, ls, D });
      }
    }
    cand.sort((a, b) => a.orden - b.orden || a.peso - b.peso || a.dias - b.dias);
    const usL = new Set(), usLote = new Set(), usP = new Set();
    for (const x of cand) {
      if (usL.has(x.l.id) || x.ls.some(y => usLote.has(y.id)) || (x.p && usP.has(x.p.id))) continue;
      usL.add(x.l.id); x.ls.forEach(y => usLote.add(y.id)); if (x.p) usP.add(x.p.id);
      sug.push(x.p ? { tipo: 'lote_cobro', lineas: [x.l.id], lotes: x.ls, pago: x.p, neto_pago: deCentavos(x.D), ...(x.adelantado ? { adelantado: true } : {}) }
                   : { tipo: 'lote_diferencia', lineas: [x.l.id], lotes: x.ls, diferencia: deCentavos(x.D) });
    }
  }
  // Un cobro que se dio por perdido ("No va a llegar") y llegó después (pedido de Fer, 18/11/2026: en MERCADO PAGO SORELLE, QR
  // pagados con tarjeta de crédito que Mercado Pago liberó a los 10 días). Mismo importe exacto, del día de la venta ("venta del"
  // o el anterior) o, si la línea no lo dice, hasta 14 días después. Al confirmar se deshace la pérdida y se acredita.
  {
    const ya = new Set(sug.flatMap(x => x.lineas)), usadosP = new Set();
    const { rows: perdidos } = await pool.query(PERDIDO_SQL, [cuenta]);
    for (const l of lineas.filter(l => !ya.has(l.id))) {
      const ok = p => { const d = dias(l, p); return d >= 0 && d <= (conDia(l) ? 1 : 14); };
      const p = perdidos.filter(p => !usadosP.has(p.id) && centavos(p.importe) === centavos(l.importe) && ok(p)).sort((a, b) => dias(l, a) - dias(l, b))[0];
      if (p) { usadosP.add(p.id); sug.push({ tipo: 'perdido', pago: p, lineas: [l.id] }); }
    }
  }
  // Un cobro de otro procesador por importe exacto y fecha (antes que las diferencias: coincide exacto). Cada línea con el
  // cobro más cercano en días, y cada cobro una sola vez.
  {
    const ya = new Set(sug.flatMap(x => x.lineas)), usadosF = new Set();
    const { rows: otrosF } = await pool.query(OTRO_POR_FECHA_SQL, [cuenta]);
    for (const l of lineas.filter(l => !ya.has(l.id))) {
      // Uno de esta cuenta dentro de la ventana normal ya lo propone el pareo de siempre.
      const p = otrosF.filter(p => !usadosF.has(p.id) && centavos(p.importe) === centavos(l.importe) && distanciaPorFecha(l, p) !== null
                                   && !(p.propio && enVentana(l, p)))
        .sort((a, b) => distanciaPorFecha(l, a) - distanciaPorFecha(l, b))[0];
      if (p) { usadosF.add(p.id); sug.push({ tipo: 'otro_por_fecha', pago: p, lineas: [l.id] }); }
    }
  }
  // Lo que sigue sin sugerencia: un cobro de la venta cargado con otro procesador, por el mismo importe.
  const conSug = new Set(sug.flatMap(x => x.lineas));
  const { rows: otros } = await pool.query(OTRO_PROCESADOR_SQL, [pr.id]);
  const usados = new Set(sug.filter(x => x.tipo === 'otro_por_fecha').map(x => x.pago.id));
  for (const l of lineas.filter(l => !conSug.has(l.id))) {
    const p = otros.filter(p => !usados.has(p.id) && centavos(p.importe) === centavos(l.importe) && enVentana(l, p)).sort((a, b) => dias(l, a) - dias(l, b))[0];
    if (p) { usados.add(p.id); sug.push({ tipo: 'otro_procesador', pago: p, lineas: [l.id] }); }
  }
  // Y lo que todavía queda: un pago de la misma filial cargado como efectivo, mismo importe, del día de la venta o el anterior.
  const conSug2 = new Set(sug.flatMap(x => x.lineas));
  const { rows: efectivo } = await pool.query(EN_EFECTIVO_SQL, [cuenta]);
  const diasV = (l, p) => (Date.parse(diaVentaDe(l)) - Date.parse(p.dia)) / 864e5;
  // Una liquidación de tarjeta de Pago24 ("Liquidacion Pago Cliente") llega en el día (débito) o dos días hábiles después de la
  // venta (crédito) (18/11/2026: dos créditos del sábado 15/11 llegaron el martes 17/11 y se proponían ventas del 17/11): hasta
  // tres días hábiles antes, primero la de dos días hábiles. Lo demás, del día de la venta o el anterior.
  const tarjetaP24 = l => /^Liquidacion Pago Cliente/i.test(String(l.concepto));
  const orden = (l, p) => tarjetaP24(l) ? [0, 1, 2, 3].indexOf(Math.abs(diasHabiles(p.dia, l.fecha) - 2)) * 10 + diasV(l, p) : diasV(l, p);
  const enRango = (l, p) => diasV(l, p) >= 0 && (tarjetaP24(l) ? diasHabiles(p.dia, l.fecha) <= 3 : diasV(l, p) <= 1);
  for (const l of lineas.filter(l => !conSug2.has(l.id))) {
    const p = efectivo.filter(p => !usados.has(p.id) && centavos(p.importe) === centavos(l.importe) && enRango(l, p))
      .sort((a, b) => orden(l, a) - orden(l, b))[0];
    if (p) { usados.add(p.id); sug.push({ tipo: 'en_efectivo', pago: p, lineas: [l.id] }); }
  }
  // Al final, un cobro de su procesador con otro importe (hasta el 10% o $5.000): después de lo que coincide exacto (18/11/2026: una
  // liquidación de tarjeta de $40.000 se proponía como un cobro por transferencia de $43.000 y no como la venta de $40.000 en efectivo).
  const enDivision = new Set(sug.flatMap(x => x.lineas));
  for (const l of lineas) {
    if (enDivision.has(l.id)) continue;
    const L = centavos(l.importe);
    const p = pagos.filter(p => enVentana(l, p) && L !== centavos(p.importe) && abs(L - centavos(p.importe)) <= TOLERANCIA(centavos(p.importe)))
      .sort((a, b) => Number(abs(L - centavos(a.importe)) - abs(L - centavos(b.importe))) || dias(l, a) - dias(l, b))[0];
    if (p) sug.push({ tipo: 'diferencia', pago: p, lineas: [l.id], diferencia: deCentavos(L - centavos(p.importe)) });
  }
  return sug;
}

// Confirmar un pareo sugerido (o armado a mano): el cobro sale entero de "a acreditar" y entra a la cuenta real lo
// que llegó, una pata por línea, cada una conciliada con la suya. Con diferencia, las patas no son iguales: la
// diferencia (con su motivo) queda en el concepto.
r.post('/fin/conciliacion/acreditar', h(async (req, res) => {
  const b = req.body, pagoId = texto(b.ticket_pago_id, { campo: 'el cobro', requerido: true });
  const ids = (Array.isArray(b.linea_ids) ? b.linea_ids : []).map(x => numero(x, { campo: 'la línea', requerido: true }));
  if (!ids.length || ids.length > 5) throw new ErrorUsuario('Elegí entre una y cinco líneas del extracto.');
  const motivo = texto(b.motivo);
  await enTransaccion(async c => {
    const { rows: ls } = await c.query(
      `SELECT l.id, l.cuenta_id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.concepto, l.compensa_a, l.descartada,
              EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada
         FROM fin.extracto_linea l WHERE l.id = ANY($1::bigint[]) ORDER BY l.fecha, l.id FOR UPDATE`, [ids]);
    if (ls.length !== new Set(ids).size) throw new ErrorUsuario('Alguna de las líneas no existe.');
    const cuenta = ls[0].cuenta_id;
    if (ls.some(l => l.cuenta_id !== cuenta)) throw new ErrorUsuario('Las líneas son de cuentas distintas.');
    if (ls.some(l => l.conciliada || l.compensa_a)) throw new ErrorUsuario('Alguna de las líneas ya está conciliada.');
    if (ls.some(l => l.descartada)) throw new ErrorUsuario('Alguna de las líneas está descartada: volvela a pendiente primero.');
    if (ls.some(l => l.importe.startsWith('-'))) throw new ErrorUsuario('Sólo se acreditan ingresos.');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['conciliar:' + cuenta]);
    // Pareo manual con un cobro cargado con otro medio (Fer, 04/12/2026): primero se le cambia el medio por uno del mismo sistema de
    // venta que cobra con un procesador de esta cuenta (del mismo tipo de operación si hay, si no transferencia, si no cualquiera).
    let cambio = null;
    if (b.cambiar_medio === true && b.manual === true) {
      const { rows: [nm] } = await c.query(
        `SELECT m2.id, pr.nombre AS procesador FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
           JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
           JOIN pos.medio m2 ON m2.integracion_id = t.integracion_id AND m2.cuenta_id IS NOT NULL
           JOIN fin.medio_pago mp2 ON mp2.id = m2.medio_pago_id JOIN fin.procesador pr ON pr.id = mp2.procesador_id
          WHERE p.id = $2::uuid AND mp2.procesador_id IN ${PROCS_CUENTA} AND mp.procesador_id NOT IN ${PROCS_CUENTA}
          ORDER BY mp2.tipo_operacion = mp.tipo_operacion DESC, mp2.tipo_operacion = 'transferencia' DESC, m2.nombre LIMIT 1`, [cuenta, pagoId]);
      if (!nm) throw new ErrorUsuario('El sistema de venta de esa venta no tiene un medio que cobre con un procesador de esta cuenta.');
      cambio = await cambiarMedio(c, pagoId, nm.id, motivo || `entró por ${nm.procesador}`);
    }
    // El procesador: el del cobro si deposita en esta cuenta (una cuenta puede recibir de varios: BRUBANK, Fudo Pagos y la
    // transferencia directa); si no, el principal de la cuenta (cobro cargado con otro procesador o como efectivo).
    const { rows: [pr] } = await c.query(
      `SELECT x.id, x.nombre FROM fin.procesador x WHERE x.id IN ${PROCS_CUENTA}
        ORDER BY x.cuenta_acredita_id IS DISTINCT FROM $1::uuid, x.id = (SELECT mp.procesador_id FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                          WHERE p.id = $2::uuid) DESC NULLS LAST, x.marca = 'transferencia', x.nombre LIMIT 1`, [cuenta, pagoId]);
    if (!pr) throw new ErrorUsuario('La cuenta no es la de un procesador.');
    // Un cobro cargado con otro procesador sólo si la venta tiene anulado un pago de éste por el mismo importe.
    const porFecha = b.otro_procesador === 'fecha', otro = b.otro_procesador === true || porFecha, efectivo = b.en_efectivo === true;
    // Un cobro dado por perdido que llegó: se deshace la pérdida y sigue como un cobro pendiente, por el mismo importe.
    const perdido = b.perdido === true && !otro && !efectivo;
    if (perdido) {
      const { rows: [x] } = await c.query(`SELECT * FROM (${PERDIDO_SQL}) x WHERE x.id = $2::uuid`, [cuenta, pagoId]);
      if (!x) throw new ErrorUsuario('Ese cobro no figura como perdido en un procesador de esta cuenta.');
      if (ls.length > 1 || centavos(ls[0].importe) !== centavos(x.importe)) throw new ErrorUsuario('Un cobro dado por perdido se acredita sólo por el mismo importe.');
      await deshacerResuelto(c, pagoId);
    }
    const { rows: [p] } = porFecha
      ? await c.query(`SELECT * FROM (${OTRO_POR_FECHA_SQL}) x WHERE x.id = $2::uuid`, [cuenta, pagoId])
      : otro ? await c.query(`SELECT * FROM (${OTRO_PROCESADOR_SQL}) x WHERE x.id = $2::uuid`, [pr.id, pagoId])
      : efectivo ? await c.query(`SELECT * FROM (${EN_EFECTIVO_SQL}) x WHERE x.id = $2::uuid`, [cuenta, pagoId])
      : await c.query(
        `SELECT p.id, p.importe::text, t.id_externo, to_char(t.dia, 'YYYY-MM-DD') AS dia, m.cuenta_id
           FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
           JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
          WHERE p.id = $2::uuid AND mp.procesador_id IN ${PROCS_CUENTA} AND NOT p.anulado AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
          FOR UPDATE OF p`, [cuenta, pagoId]);
    if (!p) throw new ErrorUsuario('Ese cobro no está pendiente de acreditar con este procesador (o sus cobros no se procesaron).');
    if (porFecha && distanciaPorFecha(ls[0], p) === null)
      throw new ErrorUsuario(`La venta #${p.id_externo} es del ${p.dia} y el cobro del extracto es de ${diaVentaDe(ls[0]) === ls[0].fecha ? 'una fecha que no corresponde' : 'una venta del ' + diaVentaDe(ls[0])}: no pueden ser la misma.`);
    if (otro || efectivo) await c.query('SELECT 1 FROM pos.ticket_pago WHERE id = $1 FOR UPDATE', [p.id]);
    if ((otro || efectivo) && (ls.length > 1 || centavos(ls[0].importe) !== centavos(p.importe)))
      throw new ErrorUsuario(`Un cobro cargado ${otro ? 'con otro procesador' : 'como efectivo'} se acredita sólo por el mismo importe.`);
    const P = centavos(p.importe), L = ls.reduce((s, l) => s + centavos(l.importe), 0n), D = L - P;
    // Pareo manual (pedido de Fer, 08/11/2026): quien concilia elige el cobro; cualquier diferencia, con su motivo.
    const manual = b.manual === true && !otro && !efectivo;
    if (ls.length > 1 && D !== 0n) throw new ErrorUsuario(`Las líneas suman ${deCentavos(L)} y el cobro es de ${p.importe}: en partes, tienen que sumar exacto.`);
    if (D !== 0n) {
      if (!manual && (D < 0n ? -D : D) > TOLERANCIA(P)) throw new ErrorUsuario('La diferencia es demasiado grande para parearlos: registrá la línea como movimiento.');
      if (!motivo) throw new ErrorUsuario('Indicá el motivo de la diferencia.');
    }
    const concepto = `Acreditación ${pr.nombre} · venta ${p.id_externo} del ${p.dia}` + (otro && !p.propio ? ` · cargada en el sistema de venta con ${p.procesador_cargado}` : '')
      + (porFecha ? ' · por importe y fecha' : '')
      + (efectivo ? ' · cargada en el sistema de venta como efectivo' : '')
      + (perdido ? ' · se había dado por perdido' : '')
      + (cambio ? ` · cargada en el sistema de venta con otro medio, pasó a ${cambio.medio}` : '')
      + (ls.length > 1 ? ` · en ${ls.length} partes` : '')
      + (D !== 0n ? ` · diferencia ${deCentavos(D)}: ${motivo}` : '');
    const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
    await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6)`,
      [ls[0].fecha, p.cuenta_id, p.importe, concepto, tr, p.id]);
    for (const l of ls) {
      const { rows: [ent] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6) RETURNING id`,
        [l.fecha, cuenta, l.importe, concepto, tr, p.id]);
      await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [l.id, ent.id]);
    }
    await c.query('UPDATE pos.ticket_pago SET acreditado_linea_id = $1 WHERE id = $2', [ls[0].id, p.id]);
  });
  res.status(201).json({ ok: true });
}));

// Un cobro que no va a llegar por su procesador (pedido de Fer, 08/11/2026): se cobró en efectivo y quedó mal cargado en el
// sistema de venta (pasa de "a acreditar" al efectivo a rendir del punto de venta), o no llega (egreso de "a acreditar", con su
// motivo, a Diferencias). Se deshace anulando el movimiento.
// Los ingresos del extracto de una cuenta que todavía no están conciliados: para parear a mano un cobro desde el tablero de
// tesorería (pedido de Fer, 08/11/2026), sin calcular todo lo que arma la conciliación.
r.get('/fin/conciliacion/ingresos-libres', h(async (req, res) => {
  const cuenta = texto(req.query.cuenta, { campo: 'la cuenta', requerido: true });
  const { rows } = await pool.query(
    `SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.concepto, l.referencia, l.importe::text FROM fin.extracto_linea l
      WHERE l.cuenta_id = $1::uuid AND l.importe > 0 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin.extracto_linea c WHERE c.compensa_a = l.id)
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)
      ORDER BY l.fecha, l.id`, [cuenta]);
  res.json({ ok: true, lineas: rows });
}));
// Cambiar el medio de pago de un cobro procesado que no llegó (pedido de Fer, 08/11/2026: casi siempre es un medio mal cargado
// en el sistema de venta). El nuevo es otro medio del mismo sistema de venta (con su medio de pago y su cuenta): la plata pasa
// de la cuenta del medio anterior a la del nuevo en el día de la venta, y desde ahí el cobro espera el extracto del procesador
// nuevo (o, si es efectivo, queda como efectivo a rendir de ese día). Se cambia una sola vez desde el medio original.
r.get('/fin/conciliacion/medios-para/:pago', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT m.id, m.nombre, mp.tipo_operacion, pr.nombre AS procesador, pr.marca
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.integracion_id = t.integracion_id
       JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
      WHERE p.id = $1::uuid AND m.id <> p.medio_id AND m.cuenta_id IS NOT NULL
      ORDER BY mp.tipo_operacion = 'efectivo' DESC, pr.nombre NULLS FIRST, m.nombre`, [req.params.pago]);
  res.json({ ok: true, medios: rows });
}));
// Cambiar el medio de un cobro ya procesado (lo usan la ruta de abajo y el pareo manual con un cobro de otro procesador).
async function cambiarMedio(c, pagoId, medioId, motivo) {
  const { rows: [p] } = await c.query(
    `SELECT p.id, p.importe::text, p.medio_id, p.medio_original_id, t.id_externo, to_char(t.dia, 'YYYY-MM-DD') AS dia, t.integracion_id,
            m.cuenta_id, m.nombre AS medio, i.sistema
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
       JOIN pos.medio m ON m.id = p.medio_id
      WHERE p.id = $1::uuid AND NOT p.anulado AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
        AND p.lote_id IS NULL
      FOR UPDATE OF p`, [pagoId]);
  if (!p) throw new ErrorUsuario('Ese cobro no está pendiente de acreditar (o sus cobros no se procesaron).');
  if (p.sistema === 'pedidosya') throw new ErrorUsuario('Los cobros de PedidosYa no cambian de medio: los liquida PedidosYa.');
  if (p.medio_original_id) throw new ErrorUsuario('A ese cobro ya se le cambió el medio: deshacé el cambio primero.');
  const { rows: [n] } = await c.query(
    `SELECT m.id, m.nombre, m.cuenta_id, mp.tipo_operacion FROM pos.medio m JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
      WHERE m.id = $1::uuid AND m.integracion_id = $2`, [medioId, p.integracion_id]);
  if (!n) throw new ErrorUsuario('Ese medio no es del sistema de venta de la venta.');
  if (!n.cuenta_id) throw new ErrorUsuario(`El medio ${n.nombre} no tiene cuenta: asignale el medio de pago en la ficha de la sede.`);
  if (n.id === p.medio_id) throw new ErrorUsuario('Es el mismo medio.');
  if (n.cuenta_id === p.cuenta_id) throw new ErrorUsuario('Los dos medios van a la misma cuenta: no hay nada que mover.');
  const concepto = `Venta ${p.id_externo} del ${p.dia}: cargada con ${p.medio}, se cobró con ${n.nombre} · ${motivo}`;
  const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
  const { rows: [{ id: mov }] } = await c.query(
    `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6) RETURNING id`,
    [p.dia, p.cuenta_id, p.importe, concepto, tr, p.id]);
  await c.query(
    `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6)`,
    [p.dia, n.cuenta_id, p.importe, concepto, tr, p.id]);
  await c.query('UPDATE pos.ticket_pago SET medio_original_id = medio_id, medio_id = $1, medio_cambio_mov_id = $2, liquida_el = NULL, neto = NULL WHERE id = $3',
    [n.id, mov, p.id]);
  return { venta: p.id_externo, medio: n.nombre };
}
r.post('/fin/conciliacion/cambiar-medio', h(async (req, res) => {
  const b = req.body, pagoId = texto(b.ticket_pago_id, { campo: 'el cobro', requerido: true });
  const medioId = texto(b.medio_id, { campo: 'el medio de pago', requerido: true });
  const motivo = texto(b.motivo);
  if (!motivo) throw new ErrorUsuario('Indicá el motivo.');
  const out = await enTransaccion(c => cambiarMedio(c, pagoId, medioId, motivo));
  res.status(201).json({ ok: true, ...out });
}));
r.delete('/fin/conciliacion/cambiar-medio/:pago', h(async (req, res) => {
  await enTransaccion(async c => {
    const { rows: [p] } = await c.query(
      `SELECT p.id, p.medio_original_id, p.medio_cambio_mov_id AS mov, m.transferencia_id, p.acreditado_linea_id, p.resuelto_movimiento_id, p.lote_id
         FROM pos.ticket_pago p JOIN fin.movimiento_tes m ON m.id = p.medio_cambio_mov_id WHERE p.id = $1::uuid FOR UPDATE OF p`, [req.params.pago]);
    if (!p) throw new ErrorUsuario('A ese cobro no se le cambió el medio.');
    if (p.acreditado_linea_id || p.resuelto_movimiento_id || p.lote_id)
      throw new ErrorUsuario('El cobro ya se acreditó o se resolvió con el medio nuevo: deshacé eso primero en Conciliación.');
    const { rows: patas } = await c.query(
      `SELECT * FROM fin.movimiento_tes x WHERE x.transferencia_id = $1::uuid AND x.tipo <> 'anulacion'
          AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)`, [p.transferencia_id]);
    for (const x of patas)
      await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a) VALUES ($1,$2,'anulacion',$3,$4,$5,$6,$7)`,
        [x.fecha, x.cuenta_id, x.salida, x.entrada, 'Anula (se deshizo el cambio de medio): ' + x.concepto, x.transferencia_id, x.id]);
    await c.query('UPDATE pos.ticket_pago SET medio_id = medio_original_id, medio_original_id = NULL, medio_cambio_mov_id = NULL WHERE id = $1', [p.id]);
  });
  res.json({ ok: true });
}));
r.post('/fin/conciliacion/cobro-resuelto', h(async (req, res) => {
  const b = req.body, pagoId = texto(b.ticket_pago_id, { campo: 'el cobro', requerido: true });
  const como = b.como === 'efectivo' ? 'efectivo' : b.como === 'no_llega' ? 'no_llega' : null;
  if (!como) throw new ErrorUsuario('Elegí si se cobró en efectivo o no va a llegar.');
  const motivo = texto(b.motivo);
  if (!motivo) throw new ErrorUsuario('Indicá el motivo.');
  await enTransaccion(async c => {
    const { rows: [p] } = await c.query(
      `SELECT p.id, p.importe::text, t.id_externo, to_char(t.dia, 'YYYY-MM-DD') AS dia, m.cuenta_id, pr.nombre AS procesador,
              i.cuenta_efectivo_id, i.nombre AS punto_venta
         FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.integracion i ON i.id = t.integracion_id
         JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
        WHERE p.id = $1::uuid AND NOT p.anulado AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL
          AND p.lote_id IS NULL
        FOR UPDATE OF p`, [pagoId]);
    if (!p) throw new ErrorUsuario('Ese cobro no está pendiente de acreditar (o sus cobros no se procesaron).');
    let mov;
    if (como === 'efectivo') {
      if (!p.cuenta_efectivo_id) throw new ErrorUsuario(`${p.punto_venta} no tiene cuenta de efectivo.`);
      const concepto = `Cobro de la venta ${p.id_externo} del ${p.dia}: cargado con ${p.procesador}, se cobró en efectivo · ${motivo}`;
      const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
      ({ rows: [{ id: mov }] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6) RETURNING id`,
        [p.dia, p.cuenta_id, p.importe, concepto, tr, p.id]));
      await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id, ticket_pago_id) VALUES ($1,$2,'transferencia',$3,$4,$5,$6)`,
        [p.dia, p.cuenta_efectivo_id, p.importe, concepto, tr, p.id]);
    } else {
      ({ rows: [{ id: mov }] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, gasto, ticket_pago_id) VALUES ($1,$2,'egreso',$3,$4,'otro',$5) RETURNING id`,
        [p.dia, p.cuenta_id, p.importe, `Cobro que no llega · ${p.procesador} · venta ${p.id_externo} del ${p.dia}: ${motivo}`, p.id]));
      // En el estado de resultados, a Diferencias (como una acreditación con diferencia), en el día de la venta.
      await c.query(`INSERT INTO fin.clasificacion (movimiento_id, rubro_id) SELECT $1, id FROM fin.rubro WHERE clave = 'dif_acreditacion'`, [mov]);
    }
    await c.query('UPDATE pos.ticket_pago SET resuelto_movimiento_id = $1, resuelto_como = $2 WHERE id = $3', [mov, como, p.id]);
  });
  res.status(201).json({ ok: true });
}));
// "Se pagó con tarjeta" (pedido de Fer, 02/12/2026): un QR, online u "otro" de Mercado Pago que no llegó al día siguiente se confirma
// como pagado con una tarjeta de crédito desde la app; Mercado Pago lo libera a plazo y recién a los 12 días vuelve a revisarse.
r.post('/fin/conciliacion/a-plazo', h(async (req, res) => {
  const pago = texto(req.body.ticket_pago_id, { campo: 'el cobro', requerido: true });
  const { rowCount } = await pool.query(
    `UPDATE pos.ticket_pago p SET a_plazo_en = now(), a_plazo_por = org.usuario_actual()
       FROM pos.medio m, fin.medio_pago mp, fin.procesador pr
      WHERE p.id = $1::uuid AND m.id = p.medio_id AND mp.id = m.medio_pago_id AND pr.id = mp.procesador_id
        AND pr.marca = 'mercadopago' AND mp.tipo_operacion = ANY($2::text[]) AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL`,
    [pago, CONFIRMAR_PLAZO_MP]);
  if (!rowCount) throw new ErrorUsuario('Sólo se confirma así un cobro pendiente de Mercado Pago con QR, online o sin nombre.');
  res.json({ ok: true });
}));
r.delete('/fin/conciliacion/a-plazo/:pago', h(async (req, res) => {
  await pool.query('UPDATE pos.ticket_pago SET a_plazo_en = NULL, a_plazo_por = NULL WHERE id = $1::uuid AND acreditado_linea_id IS NULL', [req.params.pago]);
  res.json({ ok: true });
}));

r.delete('/fin/conciliacion/cobro-resuelto/:pago', h(async (req, res) => {
  await enTransaccion(c => deshacerResuelto(c, req.params.pago));
  res.json({ ok: true });
}));


// Confirmar un depósito contra sus lotes: la suma de los lotes, más un cobro sin neto informado (se arma su lote con
// el neto que explica el depósito) o más la diferencia con su motivo (queda como ingreso o egreso de la cuenta).
r.post('/fin/conciliacion/lote', h(async (req, res) => {
  const b = req.body, linea = numero(b.linea_id, { campo: 'la línea', requerido: true });
  const loteIds = (Array.isArray(b.lote_ids) ? b.lote_ids : []).map(String);
  if (!loteIds.length) throw new ErrorUsuario('Elegí el lote.');
  const pagoId = texto(b.ticket_pago_id), motivo = texto(b.motivo);
  await enTransaccion(async c => {
    const { rows: [l] } = await c.query(
      `SELECT l.id, l.cuenta_id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.importe::text, l.compensa_a, l.descartada,
              EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id) AS conciliada FROM fin.extracto_linea l WHERE l.id = $1 FOR UPDATE`, [linea]);
    if (!l) throw new ErrorUsuario('No existe esa línea del extracto.');
    if (l.conciliada || l.compensa_a) throw new ErrorUsuario('La línea ya está conciliada.');
    if (l.descartada) throw new ErrorUsuario('La línea está descartada: volvela a pendiente primero.');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['conciliar:' + l.cuenta_id]);
    const { rows: [pr] } = await c.query(`SELECT id, nombre FROM fin.procesador WHERE cuenta_acredita_id = $1 ORDER BY marca = 'transferencia', nombre LIMIT 1`, [l.cuenta_id]);
    if (!pr) throw new ErrorUsuario('La cuenta no es la de un procesador.');
    const { rows: lotes } = await c.query(
      // Lotes de cualquier procesador que deposita en la cuenta (Fudo Pagos y las liquidaciones de PedidosYa en BRUBANK).
      `SELECT l.id, l.neto::text, x.nombre AS procesador FROM fin.lote l JOIN fin.procesador x ON x.id = l.procesador_id
        WHERE l.id = ANY($1::uuid[]) AND x.cuenta_acredita_id = $2 AND l.movimiento_id IS NULL FOR UPDATE OF l`, [loteIds, l.cuenta_id]);
    if (lotes.length !== loteIds.length) throw new ErrorUsuario('Algún lote ya está confirmado o no es de este procesador.');
    const movs = [];
    for (const x of lotes) movs.push(await asentarLote(c, x.id, l.fecha));
    const D = centavos(l.importe) - lotes.reduce((s, x) => s + centavos(x.neto), 0n);
    if (pagoId) {
      const { rows: [p] } = await c.query(
        `SELECT p.id, p.importe::text, t.id_externo, m.cuenta_id FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
           JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
          WHERE p.id = $1::uuid AND mp.procesador_id = $2 AND NOT p.anulado AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND p.lote_id IS NULL
          FOR UPDATE OF p`, [pagoId, pr.id]);
      if (!p) throw new ErrorUsuario('Ese cobro no está pendiente de acreditar con este procesador.');
      if (D <= 0n || D > centavos(p.importe)) throw new ErrorUsuario('El cobro no explica la diferencia del depósito.');
      const concepto = `Lote ${pr.nombre} del ${l.fecha} · cobro de la venta ${p.id_externo} (neto según el depósito)`;
      const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
      await c.query(`INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id) VALUES ($1,$2,'transferencia',$3,$4,$5)`,
        [l.fecha, p.cuenta_id, deCentavos(D), concepto, tr]);
      const { rows: [ent] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id) VALUES ($1,$2,'transferencia',$3,$4,$5) RETURNING id`,
        [l.fecha, l.cuenta_id, deCentavos(D), concepto, tr]);
      const costo = centavos(p.importe) - D;
      const { rows: [cm] } = costo > 0n ? await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, gasto) VALUES ($1,$2,'egreso',$3,$4,'comision') RETURNING id`,
        [l.fecha, p.cuenta_id, deCentavos(costo), `Cargos ${pr.nombre} · cobro de la venta ${p.id_externo}`]) : { rows: [{}] };
      const { rows: [nl] } = await c.query(
        `INSERT INTO fin.lote (procesador_id, fecha, pagos, bruto, neto, movimiento_id, costo_movimiento_id, desde_linea_id) VALUES ($1,$2,1,$3,$4,$5,$6,$7) RETURNING id`,
        [pr.id, l.fecha, p.importe, deCentavos(D), ent.id, cm.id || null, l.id]);
      await c.query('UPDATE pos.ticket_pago SET lote_id = $1, neto = $2, liquida_el = $3 WHERE id = $4', [nl.id, deCentavos(D), l.fecha, p.id]);
      movs.push(ent.id);
    } else if (D !== 0n) {
      if (!motivo) throw new ErrorUsuario('Indicá el motivo de la diferencia.');
      const neg = D < 0n, abs = neg ? -D : D;
      const { rows: [dm] } = await c.query(
        `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, gasto) VALUES ($1,$2,$3,$4,$5,$6,'otro') RETURNING id`,
        [l.fecha, l.cuenta_id, neg ? 'egreso' : 'ingreso', neg ? 0 : deCentavos(abs), neg ? deCentavos(abs) : 0, `Diferencia con el lote de ${lotes[0].procesador}: ${motivo}`]);
      movs.push(dm.id);
    }
    for (const m of movs) await c.query('INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES ($1,$2)', [l.id, m]);
  });
  res.status(201).json({ ok: true });
}));

// Resumen de la cuenta de un procesador: saldo contra el extracto, lo vendido que falta acreditar (por día) y el
// costo real de cada tipo de operación (lo acreditado contra sus cargos e impuestos).
async function resumenProcesador(cuenta) {
  const { rows: [pr] } = await pool.query(
    `SELECT p.id, p.nombre, p.cuenta_id AS cuenta_pendiente, cp.nombre AS cuenta_pendiente_nombre, sp.saldo::text AS saldo_pendiente,
            sc.saldo::text AS saldo_sistema
       FROM fin.procesador p JOIN fin.cuenta cp ON cp.id = p.cuenta_id JOIN fin.saldo_cuenta sp ON sp.cuenta_id = cp.id
       JOIN fin.saldo_cuenta sc ON sc.cuenta_id = p.cuenta_acredita_id
      WHERE p.cuenta_acredita_id = $1::uuid ORDER BY p.marca = 'transferencia', p.nombre LIMIT 1`, [cuenta]);
  if (!pr) return null;
  const { rows: pendLineas } = await pool.query(
    `SELECT l.concepto, l.referencia, l.importe::text FROM fin.extracto_linea l WHERE l.cuenta_id = $1 AND l.compensa_a IS NULL AND l.descartada IS NULL
        AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)`, [cuenta]);
  const porLado = { ingresos: 0, egresos: 0 };
  for (const l of pendLineas) porLado[ladoDe(l)]++;
  // Los cobros que el extracto ya debería traer y no trae (el mismo criterio que "Cobros que no aparecen en el extracto" de
  // /fin/conciliacion): también son algo para resolver en la conciliación de ingresos.
  const { rows: [cr] } = await pool.query(
    `SELECT COUNT(*)::int AS n
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
       JOIN fin.procesador pr ON pr.id = mp.procesador_id AND pr.id IN ${PROCS_CUENTA} AND pr.marca <> 'pedidosya'
      WHERE NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
        AND p.lote_id IS NULL
        AND COALESCE((SELECT x.cuenta_acredita_id FROM fin.operacion_portal op JOIN fin.procesador x ON x.id = op.procesador_id
                       WHERE op.ticket_pago_id = p.id), pr.cuenta_acredita_id) = $1::uuid
        AND COALESCE(p.liquida_el, (SELECT op.liquida_el FROM fin.operacion_portal op WHERE op.ticket_pago_id = p.id), t.dia) + CASE WHEN pr.marca = 'mercadopago' AND (mp.tipo_operacion = ANY($3::text[]) OR p.a_plazo_en IS NOT NULL) THEN $4::int
                                                 WHEN mp.tipo_operacion = ANY($2::text[]) THEN 1 ELSE 4 END
            <= (SELECT MAX(e.hasta) FROM fin.extracto e WHERE e.cuenta_id = $1::uuid)`, [cuenta, INMEDIATOS, A_PLAZO_MP, MARGEN_MP]);
  const [{ rows: [ext] }, { rows: pendientes }, { rows: costos }, { rows: [sinLinea] }] = await Promise.all([
    pool.query(`SELECT to_char(MAX(hasta), 'YYYY-MM-DD') AS hasta,
                       (SELECT saldo_final::text FROM fin.extracto WHERE cuenta_id = $1 AND saldo_final IS NOT NULL ORDER BY hasta DESC, importado_en DESC LIMIT 1) AS saldo_final,
                       (SELECT COUNT(*)::int FROM fin.extracto_linea l WHERE l.cuenta_id = $1 AND l.compensa_a IS NULL AND l.descartada IS NULL
                           AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS lineas_pendientes,
                       (SELECT COALESCE(SUM(l.importe), 0)::text FROM fin.extracto_linea l WHERE l.cuenta_id = $1 AND l.compensa_a IS NULL AND l.descartada IS NULL
                           AND NOT EXISTS (SELECT 1 FROM fin.conciliacion k WHERE k.linea_id = l.id)) AS importe_pendiente,
                       (SELECT COALESCE(SUM(l.importe), 0)::text FROM fin.extracto_linea l WHERE l.cuenta_id = $1 AND l.descartada IS NOT NULL) AS importe_descartado
                  FROM fin.extracto WHERE cuenta_id = $1`, [cuenta]),
    pool.query(`SELECT to_char(t.dia, 'YYYY-MM-DD') AS dia, mp.tipo_operacion, COUNT(*)::int AS pagos, SUM(p.importe)::text AS importe,
                       (current_date - t.dia)::int AS dias
                  FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
                  JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                 WHERE mp.procesador_id = $1 AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND (p.importe <> 0 OR p.costos IS NOT NULL)
                   AND p.liquida_el IS NULL AND p.lote_id IS NULL
                 GROUP BY t.dia, mp.tipo_operacion ORDER BY t.dia, mp.tipo_operacion`, [pr.id]),
    // Costo de cada cobro acreditado: los gastos conciliados de la misma operación del procesador (la de sus líneas
    // de acreditación), por el número de operación del extracto y no por el movimiento: así cuentan también los
    // cargos asentados antes de confirmar un pareo sugerido. El IVA de un cargo nombra al cargo, no a la operación.
    pool.query(`WITH acl AS (
                  SELECT DISTINCT e.ticket_pago_id AS pago, l.operacion FROM fin.movimiento_tes e
                    JOIN fin.conciliacion k ON k.movimiento_id = e.id JOIN fin.extracto_linea l ON l.id = k.linea_id
                   WHERE e.cuenta_id = $1 AND e.gasto IS NULL AND e.ticket_pago_id IS NOT NULL),
                ap AS (
                  SELECT p.id, p.importe, mp.tipo_operacion FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id
                    JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id WHERE p.id IN (SELECT pago FROM acl)),
                gl AS (
                  SELECT l.id, l.operacion, substring(l.concepto from '([0-9]{6,})') AS numero, m.gasto, m.salida, COALESCE(m.iva, 0) AS iva
                    FROM fin.conciliacion k JOIN fin.extracto_linea l ON l.id = k.linea_id JOIN fin.movimiento_tes m ON m.id = k.movimiento_id
                   WHERE l.cuenta_id = $1 AND m.gasto IS NOT NULL),
                gop AS (
                  SELECT gl.*, COALESCE((SELECT c.operacion FROM gl c WHERE gl.gasto = 'iva_credito' AND c.numero = gl.operacion AND c.gasto <> 'iva_credito' LIMIT 1), gl.operacion) AS op
                    FROM gl),
                g AS (
                  SELECT DISTINCT ON (gop.id) gop.id, ap.tipo_operacion, gop.gasto, gop.salida, gop.iva
                    FROM gop JOIN acl ON acl.operacion = gop.op JOIN ap ON ap.id = acl.pago)
                SELECT t.tipo_operacion, t.pagos, t.bruto::text,
                       COALESCE(SUM(g.salida) FILTER (WHERE g.gasto = 'comision'), 0)::text AS comision,
                       (COALESCE(SUM(g.iva) FILTER (WHERE g.gasto = 'comision'), 0) + COALESCE(SUM(g.salida) FILTER (WHERE g.gasto = 'iva_credito'), 0))::text AS iva,
                       COALESCE(SUM(g.salida) FILTER (WHERE g.gasto = 'imp_debitos_creditos'), 0)::text AS imp_debitos_creditos,
                       COALESCE(SUM(g.salida) FILTER (WHERE g.gasto = 'retencion'), 0)::text AS retencion,
                       COALESCE(SUM(g.salida), 0)::text AS costo,
                       round(COALESCE(SUM(g.salida), 0) / NULLIF(t.bruto, 0) * 100, 2)::text AS costo_pct
                  FROM (SELECT tipo_operacion, COUNT(*)::int AS pagos, SUM(importe) AS bruto FROM ap GROUP BY tipo_operacion) t
                  LEFT JOIN g ON g.tipo_operacion = t.tipo_operacion
                 GROUP BY t.tipo_operacion, t.pagos, t.bruto ORDER BY t.bruto DESC`, [cuenta]),
    pool.query(`SELECT COUNT(*)::int AS movimientos, COALESCE(SUM(salida), 0)::text AS importe FROM fin.movimiento_tes
                 WHERE cuenta_id = $1 AND gasto IS NOT NULL AND ticket_pago_id IS NULL`, [cuenta]),
  ]);
  // Lotes: los liquidados (confirmados o esperando el banco) y los que todavía no llegaron a su fecha; el costo de los
  // cobros liquidados por lote es exacto por cobro (bruto menos el neto que informó el procesador).
  const [{ rows: lotes }, { rows: porLiquidar }, { rows: costosLote }] = await Promise.all([
    pool.query(`SELECT l.id, to_char(l.fecha, 'YYYY-MM-DD') AS fecha, l.pagos, l.bruto::text, l.neto::text, (current_date - l.fecha)::int AS dias,
                       l.movimiento_id IS NOT NULL AS confirmado
                  FROM fin.lote l WHERE l.procesador_id = $1 ORDER BY l.fecha DESC LIMIT 60`, [pr.id]),
    pool.query(`SELECT to_char(p.liquida_el, 'YYYY-MM-DD') AS fecha, COUNT(*)::int AS pagos, SUM(p.importe)::text AS bruto, SUM(p.neto)::text AS neto,
                       bool_and(p.cobro_id IS NOT NULL) AS procesados
                  FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
                  JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                 WHERE mp.procesador_id = $1 AND NOT p.anulado AND t.estado = 'cerrado' AND p.lote_id IS NULL AND p.liquida_el IS NOT NULL
                 GROUP BY p.liquida_el ORDER BY p.liquida_el`, [pr.id]),
    pool.query(`SELECT mp.tipo_operacion, COUNT(*)::int AS pagos, SUM(p.importe)::text AS bruto, SUM(p.importe - p.neto)::text AS costo,
                       round(SUM(p.importe - p.neto) / NULLIF(SUM(p.importe), 0) * 100, 2)::text AS costo_pct
                  FROM pos.ticket_pago p JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
                 WHERE mp.procesador_id = $1 AND p.lote_id IS NOT NULL GROUP BY mp.tipo_operacion ORDER BY SUM(p.importe) DESC`, [pr.id]),
  ]);
  const todosCostos = [...costos, ...costosLote.map(x => ({ ...x, comision: x.costo, iva: '0', imp_debitos_creditos: '0', retencion: '0' }))];
  return { ...pr, extracto: { ...ext, huecos: await huecosExtracto(pool, cuenta), lineas_ingresos: porLado.ingresos, lineas_egresos: porLado.egresos, cobros_revisar: cr.n,
    para_resolver: porLado.ingresos + cr.n }, pendientes, costos: todosCostos, gastos_sin_venta: sinLinea, lotes, por_liquidar: porLiquidar };
}

// Las cuentas de los procesadores, para el proceso de ingresos: dónde deposita cada uno, hasta cuándo llega su último
// extracto, qué falta resolver y qué falta acreditar. Un procesador sin "Deposita en" viene igual, para avisarlo.
r.get('/fin/procesadores/resumen', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, p.nombre, p.marca, p.cuenta_acredita_id, c.nombre AS cuenta, p.portal_credenciales IS NOT NULL AS portal, p.portal_auto,
            (SELECT json_build_object('automatica', k.automatica, 'desde', k.desde, 'hasta', k.hasta, 'iniciada_en', k.iniciada_en, 'ok', k.ok,
                                      'resultado', k.resultado, 'error', k.error)
               FROM fin.portal_corrida k WHERE k.procesador_id = p.id ORDER BY k.iniciada_en DESC LIMIT 1) AS ultima_corrida
       FROM fin.procesador p LEFT JOIN fin.cuenta c ON c.id = p.cuenta_acredita_id
      WHERE p.activo ORDER BY p.nombre`);
  const out = [];
  for (const p of rows) out.push({ id: p.id, nombre: p.nombre, marca: p.marca, cuenta_id: p.cuenta_acredita_id, cuenta: p.cuenta,
    portal: p.portal, portal_auto: p.portal_auto, ultima_corrida: p.ultima_corrida,
    resumen: p.cuenta_acredita_id && p.marca !== 'transferencia' ? await resumenProcesador(p.cuenta_acredita_id) : null, ventas: await ventasDelProcesador(p.id) });
  res.json({ ok: true, procesadores: out });
}));

// ── Medios de pago globales ──────────────────────────────────────────────────────────────────
// Procesador (Mercado Pago, Getnet, Fudo Pagos…) + tipo de operación, más el efectivo. Cada procesador
// acredita en UNA cuenta (de cobranza): si no se elige, se crea "<procesador> a acreditar". El tipo de
// operación queda en cada cobro para calcular después el costo de operar con cada uno.
const TIPOS_OP = ['transferencia', 'qr', 'debito', 'credito', 'online', 'otro'];
// La marca del procesador (lista fija, migración 20261116): lo que se llama "procesador" es la cuenta de cobro de una empresa en
// esa marca. Los reportes agrupan por marca; la conciliación, por cuenta de cobro.
const MARCAS = ['mercadopago', 'pago24', 'fudo', 'getnet', 'pedidosya', 'transferencia', 'otro'];
const marcaDe = nombre => /mercado\s*pago/i.test(nombre || '') ? 'mercadopago' : /pago\s*24/i.test(nombre || '') ? 'pago24' : /fudo/i.test(nombre || '') ? 'fudo'
  : /getnet/i.test(nombre || '') ? 'getnet' : /pedidos\s*ya/i.test(nombre || '') ? 'pedidosya' : 'otro';
const MEDIOS_SQL = `SELECT mp.id, mp.procesador_id, pr.nombre AS procesador, pr.marca, mp.tipo_operacion, mp.activo,
                           pr.cuenta_id, cu.nombre AS cuenta, pr.sociedad_id
                      FROM fin.medio_pago mp LEFT JOIN fin.procesador pr ON pr.id = mp.procesador_id
                      LEFT JOIN fin.cuenta cu ON cu.id = pr.cuenta_id`;
r.get('/fin/procesadores', h(async (req, res) => {
  const { rows: procesadores } = await pool.query(
    `SELECT pr.id, pr.nombre, pr.marca, pr.sociedad_id, so.nombre AS sociedad, pr.cuenta_id, cu.nombre AS cuenta, pr.activo, sc.saldo::text AS saldo,
            pr.cuenta_acredita_id, ca.nombre AS cuenta_acredita, pr.portal_url, pr.portal_credenciales IS NOT NULL AS tiene_portal, pr.portal_auto,
            pr.portal_cuenta, pr.cobros_de,
            (SELECT json_build_object('automatica', c.automatica, 'desde', c.desde, 'hasta', c.hasta, 'iniciada_en', c.iniciada_en, 'ok', c.ok,
                                      'resultado', c.resultado, 'error', c.error)
               FROM fin.portal_corrida c WHERE c.procesador_id = pr.id ORDER BY c.iniciada_en DESC LIMIT 1) AS ultima_corrida,
            COALESCE((SELECT json_agg(mp.tipo_operacion ORDER BY mp.tipo_operacion) FROM fin.medio_pago mp
                       WHERE mp.procesador_id = pr.id AND mp.activo), '[]') AS tipos
       FROM fin.procesador pr JOIN fin.cuenta cu ON cu.id = pr.cuenta_id JOIN fin.saldo_cuenta sc ON sc.cuenta_id = cu.id
       LEFT JOIN fin.cuenta ca ON ca.id = pr.cuenta_acredita_id LEFT JOIN org.sociedad so ON so.id = pr.sociedad_id
      ORDER BY pr.activo DESC, pr.nombre`);
  res.json({ ok: true, procesadores });
}));
function leerProcesador(b) {
  const p = { nombre: texto(b.nombre, { campo: 'el nombre del procesador', requerido: true }), cuenta_id: texto(b.cuenta_id),
              marca: texto(b.marca) || marcaDe(b.nombre),
              // Sin el campo (una pantalla que no lo manda) se conserva la sociedad que tenía.
              cuenta_acredita_id: texto(b.cuenta_acredita_id), sociedad_id: b.sociedad_id === undefined ? undefined : texto(b.sociedad_id),
              activo: b.activo === undefined ? true : !!b.activo,
              tipos: (Array.isArray(b.tipos) ? b.tipos : []).map(String),
              portal_url: texto(b.portal_url), portal_usuario: texto(b.portal_usuario), portal_clave: texto(b.portal_clave),
              portal_auto: !!b.portal_auto, portal_cuenta: texto(b.portal_cuenta), cobros_de: texto(b.cobros_de) };
  if (p.portal_cuenta && !/^\d{4,12}$/.test(p.portal_cuenta)) throw new ErrorUsuario('La cuenta del portal es el número (por ejemplo, 210973).');
  if (!MARCAS.includes(p.marca)) throw new ErrorUsuario('Elegí el procesador: Mercado Pago, Pago24, Fudo Pagos, Getnet, PedidosYa, transferencia directa u otro.');
  if (p.tipos.some(t => !TIPOS_OP.includes(t))) throw new ErrorUsuario('Tipo de operación inválido.');
  if (!p.tipos.length) throw new ErrorUsuario('Elegí al menos un tipo de operación (QR, transferencia, débito, crédito).');
  if (p.marca !== 'pago24') Object.assign(p, { portal_url: null, portal_usuario: null, portal_clave: null, portal_cuenta: null });
  if (p.portal_url && !/^https:\/\/[^\s/]+/.test(p.portal_url)) throw new ErrorUsuario('La dirección del portal empieza con https://');
  if (!!p.portal_usuario !== !!p.portal_clave) throw new ErrorUsuario('Cargá juntos el usuario y la clave del portal.');
  return p;
}
// Deja activos exactamente los tipos elegidos (los que se sacan se desactivan: puede haber cobros con ellos).
async function guardarTipos(c, procesadorId, tipos) {
  await c.query('UPDATE fin.medio_pago SET activo = false WHERE procesador_id = $1', [procesadorId]);
  for (const t of tipos) {
    const { rowCount } = await c.query('UPDATE fin.medio_pago SET activo = true WHERE procesador_id = $1 AND tipo_operacion = $2', [procesadorId, t]);
    if (!rowCount) await c.query('INSERT INTO fin.medio_pago (procesador_id, tipo_operacion) VALUES ($1, $2)', [procesadorId, t]);
  }
}
async function cuentaProcesador(c, p) {
  if (p.cuenta_id) {
    const { rows: [cu] } = await c.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid AND activa', [p.cuenta_id]);
    if (!cu || !['cobranza', 'banco'].includes(cu.tipo)) throw new ErrorUsuario('La cuenta de un procesador es una cuenta de cobranza (o un banco).');
    return p.cuenta_id;
  }
  // La "a acreditar" es de la sociedad del procesador.
  const { rows: [n] } = await c.query(`INSERT INTO fin.cuenta (nombre, tipo, sociedad_id) VALUES ($1, 'cobranza', $2) RETURNING id`, [`${p.nombre} a acreditar`, p.sociedad_id]);
  return n.id;
}
// La cuenta donde el procesador deposita de verdad (su extracto se concilia contra los cobros): un banco, o una
// billetera cargada como banco. No puede ser la misma "a acreditar".
async function cuentaAcredita(c, p, cuentaPendiente) {
  if (!p.cuenta_acredita_id) return null;
  const { rows: [cu] } = await c.query('SELECT tipo FROM fin.cuenta WHERE id = $1::uuid AND activa', [p.cuenta_acredita_id]);
  if (!cu || cu.tipo !== 'banco') throw new ErrorUsuario('La cuenta donde deposita el procesador es una cuenta de tipo banco (una billetera se carga como banco).');
  if (p.cuenta_acredita_id === cuentaPendiente) throw new ErrorUsuario('La cuenta donde deposita no puede ser la misma "a acreditar".');
  return p.cuenta_acredita_id;
}
// Usuario y clave del portal (Pago24), cifrados con la clave propia de ClauLogic; nunca se devuelven. Sin datos nuevos, null.
const cifrarPortal = p => p.portal_usuario ? crypto.encrypt(JSON.stringify({ usuario: p.portal_usuario, clave: p.portal_clave })) : null;
// Probar la conexión con el portal (botón de la ficha del procesador), con lo que está en la ficha: lo que no se volvió a tipear
// se toma de lo guardado. No guarda nada.
r.post('/fin/procesadores/probar-portal', h(async (req, res) => {
  const b = req.body;
  let guardadas = {}, urlGuardada = null;
  if (b.procesador_id) {
    const { rows: [p] } = await pool.query('SELECT portal_url, portal_credenciales FROM fin.procesador WHERE id = $1::uuid', [texto(b.procesador_id)]);
    if (p) { urlGuardada = p.portal_url; if (p.portal_credenciales) guardadas = JSON.parse(crypto.decrypt(p.portal_credenciales)); }
  }
  const cred = { url: texto(b.portal_url) || urlGuardada, usuario: texto(b.portal_usuario) || guardadas.usuario, clave: texto(b.portal_clave) || guardadas.clave,
                 cuenta: texto(b.portal_cuenta) || undefined };
  if (!cred.url || !/^https:\/\//.test(cred.url)) throw new ErrorUsuario('Cargá la dirección del portal (https://…).');
  if (!cred.usuario || !cred.clave) throw new ErrorUsuario('Cargá el usuario y la clave del portal de Pago24.');
  try { res.json({ ok: true, ...await pago24.probar(cred) }); }
  catch (e) {
    // 424 y no 502: el proxy de EasyPanel reemplaza toda respuesta 502 por su propia página.
    if (!(e instanceof pago24.ErrorPago24)) throw e;
    console.error('pago24:', e.message);
    throw new ErrorUsuario(e.message, 424);
  }
}));
// Traer el extracto de Pago24 desde su portal (etapa 2): baja el CSV del rango, lo importa en la cuenta donde deposita, como
// si se hubiera subido el archivo, y concilia. Sin rango pedido: desde el día siguiente al último extracto (al menos los 3
// últimos días, que reimportar no duplica; sin extractos, desde el 1 del mes) hasta ayer, para traer días completos.
// Hasta dónde están traídas las ventas de los puntos de venta que cobran con el procesador (pedido de Fer, 03/11/2026: el extracto
// se trae hasta ahí, no hasta ayer, así se puede ir mes por mes). Por punto de venta, el primer y el último día traído (el último
// sincronizado por API o, por archivo, el de la última venta); en total, desde el primero de todos y hasta el último que tienen
// TODOS (el menor): más allá, algún punto de venta no tiene contra qué conciliar.
async function ventasDelProcesador(procesadorId) {
  const { rows } = await pool.query(
    `SELECT s.nombre AS sede,
            -- Desde el primer día cuyos cobros se procesan (cobros_desde): lo anterior son ventas históricas, sin cobros que acreditar.
            to_char(GREATEST(LEAST((SELECT MIN(dia) FROM pos.sincronizacion_dia sd WHERE sd.integracion_id = i.id),
                                   (SELECT MIN(dia) FROM pos.ticket t WHERE t.integracion_id = i.id)), i.cobros_desde), 'YYYY-MM-DD') AS primero,
            to_char(GREATEST((SELECT MAX(dia) FROM pos.sincronizacion_dia sd WHERE sd.integracion_id = i.id),
                             (SELECT MAX(dia) FROM pos.ticket t WHERE t.integracion_id = i.id)), 'YYYY-MM-DD') AS ultimo
       FROM pos.integracion i JOIN org.sede s ON s.id = i.sede_id
      WHERE i.activa AND s.activa
        AND EXISTS (SELECT 1 FROM pos.medio m JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id WHERE m.integracion_id = i.id
                      AND (mp.procesador_id = $1 OR mp.procesador_id = (SELECT cobros_de FROM fin.procesador WHERE id = $1)))
      ORDER BY s.nombre`, [procesadorId]);
  const conVentas = rows.filter(r => r.ultimo);
  return { puntos: rows, desde: conVentas.length ? conVentas.map(r => r.primero).sort()[0] : null,
    hasta: rows.length && conVentas.length === rows.length ? conVentas.map(r => r.ultimo).sort()[0] : null };
}
const dmy = iso => iso.split('-').reverse().join('/');
// `parcial` (Fer, 22/12/2026: lo que Pago24 acredita a la mañana figuraba por acreditar hasta el día siguiente): trae lo del día en
// curso, sin exigir las ventas (lo que se liquida hoy es de ventas anteriores; un cobro de hoy queda como ingreso hasta que se traigan
// y se cobren sus ventas, y ahí lo concilia `conciliarTrasCobrar`). Ese extracto queda marcado "(parcial)" y no cuenta para el "desde"
// de la corrida siguiente, que vuelve a traer el día entero (las líneas ya importadas no se repiten).
async function traerPortal(req, pr, automatica, desdePedido = null, hastaPedido = null, parcial = false) {
  if (!pr.portal_url || !pr.portal_credenciales) throw new ErrorUsuario('Falta la conexión con el portal en la ficha del procesador.');
  if (!pr.cuenta_acredita_id) throw new ErrorUsuario(`Primero indicá en qué cuenta deposita ${pr.nombre}.`);
  // Sin rango: desde el día siguiente al último extracto (sin extractos, el primer día de ventas traídas) hasta el último día de
  // ventas traídas de todos sus puntos de venta (nunca hoy). Con rango, el que se pidió, que igual no puede pasar de las ventas.
  const ventas = await ventasDelProcesador(pr.id);
  if (!ventas.puntos.length) throw new ErrorUsuario(`Ningún punto de venta cobra con ${pr.nombre}: asigná sus medios en la ficha de la sede.`);
  const sinNada = parcial ? [] : ventas.puntos.filter(v => !v.ultimo);
  if (sinNada.length && !automatica) throw new ErrorUsuario(`Todavía no hay ventas traídas de ${sinNada.map(v => v.sede).join(', ')}: traelas primero (paso 1).`);
  if (sinNada.length) return null;
  const { rows: [x] } = await pool.query(
    `SELECT to_char(x.desde, 'YYYY-MM-DD') AS desde, to_char(x.hasta, 'YYYY-MM-DD') AS hasta,
            x.desde < current_date - 62 AS muy_atras, x.hasta > current_date - 1 AS adelante, x.desde > x.hasta AS al_reves
       FROM (SELECT COALESCE($2::date, (SELECT MAX(hasta) + 1 FROM fin.extracto WHERE cuenta_id = $1 AND archivo NOT LIKE '%(parcial)'), $4::date) AS desde,
                    COALESCE($3::date, LEAST($5::date, current_date - 1)) AS hasta) x`,
    parcial ? [pr.cuenta_acredita_id, 'today', 'today', null, null] : [pr.cuenta_acredita_id, desdePedido, hastaPedido, ventas.desde, ventas.hasta]);
  if (parcial) x.adelante = false;
  if (!desdePedido && !hastaPedido && x.al_reves) {
    if (automatica) return null;
    throw new ErrorUsuario(`El extracto ya llega hasta el ${dmy(ventas.hasta)}, como las ventas traídas. Traé más ventas en el paso 1, o elegí el rango para volver a traer días.`);
  }
  if (x.muy_atras) throw new ErrorUsuario('Se puede traer hasta 62 días atrás.');
  if (x.adelante) throw new ErrorUsuario('El día en curso no se trae: elegí una fecha hasta ayer.');
  if (x.al_reves) throw new ErrorUsuario('"Desde" es posterior a "hasta".');
  // Sin las ventas del rango, los cobros no tienen contra qué parearse y la conciliación queda a medias o parea mal (pasó el
  // 03/11/2026: se trajo noviembre con las ventas sólo hasta octubre). Se exige que cada punto de venta que cobra con este
  // procesador tenga traído hasta el último día del rango; la automática, sin eso, no corre (y vuelve a probar más tarde).
  const faltan = parcial ? [] : ventas.puntos.filter(v => v.ultimo < x.hasta);
  if (faltan.length) {
    if (automatica) return null;
    throw new ErrorUsuario(`Las ventas de ${faltan.map(f => `${f.sede} llegan hasta el ${dmy(f.ultimo)}`).join(', ')}: el extracto se puede traer hasta ese día, `
      + `no hasta el ${dmy(x.hasta)}. Traé las ventas que faltan en el paso 1 o elegí otro rango.`);
  }
  const { rows: [co] } = await pool.query(
    'INSERT INTO fin.portal_corrida (procesador_id, automatica, desde, hasta) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
    [pr.id, automatica, x.desde, x.hasta]);
  if (!co) return null;   // la automática de hoy ya corrió (u otro proceso la está corriendo)
  try {
    const cred = JSON.parse(crypto.decrypt(pr.portal_credenciales));
    // Con más de 31 días el portal devuelve el CSV vacío, sin error (03/11/2026: del 01/10 al 02/11 vino una fila en blanco):
    // se trae en tramos de hasta 31 días, cada uno su extracto, y se concilia una vez al final.
    let cuentaPortal = null, filas = 0, nuevas = 0, repetidas = 0, saldoFinal = null;
    for (let d = x.desde; d <= x.hasta; d = sumarDiasTes(d, 31)) {
      const h = sumarDiasTes(d, 30) < x.hasta ? sumarDiasTes(d, 30) : x.hasta;
      const ex = await pago24.extracto({ url: pr.portal_url, ...cred, cuenta: pr.portal_cuenta || undefined }, d, h);
      if (!ex.filas.some(f => f.fecha)) throw new ErrorUsuario(`El portal no devolvió datos del ${d.split('-').reverse().join('/')} al ${h.split('-').reverse().join('/')}.`, 424);
      const imp = await importarExtracto({ cuenta_id: pr.cuenta_acredita_id, filas: ex.filas, decimal: ',', archivo: `Portal Pago24 ${d} a ${h}${parcial ? ' (parcial)' : ''}` });
      cuentaPortal = ex.cuenta; filas += ex.filas.length; nuevas += imp.nuevas; repetidas += imp.repetidas; saldoFinal = imp.saldo_final;
    }
    // Las operaciones (forma de pago, neto, liquidación) de la última semana del rango, antes de conciliar: así la conciliación parea
    // cada línea con su venta por el número de operación. Si el portal falla acá, el extracto igual se concilia.
    let ops = null;
    try { ops = await traerOperaciones(pr, [x.desde, sumarDiasTes(x.hasta, -6)].sort()[1], x.hasta); }
    catch (e) { ops = { error: String(e.message || e).slice(0, 200) }; console.error(`Operaciones ${pr.nombre}:`, e.message); }
    const conc = await conciliarAutomatica(req, pr.cuenta_acredita_id);
    const resumen = { cuenta: cuentaPortal, filas, nuevas, repetidas, saldo_final: saldoFinal, operaciones: ops,
      acreditadas: conc.acreditadas, gastos: Object.keys(conc.gastos || {}).length, reglas: conc.reglas, quedan: conc.quedan };
    await pool.query('UPDATE fin.portal_corrida SET terminada_en = now(), ok = true, resultado = $2 WHERE id = $1', [co.id, JSON.stringify(resumen)]);
    return { ...resumen, desde: x.desde, hasta: x.hasta };
  } catch (e) {
    await pool.query('UPDATE fin.portal_corrida SET terminada_en = now(), ok = false, error = $2 WHERE id = $1', [co.id, String(e.message || e).slice(0, 500)]);
    console.error(`Portal ${pr.nombre}${automatica ? ' (automática)' : ''}:`, e.message);
    if (automatica) return null;
    // 424 y no 502: el proxy de EasyPanel reemplaza toda respuesta 502 por su propia página.
    if (e instanceof pago24.ErrorPago24) throw new ErrorUsuario(e.message, 424);
    throw e;
  }
}
// ── Operaciones del portal (Pago24: Reportes > Ventas), una por cobro, con su forma de pago, cargos, neto y liquidación ──
// Pedido de Fer, 29/11/2026: en "Pago24 Acepto" se cobra con crédito y con débito, y en Fudo todo se carga como "Pago 24 Débito".
// Cada operación se cruza con el cobro de la venta (mismo importe, hecha mientras la venta estaba abierta o poco después): con eso
// lo por acreditar sale informado (fecha y neto del portal) y en la cuenta del procesador del portal, y la conciliación parea la
// línea del extracto con su venta por el número de operación ("Pago Cliente"). No mueve plata.
async function guardarOperaciones(prId, ops) {
  let nuevas = 0;
  for (const o of ops) {
    const d = o.detalle;
    const { rows: [x] } = await pool.query(
      `INSERT INTO fin.operacion_portal (procesador_id, operacion, momento, importe, estado, pago_cliente, forma_pago, tipo_operacion, tarjeta, cuotas,
                                         tasa, plazo_dias, plazo_habiles, liquida_el, neto, costos, cuenta_portal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (procesador_id, operacion) DO UPDATE SET estado = EXCLUDED.estado,
         pago_cliente = COALESCE(EXCLUDED.pago_cliente, fin.operacion_portal.pago_cliente), forma_pago = COALESCE(EXCLUDED.forma_pago, fin.operacion_portal.forma_pago),
         tipo_operacion = COALESCE(EXCLUDED.tipo_operacion, fin.operacion_portal.tipo_operacion), tarjeta = COALESCE(EXCLUDED.tarjeta, fin.operacion_portal.tarjeta),
         cuotas = COALESCE(EXCLUDED.cuotas, fin.operacion_portal.cuotas), tasa = COALESCE(EXCLUDED.tasa, fin.operacion_portal.tasa),
         plazo_dias = COALESCE(EXCLUDED.plazo_dias, fin.operacion_portal.plazo_dias), plazo_habiles = COALESCE(EXCLUDED.plazo_habiles, fin.operacion_portal.plazo_habiles),
         liquida_el = COALESCE(EXCLUDED.liquida_el, fin.operacion_portal.liquida_el), neto = COALESCE(EXCLUDED.neto, fin.operacion_portal.neto),
         costos = COALESCE(EXCLUDED.costos, fin.operacion_portal.costos), cuenta_portal = COALESCE(EXCLUDED.cuenta_portal, fin.operacion_portal.cuenta_portal)
       RETURNING (xmax = 0) AS nueva`,
      [prId, o.operacion, o.momento, o.importe, o.estado, d ? d.pago_cliente : null, d ? d.forma_pago : null, d ? d.tipo_operacion : null, d ? d.tarjeta : null,
       d ? d.cuotas : null, d ? d.tasa : null, d ? d.plazo_dias : null, d ? d.plazo_habiles : null, d ? d.liquida_el : null, d ? d.neto : null,
       d ? JSON.stringify(d.costos) : null, d ? d.cuenta : null]);
    if (x.nueva) nuevas++;
  }
  return nuevas;
}
// Cruce operación → cobro de la venta. Primero los cobros de los procesadores cuyos cobros llegan a la cuenta del procesador del
// portal (él y su `cobros_de`); si no hay, uno de cualquier medio de la misma sociedad, pero sólo si la operación cayó mientras la
// venta estaba abierta (así se ve lo cargado con otro medio: Fudo Pagos, Mercado Pago). Del par más cercano al más lejano; hasta
// 3 horas fuera de la venta (la hora del sistema de venta puede no coincidir).
async function vincularOperaciones(prId) {
  const { rows: [pr] } = await pool.query('SELECT id, cuenta_acredita_id, sociedad_id FROM fin.procesador WHERE id = $1', [prId]);
  if (!pr) return 0;
  const { rows } = await pool.query(
    `SELECT o.operacion, p.id AS pago_id, (mp.procesador_id IN ${PROCS_CUENTA.replace(/\$1/g, '$2')}) AS propio,
            CASE WHEN o.momento BETWEEN t.abierto_en - interval '10 minutes' AND COALESCE(t.cerrado_en, t.abierto_en) + interval '30 minutes' THEN 0
                 ELSE LEAST(abs(extract(epoch FROM o.momento - t.abierto_en)), abs(extract(epoch FROM o.momento - COALESCE(t.cerrado_en, t.abierto_en)))) END AS lejos
       FROM fin.operacion_portal o
       JOIN pos.ticket_pago p ON p.importe = o.importe AND NOT p.anulado
       JOIN pos.ticket t ON t.id = p.ticket_id AND t.estado = 'cerrado' AND t.abierto_en BETWEEN o.momento - interval '1 day' AND o.momento + interval '3 hours'
       JOIN pos.integracion i ON i.id = t.integracion_id JOIN org.sede s ON s.id = i.sede_id
       JOIN pos.medio m ON m.id = p.medio_id JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id
      WHERE o.procesador_id = $1 AND o.ticket_pago_id IS NULL AND o.estado = 'Confirmada'
        AND NOT EXISTS (SELECT 1 FROM fin.operacion_portal x WHERE x.ticket_pago_id = p.id)
        -- Un cobro ya acreditado con otra línea (u otro número de operación), resuelto o en un lote no es de esta operación
        -- (22/12/2026: diez tarjetas de Acepto del evento del 16/12 se ataron a transferencias del evento ya conciliadas en BLUE).
        AND p.resuelto_movimiento_id IS NULL AND p.lote_id IS NULL
        AND (p.acreditado_linea_id IS NULL OR EXISTS (SELECT 1 FROM fin.extracto_linea la WHERE la.id = p.acreditado_linea_id AND la.operacion = o.pago_cliente))
        AND (mp.procesador_id IN ${PROCS_CUENTA.replace(/\$1/g, '$2')} OR s.sociedad_id IS NOT DISTINCT FROM $3::uuid)`,
    [pr.id, pr.cuenta_acredita_id, pr.sociedad_id]);
  const pares = rows.map(r => ({ ...r, lejos: Number(r.lejos) })).filter(r => r.propio ? r.lejos <= 3 * 3600 : r.lejos === 0)
    .sort((a, b) => (b.propio - a.propio) || a.lejos - b.lejos);
  const ops = new Set(), pagos = new Set(); let n = 0;
  for (const x of pares) {
    if (ops.has(x.operacion) || pagos.has(x.pago_id)) continue;
    ops.add(x.operacion); pagos.add(x.pago_id); n++;
    await pool.query('UPDATE fin.operacion_portal SET ticket_pago_id = $3 WHERE procesador_id = $1 AND operacion = $2', [pr.id, x.operacion, x.pago_id]);
  }
  // La hora de la operación en las líneas del extracto que la traen (la conciliación la usa para elegir la venta).
  if (pr.cuenta_acredita_id) await pool.query(
    `UPDATE fin.extracto_linea l SET aprobada_en = o.momento FROM fin.operacion_portal o
      WHERE l.cuenta_id = $2 AND o.procesador_id = $1 AND l.operacion = o.pago_cliente AND l.aprobada_en IS NULL AND l.importe > 0`, [pr.id, pr.cuenta_acredita_id]);
  return n;
}
// Trae del portal las operaciones del rango (el detalle, sólo de las que no se tenían) y las cruza con las ventas.
async function traerOperaciones(pr, desde, hasta) {
  const cred = JSON.parse(crypto.decrypt(pr.portal_credenciales));
  const { rows: con } = await pool.query(
    `SELECT operacion FROM fin.operacion_portal WHERE procesador_id = $1 AND pago_cliente IS NOT NULL AND momento >= $2::date - 1`, [pr.id, desde]);
  const ops = await pago24.operaciones({ url: pr.portal_url, ...cred, cuenta: pr.portal_cuenta || undefined }, desde, hasta, new Set(con.map(x => x.operacion)));
  const nuevas = await guardarOperaciones(pr.id, ops);
  const vinculadas = await vincularOperaciones(pr.id);
  return { operaciones: ops.length, nuevas, vinculadas };
}
r.post('/fin/procesadores/:id/operaciones', h(async (req, res) => {
  const { rows: [pr] } = await pool.query('SELECT * FROM fin.procesador WHERE id = $1::uuid', [req.params.id]);
  if (!pr) throw new ErrorUsuario('No existe ese procesador.', 404);
  if (!pr.portal_url || !pr.portal_credenciales) throw new ErrorUsuario('Falta la conexión con el portal en la ficha del procesador.');
  const hasta = fecha(req.body.hasta, { campo: 'Hasta' }) || (await pool.query(`SELECT to_char(current_date - 1, 'YYYY-MM-DD') AS d`)).rows[0].d;
  const desde = fecha(req.body.desde, { campo: 'Desde' }) || sumarDiasTes(hasta, -6);
  if (desde > hasta) throw new ErrorUsuario('"Desde" es posterior a "hasta".');
  if (Date.parse(hasta) - Date.parse(desde) > 31 * 864e5) throw new ErrorUsuario('Se traen hasta 31 días por vez.');
  try { res.status(201).json({ ok: true, desde, hasta, ...await traerOperaciones(pr, desde, hasta) }); }
  catch (e) { if (e instanceof pago24.ErrorPago24) throw new ErrorUsuario(e.message, 424); throw e; }
}));
// Las operaciones de un rango con su venta: cómo se cargó en el sistema de venta y si coincide con lo que dice el portal.
r.get('/fin/procesadores/:id/operaciones', h(async (req, res) => {
  const hasta = fecha(req.query.hasta, { campo: 'Hasta' }) || (await pool.query(`SELECT to_char(current_date, 'YYYY-MM-DD') AS d`)).rows[0].d;
  const desde = fecha(req.query.desde, { campo: 'Desde' }) || sumarDiasTes(hasta, -7);
  const { rows } = await pool.query(
    `SELECT o.operacion, o.pago_cliente, to_char(o.momento, 'YYYY-MM-DD"T"HH24:MI') AS momento, o.importe::text, o.estado, o.forma_pago, o.tipo_operacion,
            o.tarjeta, o.cuotas, o.tasa::text, o.plazo_dias, o.plazo_habiles, to_char(o.liquida_el, 'YYYY-MM-DD') AS liquida_el, o.neto::text, o.costos,
            p.id AS pago_id, t.id AS ticket_id, t.id_externo AS venta, to_char(t.abierto_en, 'HH24:MI') AS venta_hora, to_char(t.dia, 'YYYY-MM-DD') AS venta_dia,
            m.nombre AS medio, mp.tipo_operacion AS medio_tipo, pm.nombre AS medio_procesador, i.nombre AS punto_venta,
            (mp.procesador_id IN ${PROCS_CUENTA.replace(/\$1/g, '$4')}) AS medio_propio,
            p.acreditado_linea_id IS NOT NULL AS acreditado, p.cobro_id IS NOT NULL AS cobrado,
            EXISTS (SELECT 1 FROM fin.extracto_linea l WHERE l.cuenta_id = $4 AND l.operacion = o.pago_cliente AND l.importe > 0) AS en_extracto
       FROM fin.operacion_portal o
       LEFT JOIN pos.ticket_pago p ON p.id = o.ticket_pago_id LEFT JOIN pos.ticket t ON t.id = p.ticket_id
       LEFT JOIN pos.integracion i ON i.id = t.integracion_id LEFT JOIN pos.medio m ON m.id = p.medio_id
       LEFT JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id LEFT JOIN fin.procesador pm ON pm.id = mp.procesador_id
      WHERE o.procesador_id = $1::uuid AND o.momento >= $2::date AND o.momento < $3::date + 1
      ORDER BY o.momento DESC`,
    [req.params.id, desde, hasta, (await pool.query('SELECT cuenta_acredita_id FROM fin.procesador WHERE id = $1::uuid', [req.params.id])).rows[0]?.cuenta_acredita_id || null]);
  res.json({ ok: true, desde, hasta, operaciones: rows });
}));
// "Traer ahora" (a mano, en el rango que se elija; no consume la automática del día).
r.post('/fin/procesadores/:id/traer', h(async (req, res) => {
  const { rows: [pr] } = await pool.query('SELECT * FROM fin.procesador WHERE id = $1::uuid', [req.params.id]);
  if (!pr) throw new ErrorUsuario('No existe ese procesador.', 404);
  res.status(201).json({ ok: true, ...await traerPortal(req, pr, false, fecha(req.body.desde, { campo: 'Desde' }), fecha(req.body.hasta, { campo: 'Hasta' })) });
}));
// Las automáticas pendientes de hoy (las llama el programador después de las ventas, firmadas por el usuario de sistema).
// Lo del día en curso, una vez por día a media mañana (HORA_HOY en el programador), en los procesadores con la corrida automática
// prendida: sin esperar a la del día siguiente para ver en el disponible lo que el procesador ya acreditó. No es la automática
// (que sigue siendo una por día): queda como corrida manual de `sistema` hasta hoy.
async function traerPortalesDelDia(req) {
  const { rows } = await pool.query(
    `SELECT p.* FROM fin.procesador p WHERE p.activo AND p.portal_auto AND p.portal_credenciales IS NOT NULL AND p.cuenta_acredita_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM fin.portal_corrida c WHERE c.procesador_id = p.id AND c.fecha = current_date AND c.hasta = current_date)`);
  for (const pr of rows) {
    try { await traerPortal(req, pr, false, null, null, true); }
    catch (e) { console.error(`Portal ${pr.nombre} (del día):`, e.message); }
  }
  return rows.length;
}
async function traerPortalesAutomaticos(req) {
  const { rows } = await pool.query(
    `SELECT p.* FROM fin.procesador p WHERE p.activo AND p.portal_auto AND p.portal_credenciales IS NOT NULL AND p.cuenta_acredita_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM fin.portal_corrida c WHERE c.procesador_id = p.id AND c.automatica AND c.fecha = current_date)`);
  for (const pr of rows) await traerPortal(req, pr, true);
  return rows.length;
}
r.post('/fin/procesadores', h(async (req, res) => {
  const p = leerProcesador(req.body);
  const id = await enTransaccion(async c => {
    const cuenta = await cuentaProcesador(c, p);
    const { rows: [n] } = await c.query(
      'INSERT INTO fin.procesador (nombre, cuenta_id, activo, cuenta_acredita_id, marca, portal_url, portal_credenciales, sociedad_id, portal_cuenta, cobros_de) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [p.nombre, cuenta, p.activo, await cuentaAcredita(c, p, cuenta), p.marca, p.portal_url, cifrarPortal(p), p.sociedad_id, p.portal_cuenta, p.cobros_de]);
    await guardarTipos(c, n.id, p.tipos);
    return n.id;
  });
  res.status(201).json({ ok: true, id });
}));
r.put('/fin/procesadores/:id', h(async (req, res) => {
  const p = leerProcesador(req.body);
  await enTransaccion(async c => {
    const { rows: [ant] } = await c.query('SELECT cuenta_id, sociedad_id FROM fin.procesador WHERE id = $1::uuid FOR UPDATE', [req.params.id]);
    if (!ant) throw new ErrorUsuario('No existe ese procesador.', 404);
    if (p.sociedad_id === undefined) p.sociedad_id = ant.sociedad_id;
    const cuenta = await cuentaProcesador(c, { ...p, cuenta_id: p.cuenta_id || ant.cuenta_id });
    // Sin usuario y clave nuevos se conservan los guardados (no se muestran, así que no se reenvían); otra marca los borra.
    await c.query(`UPDATE fin.procesador SET nombre = $1, cuenta_id = $2, activo = $3, cuenta_acredita_id = $4, marca = $6, portal_url = $7,
                          portal_credenciales = CASE WHEN $6 <> 'pago24' THEN NULL ELSE COALESCE($8, portal_credenciales) END, portal_auto = $9,
                          sociedad_id = $10, portal_cuenta = $11, cobros_de = $12 WHERE id = $5`,
      [p.nombre, cuenta, p.activo, await cuentaAcredita(c, p, cuenta), req.params.id, p.marca, p.portal_url, cifrarPortal(p), p.portal_auto, p.sociedad_id,
       p.portal_cuenta, p.cobros_de]);
    // Su cuenta "a acreditar" es de la misma sociedad.
    await c.query(`UPDATE fin.cuenta SET sociedad_id = $1 WHERE id = $2 AND tipo = 'cobranza'`, [p.sociedad_id, cuenta]);
    await guardarTipos(c, req.params.id, p.tipos);
  });
  res.json({ ok: true });
}));

// ── Lotes de los procesadores que liquidan por lotes (Fudo Pagos) ─────────────────────────────
// Los cobros ya procesados cuya fecha de liquidación llegó forman su lote, uno por procesador, cuenta y fecha. El lote
// nace ESPERADO, sin mover plata (decisión de Fer, 26/10/2026): lo cobrado sigue en "a acreditar" hasta que el depósito
// aparece en el extracto del banco; ahí `asentarLote` pasa el neto a la cuenta donde deposita y asienta el costo. Cada
// lote en su transacción. Sólo con permiso de finanzas.
async function acreditarLotes(req, procesadorId = null) {
  if (!req.usuario || !(req.usuario.es_admin || req.usuario.finanzas)) return null;
  const { rows: grupos } = await pool.query(
    `SELECT mp.procesador_id, pr.nombre, pr.cuenta_acredita_id, m.cuenta_id, to_char(p.liquida_el, 'YYYY-MM-DD') AS fecha,
            array_agg(p.id) AS ids, COUNT(*)::int AS pagos, SUM(p.importe)::text AS bruto, SUM(p.neto)::text AS neto
       FROM pos.ticket_pago p JOIN pos.ticket t ON t.id = p.ticket_id JOIN pos.medio m ON m.id = p.medio_id
       JOIN fin.medio_pago mp ON mp.id = m.medio_pago_id JOIN fin.procesador pr ON pr.id = mp.procesador_id
      WHERE p.lote_id IS NULL AND p.acreditado_linea_id IS NULL AND p.resuelto_movimiento_id IS NULL AND p.liquida_el IS NOT NULL AND p.liquida_el <= current_date
        AND p.neto IS NOT NULL AND NOT p.anulado AND t.estado = 'cerrado' AND p.cobro_id IS NOT NULL
        AND ($1::uuid IS NULL OR mp.procesador_id = $1::uuid)
      GROUP BY mp.procesador_id, pr.nombre, pr.cuenta_acredita_id, m.cuenta_id, p.liquida_el ORDER BY p.liquida_el`, [procesadorId]);
  const lotes = [], sinCuenta = new Set();
  for (const g of grupos) {
    if (!g.cuenta_acredita_id) { sinCuenta.add(g.nombre); continue; }
    if (centavos(g.neto) <= 0n) continue;
    const hecho = await enTransaccion(async c => {
      const { rows: libres } = await c.query('SELECT id FROM pos.ticket_pago WHERE id = ANY($1::uuid[]) AND lote_id IS NULL FOR UPDATE', [g.ids]);
      if (libres.length !== g.ids.length) return null;   // otro proceso lo liquidó mientras tanto
      const { rows: [l] } = await c.query(
        'INSERT INTO fin.lote (procesador_id, fecha, pagos, bruto, neto) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [g.procesador_id, g.fecha, g.pagos, g.bruto, g.neto]);
      await c.query('UPDATE pos.ticket_pago SET lote_id = $1 WHERE id = ANY($2::uuid[])', [l.id, g.ids]);
      return { procesador: g.nombre, fecha: g.fecha, pagos: g.pagos, neto: g.neto };
    });
    if (hecho) lotes.push(hecho);
  }
  return { lotes, sin_cuenta: [...sinCuenta] };
}

// Confirmar un lote esperado con el depósito del extracto (fecha de la línea): el neto pasa de "a acreditar" a la
// cuenta donde deposita (transferencia) y la diferencia con el bruto queda como cargo del procesador (egreso de "a
// acreditar"). Devuelve la entrada, que es la que se concilia con la línea.
// `recibido` (confirmación con el portal, Fer, 08/12/2026): lo que llegó de verdad al banco, si no es el neto del lote. Pasa eso a la
// cuenta donde deposita y la diferencia sale de "a acreditar" como Diferencias de acreditación, con el motivo.
async function asentarLote(c, loteId, fecha, recibido = null, motivo = null) {
  const { rows: [l] } = await c.query(
    `SELECT l.*, to_char(l.fecha, 'YYYY-MM-DD') AS dia, pr.nombre, pr.marca, pr.cuenta_id AS pendiente, pr.cuenta_acredita_id
       FROM fin.lote l JOIN fin.procesador pr ON pr.id = l.procesador_id WHERE l.id = $1 FOR UPDATE OF l`, [loteId]);
  if (l.movimiento_id) throw new ErrorUsuario(`El lote ${l.nombre} del ${l.dia} ya está confirmado.`);
  const concepto = `Lote ${l.nombre} del ${l.dia} · ${l.pagos} cobro(s)`;
  const llega = recibido === null ? centavos(l.neto) : centavos(recibido), dif = centavos(l.neto) - llega;
  if (llega <= 0n) throw new ErrorUsuario('El importe que llegó tiene que ser mayor que cero.');
  const { rows: [{ id: tr }] } = await c.query('SELECT gen_random_uuid() AS id');
  await c.query(`INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id) VALUES ($1,$2,'transferencia',$3,$4,$5)`,
    [fecha, l.pendiente, deCentavos(llega), concepto, tr]);
  const { rows: [ent] } = await c.query(
    `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id) VALUES ($1,$2,'transferencia',$3,$4,$5) RETURNING id`,
    [fecha, l.cuenta_acredita_id, deCentavos(llega), concepto, tr]);
  if (dif !== 0n) {
    const abs = deCentavos(dif < 0n ? -dif : dif);
    const { rows: [d] } = await c.query(
      `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [fecha, l.pendiente, dif > 0n ? 'egreso' : 'ingreso', dif > 0n ? 0 : abs, dif > 0n ? abs : 0,
       `Diferencia con lo que llegó del lote ${l.nombre} del ${l.dia}${motivo ? ': ' + motivo : ''}`.slice(0, 300)]);
    await c.query(`INSERT INTO fin.clasificacion (movimiento_id, rubro_id) SELECT $1, id FROM fin.rubro WHERE clave = 'dif_acreditacion'`, [d.id]);
  }
  // PedidosYa: sus costos ya están asentados (por pedido al cobrar, y lo de las facturas al liquidar la semana); el lote
  // sólo pasa el neto al banco.
  const costo = l.marca === 'pedidosya' ? 0n : centavos(l.bruto) - centavos(l.neto);
  const { rows: [cm] } = costo > 0n ? await c.query(
    `INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, gasto) VALUES ($1,$2,'egreso',$3,$4,'comision') RETURNING id`,
    [fecha, l.pendiente, deCentavos(costo), `Cargos ${l.nombre} · lote del ${l.dia}`]) : { rows: [{}] };
  await c.query('UPDATE fin.lote SET movimiento_id = $2, costo_movimiento_id = $3 WHERE id = $1', [loteId, ent.id, cm.id || null]);
  return ent.id;
}

Object.assign(r, { MEDIOS_SQL, sugerenciasProcesador, acreditarLotes, conciliarTrasCobrar, conciliarAutomatica, asentarLote, porCobrar, traerPortalesAutomaticos, traerPortalesDelDia, traerPortal, deshacerConciliacion });
module.exports = r;
