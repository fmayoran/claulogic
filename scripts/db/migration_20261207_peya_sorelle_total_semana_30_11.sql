-- La liquidación de PedidosYa de SORELLE de la semana del 30/11 al 06/12 se cargó con un total del portal de $1.723.449, y el portal
-- (y lo que llegó a PEYA WALLET el 18/12) dice $1.729.448,99 (Fer, 26/12/2026). Se corrige el total: la diferencia con lo calculado
-- baja $5.999,99 (las tres "Diferencia con la liquidación" se anulan y se vuelven a asentar, cada una en proporción a lo que era) y el
-- lote, todavía esperado, pasa a $1.729.448,99, así la conciliación automática lo confirma contra la línea del 18/12.
DO $$
DECLARE
  lq fin.liquidacion; lo_id uuid; m record; tot numeric; nuevo_tot numeric; acum numeric := 0; n int; i int := 0; imp numeric; nid bigint;
BEGIN
  SELECT * INTO lq FROM fin.liquidacion WHERE id = '50f3e90b-564a-4afc-b4af-e447d006e0f7';
  IF lq.total <> 1723449.00 THEN RAISE EXCEPTION 'La liquidación no está como se esperaba'; END IF;
  IF (SELECT movimiento_id FROM fin.lote WHERE id = lq.lote_id) IS NOT NULL THEN RAISE EXCEPTION 'El lote ya está confirmado'; END IF;
  SELECT SUM(x.salida - x.entrada), COUNT(*) INTO tot, n
    FROM fin.liquidacion_costo c JOIN fin.movimiento_tes x ON x.id = c.movimiento_id
   WHERE c.liquidacion_id = lq.id AND x.concepto LIKE 'Diferencia con la liquidación%';
  IF tot <> 40757.12 OR n <> 3 THEN RAISE EXCEPTION 'Las diferencias no son las esperadas (%, %)', tot, n; END IF;
  nuevo_tot := tot - 5999.99;
  FOR m IN SELECT x.*, k.rubro_id, k.sede_id, k.comercio_id FROM fin.liquidacion_costo c JOIN fin.movimiento_tes x ON x.id = c.movimiento_id
             LEFT JOIN fin.clasificacion k ON k.movimiento_id = x.id
            WHERE c.liquidacion_id = lq.id AND x.concepto LIKE 'Diferencia con la liquidación%' ORDER BY x.id LOOP
    i := i + 1;
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
    VALUES (current_date, m.cuenta_id, 'anulacion', m.salida, m.entrada, 'Anula: ' || m.concepto || ' — el total del portal era $1.729.448,99', m.id);
    imp := CASE WHEN i = n THEN nuevo_tot - acum ELSE round((m.salida - m.entrada) * nuevo_tot / tot, 2) END;
    acum := acum + imp;
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto)
    VALUES (m.fecha, m.cuenta_id, 'egreso', 0, imp, replace(m.concepto, 'No Se', 'total del portal $1.729.448,99')) RETURNING id INTO nid;
    INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id, comercio_id) VALUES (nid, m.rubro_id, m.sede_id, m.comercio_id);
    INSERT INTO fin.liquidacion_costo (liquidacion_id, movimiento_id) VALUES (lq.id, nid);
  END LOOP;
  UPDATE fin.liquidacion SET total = 1729448.99, motivo = 'Total del portal corregido (se había cargado $1.723.449)' WHERE id = lq.id;
  UPDATE fin.lote SET neto = 1729448.99 WHERE id = lq.lote_id;
END $$;
