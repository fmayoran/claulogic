-- Perfiles de usuario (pedido de Fer, 22/12/2026).
-- Hasta acá los permisos se daban sueltos a cada usuario (administrador, finanzas, ver ingresos, proveedores y un rol por sede).
-- Un perfil les pone nombre para repetirlos en otro usuario. El perfil MANDA (decisión de Fer): un usuario con perfil tiene
-- exactamente los permisos del perfil, y cambiar el perfil cambia a todos los que lo tienen. Sin perfil, el usuario queda
-- "personalizado", como antes.
-- Las casillas siguen en org.usuario y las sigue leyendo todo (auth.js, las funciones de la base): los triggers de acá las copian
-- del perfil, así nada de lo que verifica permisos cambia.
-- El rol por sede de un perfil es uno solo para todas las sedes activas, y un local nuevo pasa solo a los usuarios del perfil
-- (decisión de Fer).

CREATE TABLE org.perfil (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nombre            text NOT NULL UNIQUE CHECK (btrim(nombre) <> ''),
  es_admin          boolean NOT NULL DEFAULT false,
  finanzas          boolean NOT NULL DEFAULT false,
  fin_ingresos_ver  boolean NOT NULL DEFAULT false,
  fin_proveedores   boolean NOT NULL DEFAULT false,
  rol_sedes         text CHECK (rol_sedes IN ('encargado','operador','consulta')),
  creado_en         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT perfil_da_algo CHECK (es_admin OR finanzas OR fin_ingresos_ver OR fin_proveedores OR rol_sedes IS NOT NULL)
);
COMMENT ON TABLE org.perfil IS 'Perfil de usuario: permisos con nombre. Un usuario con perfil tiene exactamente estos permisos.';
COMMENT ON COLUMN org.perfil.rol_sedes IS 'Rol en todas las sedes activas (también las que se creen después). NULL = sin sedes.';

ALTER TABLE org.usuario ADD COLUMN perfil_id uuid REFERENCES org.perfil(id);
COMMENT ON COLUMN org.usuario.perfil_id IS 'Perfil del usuario (manda sobre las casillas y los roles por sede). NULL = personalizado.';

-- Con perfil, las casillas del usuario son las del perfil, se escriba lo que se escriba.
CREATE OR REPLACE FUNCTION org.usuario_del_perfil() RETURNS trigger AS $$
DECLARE p org.perfil;
BEGIN
  IF NEW.perfil_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO p FROM org.perfil WHERE id = NEW.perfil_id;
  NEW.es_admin := p.es_admin; NEW.finanzas := p.finanzas;
  NEW.fin_ingresos_ver := p.fin_ingresos_ver AND NOT p.finanzas;
  NEW.fin_proveedores := p.fin_proveedores AND NOT p.finanzas;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER usuario_del_perfil BEFORE INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_del_perfil();

-- Y sus roles por sede: el del perfil en cada sede activa (el administrador no necesita filas).
CREATE OR REPLACE FUNCTION org.roles_del_perfil(u uuid) RETURNS void AS $$
DECLARE r text;
BEGIN
  SELECT p.rol_sedes INTO r FROM org.usuario x JOIN org.perfil p ON p.id = x.perfil_id WHERE x.id = u AND NOT p.es_admin;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM org.usuario x WHERE x.id = u AND x.perfil_id IS NOT NULL) THEN
      DELETE FROM org.usuario_sede WHERE usuario_id = u;  -- perfil de administrador
    END IF;
    RETURN;
  END IF;
  DELETE FROM org.usuario_sede WHERE usuario_id = u;
  IF r IS NOT NULL THEN
    INSERT INTO org.usuario_sede (usuario_id, sede_id, rol) SELECT u, s.id, r FROM org.sede s WHERE s.activa;
  END IF;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION org.usuario_roles_perfil() RETURNS trigger AS $$
BEGIN
  IF NEW.perfil_id IS NOT NULL THEN PERFORM org.roles_del_perfil(NEW.id); END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER usuario_roles_perfil AFTER INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_roles_perfil();

-- Cambiar un perfil cambia a todos sus usuarios. Se escriben las casillas (no sólo el perfil) para que corra también
-- org.queda_un_admin, que mira es_admin: un perfil de administrador no puede dejar sin administrador activo.
CREATE OR REPLACE FUNCTION org.perfil_a_usuarios() RETURNS trigger AS $$
BEGIN
  UPDATE org.usuario u SET es_admin = NEW.es_admin, finanzas = NEW.finanzas,
         fin_ingresos_ver = NEW.fin_ingresos_ver, fin_proveedores = NEW.fin_proveedores
   WHERE u.perfil_id = NEW.id;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER perfil_a_usuarios AFTER UPDATE ON org.perfil FOR EACH ROW EXECUTE FUNCTION org.perfil_a_usuarios();

-- Una sede nueva (o reactivada) pasa sola a los usuarios con un perfil que da rol en todas las sedes.
CREATE OR REPLACE FUNCTION org.sede_a_perfiles() RETURNS trigger AS $$
BEGIN
  IF NEW.activa AND (TG_OP = 'INSERT' OR NOT OLD.activa) THEN
    INSERT INTO org.usuario_sede (usuario_id, sede_id, rol)
    SELECT u.id, NEW.id, p.rol_sedes FROM org.usuario u JOIN org.perfil p ON p.id = u.perfil_id
     WHERE p.rol_sedes IS NOT NULL AND NOT p.es_admin
    ON CONFLICT (usuario_id, sede_id) DO UPDATE SET rol = EXCLUDED.rol;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER sede_a_perfiles AFTER INSERT OR UPDATE OF activa ON org.sede FOR EACH ROW EXECUTE FUNCTION org.sede_a_perfiles();

-- Los dos de hoy, con los permisos que ya tienen.
INSERT INTO org.perfil (nombre, es_admin) VALUES ('Administrador', true);
INSERT INTO org.perfil (nombre, fin_ingresos_ver, fin_proveedores, rol_sedes) VALUES ('Operaciones', true, true, 'operador');
UPDATE org.usuario SET perfil_id = (SELECT id FROM org.perfil WHERE nombre = 'Administrador') WHERE usuario = 'fer';
UPDATE org.usuario SET perfil_id = (SELECT id FROM org.perfil WHERE nombre = 'Operaciones') WHERE usuario = 'asador.cortafuego';

INSERT INTO org.acceso (usuario, evento, detalle, por) VALUES
  ('fer', 'permisos', 'perfil Administrador', 'migración'),
  ('asador.cortafuego', 'permisos', 'perfil Operaciones', 'migración');
