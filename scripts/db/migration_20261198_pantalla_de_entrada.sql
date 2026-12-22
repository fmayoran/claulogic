-- Pantalla de entrada por perfil (Fer, 22/12/2026: Operaciones entra directo al Tablero de ventas; Inicio tiene mucha información).
-- Con una pantalla de entrada que no es Inicio, Inicio no aparece en el menú y abrirlo lleva a esa pantalla. Es sólo la navegación.
ALTER TABLE org.perfil ADD COLUMN inicio text CHECK (inicio ~ '^[a-z0-9-]+\.html$');
COMMENT ON COLUMN org.perfil.inicio IS 'Pantalla con la que entra el perfil (href del menú). NULL = Inicio.';
UPDATE org.perfil SET inicio = 'ventas.html' WHERE nombre = 'Operaciones';
INSERT INTO org.acceso (usuario, evento, detalle, por) VALUES (NULL, 'perfil', 'Operaciones: entra al Tablero de ventas, sin Inicio', 'migración');
