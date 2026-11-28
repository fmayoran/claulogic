-- Ficha del colaborador (pedido de Fer, 28/11/2026): el rol (el `puesto` de siempre), si tiene recibo de sueldo, el salario base
-- (`importe_ref`), la cuenta para transferirle, domicilio, documento y los datos de contacto.
BEGIN;

ALTER TABLE rrhh.colaborador
  ADD COLUMN con_recibo  boolean NOT NULL DEFAULT false,
  ADD COLUMN dni         text CHECK (dni IS NULL OR dni ~ '^\d{6,9}$'),
  ADD COLUMN nacimiento  date,
  ADD COLUMN domicilio   text,
  ADD COLUMN localidad   text,
  ADD COLUMN telefono    text,
  ADD COLUMN email       text,
  ADD COLUMN emergencia  text,
  ADD COLUMN categoria   text,
  ADD COLUMN banco       text,
  ADD COLUMN titular     text;

-- Hasta ahora "fijo" quería decir "con recibo de sueldo".
UPDATE rrhh.colaborador SET con_recibo = true WHERE tipo = 'fijo';

COMMENT ON COLUMN rrhh.colaborador.puesto IS 'Rol: parrillero, moza, bachero…';
COMMENT ON COLUMN rrhh.colaborador.importe_ref IS 'Salario base: el sueldo mensual de un fijo, o lo de una semana o un jornal de un eventual.';
COMMENT ON COLUMN rrhh.colaborador.con_recibo IS 'Tiene recibo de sueldo (registrado).';
COMMENT ON COLUMN rrhh.colaborador.categoria IS 'Categoría del convenio.';
COMMENT ON COLUMN rrhh.colaborador.emergencia IS 'A quién avisar en una emergencia, con su teléfono.';

COMMIT;
