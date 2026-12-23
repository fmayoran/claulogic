-- Costo de lo comprado por la fecha de la factura (decisión de Fer, 23/12/2026): las deudas con proveedores son genuinas y del
-- período, así que el estado de resultados toma cada comprobante registrado en su fecha, por los rubros de sus renglones (o el rubro
-- de uno sin detalle), por el total (el IVA de las compras es costo, como las ventas van con IVA). Cambia el resultado, no la caja.
--   * Los pagos con orden de pago dejan de entrar al resultado (el costo ya entró con la factura; lo que se paga a cuenta es anticipo).
--   * Un egreso vinculado a una factura (fin.pago_previo: pagos sin factura documentados después) sigue entrando por el egreso, con
--     su rubro y su local; la factura cuenta sólo lo que esos egresos no cubren.
--   * Las facturas de la liquidación de PedidosYa quedan afuera: sus costos ya se asientan contra "a acreditar".
--   * Sede: la central si el rubro es del centro; si no, la sociedad del comprobante (se reparte entre sus stores por las ventas).
-- fin.resultado y fin.resultado_comercio suman la columna comprobante_id.
-- Además, rubros de cinco comprobantes que estaban sin clasificar (Fer, 23/12/2026).

-- Rubros: Globalpezk X 355 (pescados), CocaCola X 356 (bebidas sin alcohol), PituSinTacc X 12146 (panadería), Carnevalli X 368 y X 380 (lácteos).
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('4bcdade7-eed5-4ef3-94aa-ac3e74d97ac3'::uuid, 'Mercadería · Pescados y mariscos'),
      ('bdc85ec0-faaa-4a44-b6af-39666ad90687'::uuid, 'Mercadería · Bebidas sin alcohol'),
      ('7ed27930-e576-4ffe-bb07-6153a26f91f6'::uuid, 'Mercadería · Panadería y pastelería'),
      ('d0e464c8-ebc2-4d54-bb82-f38f3ed79b5c'::uuid, 'Mercadería · Lácteos, quesos y huevos'),
      ('bdcdc6d8-33d7-46bc-ac71-ce6cee0c5584'::uuid, 'Mercadería · Lácteos, quesos y huevos')) AS t(id, rubro)
  LOOP
    PERFORM fin.abrir_edicion_registrado(r.id);
    IF (SELECT sin_detalle FROM fin.comprobante WHERE id = r.id) THEN
      UPDATE fin.comprobante SET rubro_id = (SELECT id FROM fin.rubro WHERE nombre = r.rubro) WHERE id = r.id;
    ELSE
      UPDATE fin.comprobante_item SET rubro_id = (SELECT id FROM fin.rubro WHERE nombre = r.rubro) WHERE comprobante_id = r.id AND producto_id IS NULL;
    END IF;
    PERFORM fin.cerrar_edicion_registrado(r.id);
  END LOOP;
END $$;

CREATE OR REPLACE VIEW fin.resultado AS
 WITH vivos AS (
         SELECT m.id,
            m.ocurrido_en,
            m.fecha,
            m.cuenta_id,
            m.tipo,
            m.entrada,
            m.salida,
            m.concepto,
            m.orden_pago_id,
            m.cheque_id,
            m.transferencia_id,
            m.anula_a,
            m.registrado_por,
            m.pos_cobro_id,
            m.gasto,
            m.iva,
            m.ticket_pago_id
           FROM fin.movimiento_tes m
          WHERE m.tipo <> 'anulacion'::text AND NOT (EXISTS ( SELECT 1
                   FROM fin.movimiento_tes a
                  WHERE a.anula_a = m.id))
        )
 SELECT i.sede_id,
    t.dia,
    ( SELECT rubro.id
           FROM fin.rubro
          WHERE rubro.clave = 'ventas'::text) AS rubro_id,
    sum(COALESCE(t.total, it.vendido, 0::numeric))::numeric(16,2) AS importe,
    'ventas'::text AS origen,
    NULL::bigint AS movimiento_id,
    'Ventas de '::text || i.nombre AS concepto,
    i.id AS integracion_id,
    NULL::uuid AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM pos.ticket t
     JOIN pos.integracion i ON i.id = t.integracion_id
     JOIN org.sede s ON s.id = i.sede_id
     LEFT JOIN LATERAL ( SELECT sum(COALESCE(x.importe, x.cantidad * x.precio)) AS vendido
           FROM pos.ticket_item x
          WHERE x.ticket_id = t.id AND NOT x.anulado) it ON true
  WHERE t.estado = 'cerrado'::text
  GROUP BY i.sede_id, t.dia, i.nombre, i.id, s.sociedad_id
