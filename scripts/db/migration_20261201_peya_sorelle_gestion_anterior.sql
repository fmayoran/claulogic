-- La liquidación de PedidosYa SORELLE del 28/09 al 04/10 no es de nuestra gestión (Fer, 23/12/2026): la cobró la gestión anterior
-- (la semana se marcó "cobrada fuera de la gestión" el 28/11 y lo que había en "a acreditar" salió como "No es resultado"). Pero las
-- ventas del 01 al 04/10 de esos pedidos y sus costos seguían sumando en el estado de resultados (+$2.723.704,86). Se compensan con
-- ajustes de resultado sin plata, día por día, local por local y rubro por rubro (ventas y costos de PedidosYa), así no son ingreso
-- ni costo nuestro. La tesorería no cambia (lo de "a acreditar" ya entraba y salía en cero). Los pedidos siguen en el tablero de ventas.
DO $$
DECLARE tot numeric;
BEGIN
  INSERT INTO fin.ajuste_resultado (sede_id, dia, rubro_id, importe, concepto)
  SELECT f.sede_id, f.dia, f.rubro_id, -SUM(f.importe),
         'PedidosYa SORELLE del 28/09 al 04/10: liquidación cobrada por la gestión anterior, no es ingreso ni costo de esta gestión (Fer, 23/12/2026)'
    FROM fin.resultado f JOIN org.sede s ON s.id = f.sede_id
   WHERE f.dia BETWEEN '2026-10-01' AND '2026-10-04' AND f.origen IN ('ventas', 'movimiento')
     AND f.integracion_id IN (SELECT id FROM pos.integracion WHERE sistema = 'pedidosya')
     AND s.sociedad_id = (SELECT id FROM org.sociedad WHERE nombre ILIKE 'SORELLE%')
   GROUP BY f.sede_id, f.dia, f.rubro_id HAVING SUM(f.importe) <> 0;
  SELECT SUM(importe) INTO tot FROM fin.ajuste_resultado WHERE concepto LIKE 'PedidosYa SORELLE del 28/09 al 04/10:%';
  IF tot <> -2723704.86 THEN RAISE EXCEPTION 'Se esperaba compensar -2.723.704,86 y da %', tot; END IF;
END $$;
