-- Rubro de un comprobante sin detalle (pedido de Fer, 11/12/2026).
-- Un comprobante "sin detalle" no tiene renglones, y el pago de un comprobante se reparte entre los rubros de sus renglones
-- (fin.reparto_pago): sin renglones, sus pagos no entraban en ninguna línea del estado de resultados, ni como "sin clasificar".
-- En diciembre eran las 21 órdenes de pago del mes ($17,8 M). Ahora un comprobante sin detalle lleva un rubro, y su pago va entero ahí.

ALTER TABLE fin.comprobante ADD COLUMN rubro_id uuid REFERENCES fin.rubro(id);
ALTER TABLE fin.comprobante ADD CONSTRAINT comprobante_rubro_sin_detalle_ck CHECK (rubro_id IS NULL OR sin_detalle);
COMMENT ON COLUMN fin.comprobante.rubro_id IS 'Rubro de un comprobante sin detalle: su pago va entero a este rubro (fin.reparto_pago).';

CREATE OR REPLACE VIEW fin.reparto_pago AS
  WITH aplicado AS (
    SELECT m.id AS movimiento_id, a.comprobante_id, a.importe
      FROM fin.movimiento_tes m JOIN fin.orden_pago_aplicacion a ON a.orden_pago_id = m.orden_pago_id
     WHERE m.tipo = ANY (ARRAY['pago'::text, 'debito_cheque'::text])
    UNION ALL
    SELECT pp.movimiento_id, pp.comprobante_id, pp.importe FROM fin.pago_previo pp
  ), pesos AS (
    SELECT movimiento_id, rubro_id, sum(peso) AS peso FROM (
      SELECT ap.movimiento_id, COALESCE(ci.rubro_id, ca.rubro_id) AS rubro_id,
             CASE WHEN c.tipo = 'nota_credito' THEN -1 ELSE 1 END::numeric * ap.importe * ci.importe / t.neto AS peso
        FROM aplicado ap
        JOIN fin.comprobante c ON c.id = ap.comprobante_id
        JOIN LATERAL (SELECT sum(x.importe) AS neto FROM fin.comprobante_item x WHERE x.comprobante_id = c.id) t ON t.neto > 0
        JOIN fin.comprobante_item ci ON ci.comprobante_id = c.id
        LEFT JOIN logic.producto p ON p.id = ci.producto_id
        LEFT JOIN logic.categoria ca ON ca.id = p.categoria_id
      UNION ALL
      -- Sin detalle: lo aplicado, entero al rubro del comprobante.
      SELECT ap.movimiento_id, c.rubro_id, CASE WHEN c.tipo = 'nota_credito' THEN -1 ELSE 1 END::numeric * ap.importe
        FROM aplicado ap JOIN fin.comprobante c ON c.id = ap.comprobante_id
       WHERE c.sin_detalle AND c.rubro_id IS NOT NULL
    ) x GROUP BY movimiento_id, rubro_id
  ), tot AS (
    SELECT movimiento_id, rubro_id, peso,
           sum(peso) OVER (PARTITION BY movimiento_id) AS total,
           sum(peso) OVER (PARTITION BY movimiento_id ORDER BY rubro_id ROWS UNBOUNDED PRECEDING) AS acum
      FROM pesos
  )
  SELECT movimiento_id, rubro_id, (acum - peso) / total AS f0, acum / total AS f1
    FROM tot WHERE total > 0;

-- Los que ya están: el rubro habitual del proveedor (el de más importe en sus comprobantes con detalle registrados); Edesur y
-- SevenVinoteca, que no tienen historia, como dijo Fer. Los registrados se tocan habilitando la edición de cada uno en esta transacción.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.id, COALESCE(
             (SELECT COALESCE(i.rubro_id, ca.rubro_id)
                FROM fin.comprobante c2 JOIN fin.comprobante_item i ON i.comprobante_id = c2.id
                LEFT JOIN logic.producto pr ON pr.id = i.producto_id LEFT JOIN logic.categoria ca ON ca.id = pr.categoria_id
               WHERE c2.proveedor_id = c.proveedor_id AND c2.estado = 'registrado' AND COALESCE(i.rubro_id, ca.rubro_id) IS NOT NULL
               GROUP BY 1 ORDER BY sum(i.importe) DESC NULLS LAST LIMIT 1),
             CASE p.nombre WHEN 'Edesur' THEN (SELECT id FROM fin.rubro WHERE nombre = 'Luz')
                           WHEN 'SevenVinoteca' THEN (SELECT id FROM fin.rubro WHERE nombre = 'Mercadería · Bebidas con alcohol') END) AS rubro
      FROM fin.comprobante c JOIN logic.proveedor p ON p.id = c.proveedor_id
     WHERE c.sin_detalle AND c.estado <> 'anulado' AND c.rubro_id IS NULL
  LOOP
    CONTINUE WHEN r.rubro IS NULL;
    PERFORM set_config('fin.edita_registrado', r.id::text, true);
    UPDATE fin.comprobante SET rubro_id = r.rubro WHERE id = r.id;
  END LOOP;
  PERFORM set_config('fin.edita_registrado', '', true);
END $$;
