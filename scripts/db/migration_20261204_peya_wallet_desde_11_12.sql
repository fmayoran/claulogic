-- La billetera de PedidosYa de SORELLE (PEYA WALLET) arrancó en cero el 11/12/2026, no el 18/12 (Fer, 26/12/2026, con el primer
-- archivo de movimientos): el pago del 11/12 (semana del 23/11, $2.108.532,10) y la transferencia de $150.000 a BRUBANK
-- (CORTAFUEGO S R L) del 15/12 salieron de la billetera y estaban en SANTANDER.
-- 1. El lote del 11/12: se anulan su acreditación en SANTANDER y su diferencia, y se vuelve a confirmar en PEYA WALLET por lo que
--    llegó exacto (con los centavos que tiene el archivo); la diferencia con lo liquidado pasa de $99.356,57 a $99.356,47.
-- 2. La transferencia del 15/12: se saca la conciliación de su pata de BRUBANK, se anulan las dos patas y se rehace desde PEYA
--    WALLET, conciliando la pata nueva de BRUBANK con la misma línea del extracto.
DO $$
DECLARE
  w uuid := (SELECT id FROM fin.cuenta WHERE nombre = 'PEYA WALLET');
  lo fin.lote; pend uuid; tr uuid; ent bigint; dif bigint; b_linea bigint; nb bigint; m record;
BEGIN
  IF w IS NULL THEN RAISE EXCEPTION 'Falta PEYA WALLET'; END IF;
  SELECT l.* INTO lo FROM fin.lote l WHERE l.movimiento_id = 35030;
  IF lo.id IS NULL OR lo.neto <> 2207888.57 THEN RAISE EXCEPTION 'El lote del 11/12 no está como se esperaba'; END IF;
  SELECT cuenta_id INTO pend FROM fin.procesador WHERE id = lo.procesador_id;
  IF EXISTS (SELECT 1 FROM fin.conciliacion WHERE movimiento_id IN (35029, 35030, 35031, 35040)) THEN RAISE EXCEPTION 'Algo ya está conciliado'; END IF;

  -- 1. Anular lo del lote y volver a confirmarlo en la billetera.
  FOR m IN SELECT * FROM fin.movimiento_tes WHERE id IN (35029, 35030, 35031) LOOP
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a)
    VALUES (current_date, m.cuenta_id, 'anulacion', m.salida, m.entrada,
            'Anula: ' || m.concepto || ' — llegó a PEYA WALLET, no a SANTANDER', m.transferencia_id, m.id);
  END LOOP;
  UPDATE fin.lote SET movimiento_id = NULL, costo_movimiento_id = NULL WHERE id = lo.id;
  tr := gen_random_uuid();
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id)
  VALUES ('2026-12-11', pend, 'transferencia', 2108532.10, 'Lote PEDIDOSYA SORELLE del 2026-12-11 · 100 cobro(s)', tr);
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id)
  VALUES ('2026-12-11', w, 'transferencia', 2108532.10, 'Lote PEDIDOSYA SORELLE del 2026-12-11 · 100 cobro(s)', tr) RETURNING id INTO ent;
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto)
  VALUES ('2026-12-11', pend, 'egreso', lo.neto - 2108532.10,
          (SELECT concepto FROM fin.movimiento_tes WHERE id = 35031)) RETURNING id INTO dif;
  INSERT INTO fin.clasificacion (movimiento_id, rubro_id) SELECT dif, id FROM fin.rubro WHERE clave = 'dif_acreditacion';
  UPDATE fin.lote SET movimiento_id = ent WHERE id = lo.id;

  -- 2. La transferencia a BRUBANK del 15/12, desde la billetera.
  SELECT linea_id INTO b_linea FROM fin.conciliacion WHERE movimiento_id = 35041;
  DELETE FROM fin.conciliacion WHERE movimiento_id = 35041;
  FOR m IN SELECT * FROM fin.movimiento_tes WHERE id IN (35040, 35041) LOOP
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, transferencia_id, anula_a)
    VALUES (current_date, m.cuenta_id, 'anulacion', m.salida, m.entrada,
            'Anula: ' || m.concepto || ' — salió de PEYA WALLET, no de SANTANDER', m.transferencia_id, m.id);
  END LOOP;
  tr := gen_random_uuid();
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, transferencia_id)
  VALUES ('2026-12-15', w, 'transferencia', 150000, 'Transferencia entre cuentas', tr);
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, concepto, transferencia_id)
  VALUES ('2026-12-15', (SELECT cuenta_id FROM fin.movimiento_tes WHERE id = 35041), 'transferencia', 150000, 'Transferencia entre cuentas', tr)
  RETURNING id INTO nb;
  IF b_linea IS NOT NULL THEN INSERT INTO fin.conciliacion (linea_id, movimiento_id) VALUES (b_linea, nb); END IF;
END $$;
