-- Rol del colaborador, de una lista fija (pedido de Fer, 28/11/2026). Ninguno tenía rol cargado.
BEGIN;
UPDATE rrhh.colaborador SET puesto = NULL WHERE puesto IS NOT NULL
  AND puesto NOT IN ('Supervisor', 'Cajero', 'Camarero', 'Jefe de Cocina', 'Cocinero', 'Ayudante de Cocina', 'Ayudante de Salón');
ALTER TABLE rrhh.colaborador ADD CONSTRAINT colaborador_rol_check
  CHECK (puesto IS NULL OR puesto IN ('Supervisor', 'Cajero', 'Camarero', 'Jefe de Cocina', 'Cocinero', 'Ayudante de Cocina', 'Ayudante de Salón'));
COMMENT ON COLUMN rrhh.colaborador.puesto IS 'Rol: Supervisor, Cajero, Camarero, Jefe de Cocina, Cocinero, Ayudante de Cocina o Ayudante de Salón.';
COMMIT;