UNION ALL
 SELECT kc.sede_id,
    kc.dia,
    ( SELECT rubro.id
           FROM fin.rubro
          WHERE rubro.clave = 'cmv'::text) AS rubro_id,
    sum(kc.valor)::numeric(16,2) AS importe,
    'cmv'::text AS origen,
    NULL::bigint AS movimiento_id,
    'Consumo teórico de lo vendido'::text AS concepto,
    NULL::uuid AS integracion_id,
    NULL::uuid AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM kardex_concepto kc
     LEFT JOIN org.sede s ON s.id = kc.sede_id
  WHERE kc.concepto = 'teorico'::text AND kc.valor IS NOT NULL
  GROUP BY kc.sede_id, kc.dia, s.sociedad_id
UNION ALL
 SELECT sd.sede_id,
    COALESCE(tv.dia, m.fecha) AS dia,
        CASE
            WHEN rp.movimiento_id IS NOT NULL THEN rp.rubro_id
            WHEN m.tipo = 'arqueo'::text AND k.rubro_id IS NULL THEN ( SELECT rubro.id
               FROM fin.rubro
              WHERE rubro.clave = 'dif_caja'::text)
            ELSE fin.rubro_de(k.rubro_id, m.gasto, m.concepto)
        END AS rubro_id,
        CASE
            WHEN rp.movimiento_id IS NOT NULL THEN round((m.entrada - m.salida) * rp.f1, 2) - round((m.entrada - m.salida) * rp.f0, 2)
            ELSE m.entrada - m.salida
        END AS importe,
    'movimiento'::text AS origen,
    m.id AS movimiento_id,
    m.concepto,
    COALESCE(iv.id, co.integracion_id) AS integracion_id,
    tv.id AS ticket_id,
    m.pos_cobro_id AS cobro_id,
    k.comercio_id,
        CASE
            WHEN sd.sede_id IS NOT NULL THEN ( SELECT s.sociedad_id
               FROM org.sede s
              WHERE s.id = sd.sede_id)
            ELSE cu.sociedad_id
        END AS sociedad_id,
    NULL::uuid AS comprobante_id
   FROM vivos m
     JOIN fin.cuenta cu ON cu.id = m.cuenta_id
     LEFT JOIN fin.clasificacion k ON k.movimiento_id = m.id
     LEFT JOIN fin.reparto_pago rp ON rp.movimiento_id = m.id AND k.movimiento_id IS NULL
     LEFT JOIN fin.rubro rr ON rr.id = rp.rubro_id
     LEFT JOIN pos.ticket_pago tp ON tp.id = m.ticket_pago_id
     LEFT JOIN pos.ticket tv ON tv.id = tp.ticket_id
     LEFT JOIN pos.integracion iv ON iv.id = tv.integracion_id
     LEFT JOIN pos.cobro co ON co.id = m.pos_cobro_id
     LEFT JOIN pos.integracion ic ON ic.id = co.integracion_id
     CROSS JOIN LATERAL ( SELECT COALESCE(
                CASE
                    WHEN rr.del_centro THEN ( SELECT sc.id
                       FROM org.sede sc
                      WHERE sc.es_central)
                    ELSE NULL::uuid
                END, k.sede_id, iv.sede_id, ic.sede_id,
                CASE
                    WHEN cu.sociedad_id IS NULL OR cu.tipo = 'caja'::text THEN cu.sede_id
                    ELSE NULL::uuid
                END) AS sede_id) sd
  WHERE (m.tipo = ANY (ARRAY['ingreso'::text, 'egreso'::text, 'arqueo'::text])) AND NOT (m.gasto IS NULL AND m.concepto = 'Saldo de apertura según extracto'::text) AND NOT (EXISTS ( SELECT 1
           FROM fin.lote l
          WHERE l.costo_movimiento_id = m.id))
