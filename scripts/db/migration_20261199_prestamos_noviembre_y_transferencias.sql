-- Cuadre del disponible con PRÉSTAMOS DE SOCIOS (Fer, 23/12/2026).
-- 1) Los préstamos de los socios depositados en BRUBANK en noviembre seguían como ingresos en "Aportes, retiros y préstamos" (octubre
--    se pasó con la 20261167). Pasan a PRÉSTAMOS DE SOCIOS, también los dos chicos de Fernando Mayorano (Fer: también son préstamo):
--    se suelta la conciliación, se anula el ingreso y se asienta una transferencia de PRÉSTAMOS DE SOCIOS a BRUBANK el mismo día,
--    conciliada con la misma línea. La deuda con los socios sube $5.811.000.
-- 2) Dos transferencias de BRUBANK a otra cuenta propia estaban como un egreso y un ingreso sueltos con el rubro "Transferencias
--    propias" (inflaban entradas y salidas del flujo): se anulan los dos y se asienta la transferencia, conciliada con las dos líneas.
-- El disponible no cambia.
DO $$
DECLARE m record; tr uuid; soc uuid; n int := 0; tot numeric := 0;
  p record; s record; e record;
BEGIN
  SELECT id INTO soc FROM fin.cuenta WHERE tipo = 'socios';
  FOR m IN SELECT x.*, k.linea_id FROM fin.movimiento_tes x JOIN fin.conciliacion k ON k.movimiento_id = x.id
            WHERE x.id IN (25547, 25548, 30815, 30814) AND x.tipo = 'ingreso'
              AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id) LOOP
    DELETE FROM fin.conciliacion WHERE linea_id = m.linea_id AND movimiento_id = m.id;
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
    VALUES (m.fecha, m.cuenta_id, 'anulacion', m.salida, m.entrada, 'Anula (pasa a PRÉSTAMOS DE SOCIOS): ' || m.concepto, m.id);
    tr := fin.transferir(soc, m.cuenta_id, m.entrada, m.fecha, 'Transferencia desde PRÉSTAMOS DE SOCIOS · ' || m.concepto);
    INSERT INTO fin.conciliacion (linea_id, movimiento_id)
    SELECT m.linea_id, id FROM fin.movimiento_tes WHERE transferencia_id = tr AND cuenta_id = m.cuenta_id;
    n := n + 1; tot := tot + m.entrada;
  END LOOP;
  IF n <> 4 OR tot <> 5811000 THEN RAISE EXCEPTION 'Se esperaban 4 ingresos por 5.811.000 y fueron % por %', n, tot; END IF;

  n := 0;
  FOR p IN SELECT * FROM (VALUES (25854, 24200), (25855, 24197)) v(sal, ent) LOOP
    SELECT x.*, k.linea_id INTO s FROM fin.movimiento_tes x JOIN fin.conciliacion k ON k.movimiento_id = x.id
     WHERE x.id = p.sal AND x.tipo = 'egreso' AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id);
    SELECT x.*, k.linea_id INTO e FROM fin.movimiento_tes x JOIN fin.conciliacion k ON k.movimiento_id = x.id
     WHERE x.id = p.ent AND x.tipo = 'ingreso' AND NOT EXISTS (SELECT 1 FROM fin.movimiento_tes a WHERE a.anula_a = x.id);
    IF s.id IS NULL OR e.id IS NULL OR s.salida <> e.entrada OR s.fecha <> e.fecha THEN
      RAISE EXCEPTION 'El par % / % no está como se esperaba', p.sal, p.ent;
    END IF;
    DELETE FROM fin.conciliacion WHERE movimiento_id IN (s.id, e.id);
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, anula_a)
    VALUES (s.fecha, s.cuenta_id, 'anulacion', s.salida, s.entrada, 'Anula (era una transferencia entre cuentas propias): ' || s.concepto, s.id),
           (e.fecha, e.cuenta_id, 'anulacion', e.salida, e.entrada, 'Anula (era una transferencia entre cuentas propias): ' || e.concepto, e.id);
    tr := fin.transferir(s.cuenta_id, e.cuenta_id, s.salida, s.fecha,
      'Transferencia entre cuentas propias · ' || (SELECT nombre FROM fin.cuenta WHERE id = s.cuenta_id) || ' a ' || (SELECT nombre FROM fin.cuenta WHERE id = e.cuenta_id));
    INSERT INTO fin.conciliacion (linea_id, movimiento_id)
    SELECT CASE WHEN cuenta_id = s.cuenta_id THEN s.linea_id ELSE e.linea_id END, id FROM fin.movimiento_tes WHERE transferencia_id = tr;
    n := n + 1;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'Se esperaban 2 transferencias y fueron %', n; END IF;
END $$;
