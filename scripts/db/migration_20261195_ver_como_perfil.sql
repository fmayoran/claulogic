-- Ver como un perfil (pedido de Fer, 22/12/2026: ver cómo se ve el menú de Operaciones sin otro usuario).
-- Un administrador elige un perfil y, en esa sesión, la app lo trata con los permisos del perfil (menú, pantallas y rutas), sin
-- hacer cambios (la app rechaza toda modificación mientras tanto). Vuelve a administrador desde el aviso de arriba.
ALTER TABLE org.sesion ADD COLUMN ver_como uuid REFERENCES org.perfil(id) ON DELETE SET NULL;
COMMENT ON COLUMN org.sesion.ver_como IS 'Perfil con el que un administrador está viendo la app en esta sesión (sólo lectura). NULL = normal.';