UNION ALL
 SELECT i.sede_id,
    t.dia,
    ( SELECT rubro.id
           FROM fin.rubro
          WHERE rubro.clave = 'comision'::text) AS rubro_id,
    - (p.importe - p.neto) AS importe,
    'lote'::text AS origen,
    l.costo_movimiento_id AS movimiento_id,
    'Costo de cobro · venta '::text || COALESCE(t.id_externo, ''::text) AS concepto,
    i.id AS integracion_id,
    t.id AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM fin.lote l
     JOIN vivos cm ON cm.id = l.costo_movimiento_id
     JOIN pos.ticket_pago p ON p.lote_id = l.id
     JOIN pos.ticket t ON t.id = p.ticket_id
     JOIN pos.integracion i ON i.id = t.integracion_id
     JOIN org.sede s ON s.id = i.sede_id
  WHERE p.neto IS NOT NULL AND p.importe <> p.neto
UNION ALL
 SELECT i.sede_id,
    t.dia,
    ( SELECT rubro.id
           FROM fin.rubro
          WHERE rubro.clave = 'dif_acreditacion'::text) AS rubro_id,
    d.dif AS importe,
    'acreditacion'::text AS origen,
    d.mov AS movimiento_id,
    d.concepto,
    i.id AS integracion_id,
    t.id AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM ( SELECT x.transferencia_id,
            sum(x.entrada) - sum(x.salida) AS dif,
            min(x.id) AS mov,
            max(x.concepto) AS concepto,
            (array_agg(x.ticket_pago_id) FILTER (WHERE x.ticket_pago_id IS NOT NULL))[1] AS pago
           FROM vivos x
          WHERE x.tipo = 'transferencia'::text AND x.transferencia_id IS NOT NULL
          GROUP BY x.transferencia_id
         HAVING sum(x.entrada) <> sum(x.salida)) d
     JOIN pos.ticket_pago p ON p.id = d.pago
     JOIN pos.ticket t ON t.id = p.ticket_id
     JOIN pos.integracion i ON i.id = t.integracion_id
     JOIN org.sede s ON s.id = i.sede_id
UNION ALL
 SELECT i.sede_id,
    c.dia,
    ( SELECT rubro.id
           FROM fin.rubro
          WHERE rubro.clave = 'dif_cobro'::text) AS rubro_id,
    c.diferencia AS importe,
    'cobro'::text AS origen,
    NULL::bigint AS movimiento_id,
    'Diferencia de cobro: '::text || COALESCE(c.motivo_diferencia, ''::text) AS concepto,
    i.id AS integracion_id,
    NULL::uuid AS ticket_id,
    c.id AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM pos.cobro c
     JOIN pos.integracion i ON i.id = c.integracion_id
     JOIN org.sede s ON s.id = i.sede_id
  WHERE c.diferencia IS NOT NULL AND c.diferencia <> 0::numeric AND (EXISTS ( SELECT 1
           FROM vivos m
          WHERE m.pos_cobro_id = c.id))
UNION ALL
 SELECT a.sede_id,
    a.dia,
    a.rubro_id,
    a.importe,
    'ajuste'::text AS origen,
    NULL::bigint AS movimiento_id,
    a.concepto,
    NULL::uuid AS integracion_id,
    NULL::uuid AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    s.sociedad_id,
    NULL::uuid AS comprobante_id
   FROM fin.ajuste_resultado a
     JOIN org.sede s ON s.id = a.sede_id
