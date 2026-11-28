-- Rol "Bachero" (pedido de Fer, 28/11/2026).
BEGIN;
ALTER TABLE rrhh.colaborador DROP CONSTRAINT colaborador_rol_check;
ALTER TABLE rrhh.colaborador ADD CONSTRAINT colaborador_rol_check
  CHECK (puesto IS NULL OR puesto IN ('Supervisor', 'Cajero', 'Camarero', 'Jefe de Cocina', 'Cocinero', 'Ayudante de Cocina', 'Ayudante de Salón', 'Bachero'));
COMMENT ON COLUMN rrhh.colaborador.puesto IS 'Rol: Supervisor, Cajero, Camarero, Jefe de Cocina, Cocinero, Ayudante de Cocina, Ayudante de Salón o Bachero.';
COMMIT;
