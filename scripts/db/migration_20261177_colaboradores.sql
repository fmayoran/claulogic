-- Módulo de Colaboradores, primera parte: el padrón y los pagos (pedido de Fer, 28/11/2026). Por ahora la visión financiera: qué se
-- le pagó a cada uno, para cerrar tesorería y saber el disponible. Asistencia y liquidación vienen después.
-- Decisiones de Fer (28/11/2026):
--   * dos tipos de personal: fijo (con recibo de sueldo) y eventual (cobra por semana o por jornal);
--   * un adelanto es costo el día que se paga, en el rubro del sueldo (descontarlo del sueldo es de la liquidación, más adelante);
--   * el costo va al local del colaborador (CF CENTRAL si es del centro), y se puede cambiar en cada pago;
--   * los pagos ya registrados se atan a su colaborador desde el 01/11/2026; octubre está cerrado y no se toca.
-- La plata no cambia de lugar: cada pago es un egreso de fin.movimiento_tes (caja, banco o préstamos de socios) con su clasificación
-- (rubro por concepto y local). rrhh.pago sólo dice de quién y de qué es; como fin.clasificacion, se corrige sin anular nada.
BEGIN;

CREATE SCHEMA rrhh;
COMMENT ON SCHEMA rrhh IS 'Colaboradores: padrón, pagos y (más adelante) asistencia y liquidación.';

CREATE TABLE rrhh.colaborador (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nombre        text NOT NULL CHECK (btrim(nombre) <> ''),
  cuil          text UNIQUE CHECK (cuil IS NULL OR fin.cuit_valido(cuil)),
  tipo          text NOT NULL CHECK (tipo IN ('fijo', 'eventual')),
  -- El eventual cobra por semana o por jornal; el fijo, por mes.
  modalidad     text CHECK (modalidad IN ('semana', 'jornal')),
  sede_id       uuid NOT NULL REFERENCES org.sede(id),        -- dónde trabaja: a ese local va el costo
  sociedad_id   uuid REFERENCES org.sociedad(id),              -- la que lo emplea (fijo con recibo)
  puesto        text,
  ingreso       date,
  egreso        date,
  importe_ref   numeric(16,2) CHECK (importe_ref IS NULL OR importe_ref > 0),  -- sueldo mensual, o lo de una semana o un jornal
  cbu           text CHECK (cbu IS NULL OR fin.cbu_valido(cbu)),
  alias         text CHECK (alias IS NULL OR alias ~ '^[A-Za-z0-9.-]{6,20}$'),
  notas         text,
  activo        boolean NOT NULL DEFAULT true,
  creado_en     timestamptz NOT NULL DEFAULT now(),
  creado_por    text DEFAULT org.usuario_actual(),
  CHECK (tipo = 'eventual' OR modalidad IS NULL),
  CHECK (egreso IS NULL OR ingreso IS NULL OR egreso >= ingreso)
);
CREATE UNIQUE INDEX colaborador_nombre_ux ON rrhh.colaborador (lower(btrim(nombre))) WHERE activo;
COMMENT ON TABLE rrhh.colaborador IS 'Personal del grupo: fijo (recibo de sueldo) o eventual (semana o jornal). El nombre no se repite entre los activos.';

CREATE TABLE rrhh.pago (
  movimiento_id  bigint PRIMARY KEY REFERENCES fin.movimiento_tes(id),
  colaborador_id uuid NOT NULL REFERENCES rrhh.colaborador(id),
  concepto       text NOT NULL CHECK (concepto IN ('sueldo', 'adelanto', 'extra', 'sac', 'vacaciones', 'semana', 'jornal', 'liquidacion_final', 'otro')),
  desde          date,     -- el período que paga: el mes del sueldo, la semana, el día
  hasta          date,
  jornadas       numeric(6,2) CHECK (jornadas IS NULL OR jornadas > 0),
  detalle        text,
  creado_en      timestamptz NOT NULL DEFAULT now(),
  creado_por     text DEFAULT org.usuario_actual(),
  CHECK (hasta IS NULL OR desde IS NULL OR hasta >= desde)
);
CREATE INDEX pago_colaborador_ix ON rrhh.pago (colaborador_id);
COMMENT ON TABLE rrhh.pago IS 'De quién y de qué es un egreso de tesorería que pagó a un colaborador. La plata y el rubro están en fin.movimiento_tes y fin.clasificacion.';

-- El rubro de cada concepto se busca por clave (el nombre se puede cambiar en Rubros y reglas).
UPDATE fin.rubro SET clave = 'sueldos'        WHERE nombre = 'Sueldos y jornales'  AND clave IS NULL;
UPDATE fin.rubro SET clave = 'eventuales'     WHERE nombre = 'Eventuales y extras' AND clave IS NULL;
UPDATE fin.rubro SET clave = 'sac_vacaciones' WHERE nombre = 'SAC y vacaciones'    AND clave IS NULL;
UPDATE fin.rubro SET clave = 'indemnizaciones' WHERE nombre = 'Indemnizaciones'    AND clave IS NULL;

COMMIT;