UNION ALL
 SELECT CASE WHEN ru.del_centro THEN ( SELECT sc.id FROM org.sede sc WHERE sc.es_central) END AS sede_id,
    c.fecha AS dia,
    w.rubro_id,
    (CASE WHEN c.tipo = 'nota_credito' THEN 1 ELSE -1 END * (round(b.base * w.f1, 2) - round(b.base * w.f0, 2)))::numeric(16,2) AS importe,
    'comprobante'::text AS origen,
    NULL::bigint AS movimiento_id,
    CASE c.tipo WHEN 'factura' THEN 'Factura ' WHEN 'nota_credito' THEN 'Nota de crédito ' ELSE 'Nota de débito ' END || c.letra || ' '
      || lpad(c.punto_venta::text, 5, '0') || '-' || lpad(c.numero::text, 8, '0') || ' · ' || v.nombre AS concepto,
    NULL::uuid AS integracion_id,
    NULL::uuid AS ticket_id,
    NULL::uuid AS cobro_id,
    NULL::uuid AS comercio_id,
    c.sociedad_id,
    c.id AS comprobante_id
   FROM fin.comprobante c
     JOIN logic.proveedor v ON v.id = c.proveedor_id
     -- Lo que ya entra por un egreso vinculado (pago sin factura documentado después) no se cuenta dos veces.
     CROSS JOIN LATERAL ( SELECT c.total - COALESCE(( SELECT sum(pp.importe) FROM fin.pago_previo pp WHERE pp.comprobante_id = c.id), 0) AS base) b
     CROSS JOIN LATERAL ( SELECT q.rubro_id,
            (q.acum - q.peso) / q.total AS f0,
            q.acum / q.total AS f1
           FROM ( SELECT p.rubro_id, p.peso,
                    sum(p.peso) OVER () AS total,
                    sum(p.peso) OVER (ORDER BY p.rubro_id NULLS LAST ROWS UNBOUNDED PRECEDING) AS acum
                   FROM ( SELECT COALESCE(ci.rubro_id, ca.rubro_id) AS rubro_id, sum(ci.importe) AS peso
                           FROM fin.comprobante_item ci
                             LEFT JOIN logic.producto pr ON pr.id = ci.producto_id
                             LEFT JOIN logic.categoria ca ON ca.id = pr.categoria_id
                          WHERE ci.comprobante_id = c.id AND NOT c.sin_detalle
                          GROUP BY 1
                         HAVING sum(ci.importe) > 0
                        UNION ALL
                         SELECT c.rubro_id, 1
                          WHERE c.sin_detalle) p) q
          WHERE q.total > 0) w
     LEFT JOIN fin.rubro ru ON ru.id = w.rubro_id
  WHERE c.estado = 'registrado' AND b.base > 0
    AND NOT (EXISTS ( SELECT 1 FROM fin.liquidacion_comprobante lc WHERE lc.comprobante_id = c.id));

