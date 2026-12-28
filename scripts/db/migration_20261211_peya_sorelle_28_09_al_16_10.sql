-- La semana del 28/09 al 04/10 de PedidosYa SORELLE la cobró la gestión anterior. El egreso que vacía "PEDIDOSYA SORELLE a acreditar"
-- ("No es resultado") estaba el 28/11, el día que se registró, y aparecía en el flujo de efectivo de noviembre. Va el 16/10, el día que
-- PedidosYa pagó esa semana (la fecha del lote y de la liquidación), así todo queda en octubre (Fer, 28/12/2026). Se anula el del 28/11
-- (la anulación, el mismo día) y se asienta otro igual el 16/10; el lote de la semana pasa al nuevo.
DO $$
DECLARE v fin.movimiento_tes; nuevo bigint;
BEGIN
  SELECT * INTO v FROM fin.movimiento_tes WHERE id = 30645;
  IF v.salida <> 2723704.86 OR v.fecha <> '2026-11-28' OR EXISTS (SELECT 1 FROM fin.movimiento_tes WHERE anula_a = 30645) THEN
    RAISE EXCEPTION 'El egreso 30645 no es el esperado.';
  END IF;
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
  VALUES (v.fecha, v.cuenta_id, 'anulacion', v.salida, 0, 'Anula (pasa al 16/10, el día del pago de la semana): ' || v.concepto, v.id);
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto)
  VALUES ('2026-10-16', v.cuenta_id, 'egreso', 0, v.salida, v.concepto) RETURNING id INTO nuevo;
  INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id, comercio_id)
  SELECT nuevo, rubro_id, sede_id, comercio_id FROM fin.clasificacion WHERE movimiento_id = v.id;
  UPDATE fin.lote SET movimiento_id = nuevo WHERE movimiento_id = v.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No se encontró el lote de la semana.'; END IF;
END $$;
