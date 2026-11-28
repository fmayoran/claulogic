-- Colaboradores (Fer, 28/11/2026): concepto "presentismo", y vuelta atrás de la primera asignación de pagos (Fer se equivocó y pidió
-- empezar de nuevo). Se sacan los 10 pagos asignados y los 7 colaboradores que se crearon al asignarlos, todos del 28/11, y cada
-- egreso vuelve al rubro y al local que tenía antes de asignarlo (tomados de la consulta de esa mañana: todos CORTAFUEGO PARRILLA;
-- 25963 en Sueldos y jornales, los demás en Eventuales y extras). No hay plata que mover: asignar sólo había cambiado la clasificación.
BEGIN;

ALTER TABLE rrhh.pago DROP CONSTRAINT pago_concepto_check;
ALTER TABLE rrhh.pago ADD CONSTRAINT pago_concepto_check
  CHECK (concepto IN ('sueldo', 'presentismo', 'adelanto', 'extra', 'sac', 'vacaciones', 'semana', 'jornal', 'liquidacion_final', 'otro'));

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM rrhh.pago;
  IF n <> 10 OR EXISTS (SELECT 1 FROM rrhh.pago WHERE movimiento_id NOT IN (25962, 25963, 25964, 25965, 26094, 26095, 26096, 26097, 26177, 26178)) THEN
    RAISE EXCEPTION 'Los pagos asignados no son los 10 esperados (hay %): revisar antes de resetear.', n;
  END IF;
END $$;

UPDATE fin.clasificacion cl
   SET rubro_id = (SELECT id FROM fin.rubro WHERE clave = CASE WHEN cl.movimiento_id = 25963 THEN 'sueldos' ELSE 'eventuales' END),
       sede_id = (SELECT id FROM org.sede WHERE nombre = 'CORTAFUEGO PARRILLA'), comercio_id = NULL, por = org.usuario_actual(), en = now()
 WHERE cl.movimiento_id IN (25962, 25963, 25964, 25965, 26094, 26095, 26096, 26097, 26177, 26178);

DELETE FROM rrhh.pago;
DELETE FROM rrhh.colaborador WHERE creado_en::date = '2026-11-28'
  AND nombre IN ('Pity Varela', 'Lautaro', 'Dilan', 'Florencia', 'Cristian', 'Daniel', 'Alcelmo');

COMMIT;
