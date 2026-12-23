-- Los socios le prestan a la sociedad y es ella la que paga (criterio de Fer, 23/12/2026). Un gasto pagado con plata de los socios no
-- sale de PRÉSTAMOS DE SOCIOS: la plata entra a la caja (si no pasó por un banco, es efectivo: CAJA MAYOR EFECTIVO) con una
-- transferencia desde PRÉSTAMOS DE SOCIOS y en el mismo día sale de la caja el gasto. El saldo de la caja no cambia y queda todo a la
-- vista: el préstamo en el flujo y el gasto en la caja.
--
-- 1) fin.prestamo_socios_a_caja: asienta el préstamo a la caja mayor y devuelve la caja, para registrar ahí el pago.
-- 2) PRÉSTAMOS DE SOCIOS sólo se mueve por transferencias (o la anulación de lo viejo): la base rechaza un ingreso o egreso suelto.
-- 3) Los 16 gastos que desde el 01/10 salían directo de PRÉSTAMOS DE SOCIOS (los saldos de Fudo "pagados por los socios" y tres
--    adelantos de diciembre, $28.131.231) se rehacen así: se anula el egreso, se asienta la transferencia a la caja mayor y el egreso
--    de la caja con la misma fecha, concepto y clasificación; el comprobante X que pagaba y el pago al colaborador pasan al egreso
--    nuevo. Lo de antes del 01/10 (la deuda de apertura) queda como está.

CREATE OR REPLACE FUNCTION fin.prestamo_socios_a_caja(p_importe numeric, p_fecha date, p_concepto text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE soc uuid; caja uuid;
BEGIN
  SELECT id INTO soc FROM fin.cuenta WHERE tipo = 'socios' AND activa;
  SELECT c.id INTO caja FROM fin.cuenta c WHERE c.activa AND fin.es_caja_mayor(c.id) LIMIT 1;
  IF soc IS NULL OR caja IS NULL THEN RAISE EXCEPTION 'Falta la cuenta de préstamos de socios o la caja mayor.'; END IF;
  PERFORM fin.transferir(soc, caja, p_importe, p_fecha, 'Préstamo de los socios para pagar · ' || p_concepto);
  RETURN caja;
END $$;
COMMENT ON FUNCTION fin.prestamo_socios_a_caja(numeric, date, text) IS
  'Los socios le prestan a la sociedad: transfiere de PRÉSTAMOS DE SOCIOS a la caja mayor y devuelve la caja, de donde sale el pago.';

CREATE OR REPLACE FUNCTION fin.socios_solo_transferencias() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.transferencia_id IS NULL AND NEW.anula_a IS NULL AND (SELECT tipo FROM fin.cuenta WHERE id = NEW.cuenta_id) = 'socios' THEN
    RAISE EXCEPTION 'Los socios le prestan a la sociedad y es ella la que paga: un gasto pagado con plata de los socios se registra en la caja, con el préstamo de los socios a la caja.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER movimiento_tes_socios BEFORE INSERT ON fin.movimiento_tes FOR EACH ROW EXECUTE FUNCTION fin.socios_solo_transferencias();

DO $$
DECLARE m record; caja uuid; nuevo bigint; n int := 0; tot numeric := 0;
BEGIN
  FOR m IN SELECT x.* FROM fin.movimiento_tes x JOIN fin.cuenta c ON c.id = x.cuenta_id
            WHERE c.tipo = 'socios' AND x.tipo = 'egreso' AND x.transferencia_id IS NULL AND x.anula_a IS NULL AND x.fecha >= '2026-10-01'
              AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id)
            ORDER BY x.fecha, x.id LOOP
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
    VALUES (m.fecha, m.cuenta_id, 'anulacion', m.salida, m.entrada, 'Anula (lo paga la caja con el préstamo de los socios): ' || m.concepto, m.id);
    caja := fin.prestamo_socios_a_caja(m.salida, m.fecha, m.concepto);
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto)
    VALUES (m.fecha, caja, 'egreso', 0, m.salida, m.concepto) RETURNING id INTO nuevo;
    INSERT INTO fin.clasificacion (movimiento_id, rubro_id, sede_id, regla_id, comercio_id)
    SELECT nuevo, rubro_id, sede_id, regla_id, comercio_id FROM fin.clasificacion WHERE movimiento_id = m.id;
    UPDATE fin.pago_previo SET movimiento_id = nuevo WHERE movimiento_id = m.id;
    UPDATE rrhh.pago SET movimiento_id = nuevo WHERE movimiento_id = m.id;
    n := n + 1; tot := tot + m.salida;
  END LOOP;
  IF n <> 16 OR tot <> 28131231 THEN RAISE EXCEPTION 'Se esperaban 16 gastos por 28.131.231 y fueron % por %', n, tot; END IF;
END $$;