CREATE OR REPLACE VIEW fin.resultado_comercio AS
 WITH r AS (
         SELECT x.sede_id,
            x.dia,
            x.rubro_id,
            x.importe,
            x.origen,
            x.movimiento_id,
            x.concepto,
            x.integracion_id,
            x.ticket_id,
            x.cobro_id,
            x.comercio_id,
            x.sociedad_id,
            x.comprobante_id,
            (date_trunc('month'::text, (x.dia)::timestamp with time zone))::date AS mes,
            (EXISTS ( SELECT 1
                   FROM org.comercio c
                  WHERE ((c.sede_id = x.sede_id) AND c.activo))) AS con,
            ((x.sede_id IS NULL) AND (x.sociedad_id IS NOT NULL)) AS soc
           FROM fin.resultado x
        ), pd AS (
         SELECT comercio_peso_dia.integracion_id,
            comercio_peso_dia.sede_id,
            comercio_peso_dia.dia,
            comercio_peso_dia.comercio_id,
            comercio_peso_dia.peso
           FROM pos.comercio_peso_dia
        ), vm AS (
         SELECT r_1.sede_id,
            r_1.mes,
            pd.comercio_id,
            sum((r_1.importe * pd.peso)) AS v
           FROM (r r_1
             JOIN pd ON (((pd.integracion_id = r_1.integracion_id) AND (pd.dia = r_1.dia))))
          WHERE (r_1.origen = 'ventas'::text)
          GROUP BY r_1.sede_id, r_1.mes, pd.comercio_id
        ), pm AS (
         SELECT vm.sede_id,
            vm.mes,
            vm.comercio_id,
            (vm.v / NULLIF(sum(vm.v) OVER (PARTITION BY vm.sede_id, vm.mes), (0)::numeric)) AS peso
           FROM vm
        ), vs AS (
         SELECT s.sociedad_id,
            vm.mes,
            vm.comercio_id,
            sum(vm.v) AS v
           FROM (vm
             JOIN org.sede s ON ((s.id = vm.sede_id)))
          WHERE (s.sociedad_id IS NOT NULL)
          GROUP BY s.sociedad_id, vm.mes, vm.comercio_id
        ), ps AS (
         SELECT vs.sociedad_id,
            vs.mes,
            vs.comercio_id,
            (vs.v / NULLIF(sum(vs.v) OVER (PARTITION BY vs.sociedad_id, vs.mes), (0)::numeric)) AS peso
           FROM vs
        ), cc AS (
         SELECT p.cobro_id,
            (x.value ->> 'concepto'::text) AS concepto,
            c.id AS comercio_id,
            sum(((x.value ->> 'importe'::text))::numeric) AS v
           FROM ((((pos.ticket_pago p
             JOIN pos.ticket t ON ((t.id = p.ticket_id)))
             JOIN pos.integracion i ON ((i.id = t.integracion_id)))
             LEFT JOIN org.comercio c ON (((c.sede_id = i.sede_id) AND c.activo AND (t.tienda = ANY (c.tiendas)))))
             CROSS JOIN LATERAL jsonb_array_elements(p.costos) x(value))
          WHERE ((p.costos IS NOT NULL) AND (p.cobro_id IS NOT NULL))
          GROUP BY p.cobro_id, (x.value ->> 'concepto'::text), c.id
        ), ccp AS (
         SELECT cc.cobro_id,
            cc.concepto,
            cc.comercio_id,
            (cc.v / NULLIF(sum(cc.v) OVER (PARTITION BY cc.cobro_id, cc.concepto), (0)::numeric)) AS peso
           FROM cc
        )
 SELECT r.sede_id,
    r.dia,
    r.rubro_id,
    ((r.importe * a.peso))::numeric(16,2) AS importe,
    r.origen,
    r.movimiento_id,
    r.concepto,
    a.comercio_id,
    a.peso,
    a.regla,
    r.sociedad_id,
    r.comprobante_id
   FROM (r
     CROSS JOIN LATERAL ( SELECT z.comercio_id,
            z.peso,
            z.regla
           FROM ( SELECT y.comercio_id,
                    y.peso,
                    y.prio,
                    y.regla,
                    min(y.prio) OVER () AS mejor
                   FROM ( SELECT NULL::uuid AS comercio_id,
                            (1)::numeric AS peso,
                            0 AS prio,
                            'sin comercios'::text AS regla
                          WHERE ((NOT r.con) AND (NOT r.soc))
                        UNION ALL
                         SELECT r.comercio_id,
                            1,
                            1,
                            'elegido'::text
                          WHERE (r.con AND (r.comercio_id IS NOT NULL))
                        UNION ALL
                         SELECT c.id,
                            1,
                            2,
                            'tienda'::text
                           FROM (pos.ticket t
                             JOIN org.comercio c ON (((c.sede_id = r.sede_id) AND c.activo AND (t.tienda = ANY (c.tiendas)))))
                          WHERE (r.con AND (t.id = r.ticket_id))
                        UNION ALL
                         SELECT ccp.comercio_id,
                            ccp.peso,
                            3,
                            'pedidos'::text
                           FROM ccp
                          WHERE (r.con AND (r.origen = 'movimiento'::text) AND (ccp.cobro_id = r.cobro_id) AND (r.concepto ~~ (ccp.concepto || ' · %'::text)) AND (ccp.peso IS NOT NULL))
                        UNION ALL
                         SELECT pd.comercio_id,
                            pd.peso,
                            4,
                            'dia'::text
                           FROM pd
                          WHERE (r.con AND (pd.integracion_id = r.integracion_id) AND (pd.dia = r.dia))
                        UNION ALL
                         SELECT NULL::uuid,
                            ((1)::numeric - sum(pd.peso)),
                            4,
                            'dia'::text
                           FROM pd
                          WHERE (r.con AND (pd.integracion_id = r.integracion_id) AND (pd.dia = r.dia))
                         HAVING (sum(pd.peso) < 0.999999)
                        UNION ALL
                         SELECT pm.comercio_id,
                            pm.peso,
                            5,
                            'mes'::text
                           FROM pm
                          WHERE (r.con AND (pm.sede_id = r.sede_id) AND (pm.mes = r.mes) AND (pm.peso IS NOT NULL))
                        UNION ALL
                         SELECT ps.comercio_id,
                            ps.peso,
                            5,
                            'sociedad'::text
                           FROM ps
                          WHERE (r.soc AND (ps.sociedad_id = r.sociedad_id) AND (ps.mes = r.mes) AND (ps.peso IS NOT NULL))
                        UNION ALL
                         SELECT NULL::uuid,
                            1,
                            6,
                            'sin datos'::text
                          WHERE (r.con OR r.soc)) y) z
          WHERE (z.prio = z.mejor)) a);
