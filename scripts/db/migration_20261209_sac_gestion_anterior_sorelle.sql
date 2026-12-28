-- Parte del SAC pagado el 18/12/2026 en SORELLE BODEGON Y SUSHI ($3.425.000) corresponde a la gestión anterior y la gestión anterior se
-- la devolvió a los socios (Fer, 28/12/2026; como la semana de PedidosYa del 28/09). Los pagos a cada colaborador no cambian: cobraron
-- el SAC completo. Se asienta, el 18/12, el recupero como ingreso de CAJA MAYOR EFECTIVO en el rubro "SAC y vacaciones" (resta del gasto)
-- y, el mismo día, la transferencia de la caja a PRÉSTAMOS DE SOCIOS (la plata la recibieron los socios: baja lo que se les debe). La
-- caja no cambia.
DO $$
DECLARE caja uuid; soc uuid; mov bigint;
  concepto text := 'SAC de la gestión anterior devuelto a los socios (SORELLE BODEGON Y SUSHI)';
BEGIN
  SELECT c.id INTO caja FROM fin.cuenta c WHERE c.activa AND fin.es_caja_mayor(c.id) LIMIT 1;
  SELECT id INTO soc FROM fin.cuenta WHERE tipo = 'socios' AND activa;
  IF caja IS NULL OR soc IS NULL THEN RAISE EXCEPTION 'Falta la caja mayor o la cuenta de préstamos de socios.'; END IF;
  INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto)
  VALUES ('2026-12-18', caja, 'ingreso', 3425000, 0, 'Recupero: ' || concepto) RETURNING id INTO mov;
  INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id)
  VALUES (mov, (SELECT id FROM fin.rubro WHERE clave = 'sac_vacaciones'),
          (SELECT id FROM org.sede WHERE nombre = 'SORELLE BODEGON Y SUSHI'));
  PERFORM fin.transferir(caja, soc, 3425000, '2026-12-18', 'Devolución a los socios · ' || concepto);
END $$;
