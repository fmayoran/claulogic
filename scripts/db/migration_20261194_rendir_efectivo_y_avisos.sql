-- Rendir el efectivo sin finanzas completo (pedido de Fer, 22/12/2026), y avisos al administrador.
-- Permiso nuevo "Rendir efectivo" (org.usuario.fin_efectivo, también en el perfil): en el paso 2 del proceso de ingresos, rendir el
-- efectivo de un local (con los gastos pagados con él) a la caja mayor, y cargar una diferencia de caja (faltante o sobrante).
-- Decisiones de Fer: el efectivo entra a la caja mayor (la caja de la sede central); un faltante lo puede cargar, pero el
-- administrador recibe un aviso al entrar.
-- La base lo vuelve a controlar (fin.movimiento_tes_firma): con este permiso sólo se asientan movimientos de la cuenta de efectivo de
-- un punto de venta, y la entrada de una transferencia a la caja mayor cuya otra pata sale de esa cuenta.

ALTER TABLE org.usuario ADD COLUMN fin_efectivo boolean NOT NULL DEFAULT false;
ALTER TABLE org.perfil ADD COLUMN fin_efectivo boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN org.usuario.fin_efectivo IS 'Rendir el efectivo de los locales a la caja mayor y cargar diferencias de caja (sin finanzas completo).';

ALTER TABLE org.perfil DROP CONSTRAINT perfil_da_algo;
ALTER TABLE org.perfil ADD CONSTRAINT perfil_da_algo
  CHECK (es_admin OR finanzas OR fin_ingresos_ver OR fin_proveedores OR fin_efectivo OR rol_sedes IS NOT NULL);

CREATE OR REPLACE FUNCTION org.usuario_del_perfil() RETURNS trigger AS $$
DECLARE p org.perfil;
BEGIN
  IF NEW.perfil_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO p FROM org.perfil WHERE id = NEW.perfil_id;
  NEW.es_admin := p.es_admin; NEW.finanzas := p.finanzas;
  NEW.fin_ingresos_ver := p.fin_ingresos_ver AND NOT p.finanzas;
  NEW.fin_proveedores := p.fin_proveedores AND NOT p.finanzas;
  NEW.fin_efectivo := p.fin_efectivo AND NOT p.finanzas;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER usuario_del_perfil ON org.usuario;
CREATE TRIGGER usuario_del_perfil BEFORE INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores, fin_efectivo
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_del_perfil();
DROP TRIGGER usuario_roles_perfil ON org.usuario;
CREATE TRIGGER usuario_roles_perfil AFTER INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores, fin_efectivo
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_roles_perfil();

CREATE OR REPLACE FUNCTION org.perfil_a_usuarios() RETURNS trigger AS $$
BEGIN
  UPDATE org.usuario u SET es_admin = NEW.es_admin, finanzas = NEW.finanzas,
         fin_ingresos_ver = NEW.fin_ingresos_ver, fin_proveedores = NEW.fin_proveedores, fin_efectivo = NEW.fin_efectivo
   WHERE u.perfil_id = NEW.id;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

-- Las cuentas de efectivo de los puntos de venta y la caja mayor (la caja de la sede central).
CREATE OR REPLACE FUNCTION fin.es_efectivo_local(c uuid) RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM pos.integracion WHERE cuenta_efectivo_id = c)
$$ LANGUAGE sql STABLE;
CREATE OR REPLACE FUNCTION fin.es_caja_mayor(c uuid) RETURNS boolean AS $$
  SELECT EXISTS (SELECT 1 FROM fin.cuenta cu JOIN org.sede s ON s.id = cu.sede_id
                  WHERE cu.id = c AND cu.tipo = 'caja' AND s.es_central AND NOT fin.es_efectivo_local(cu.id))
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION fin.movimiento_tes_firma()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE v_usuario text := org.usuario_actual(); u org.usuario;
BEGIN
  SELECT * INTO u FROM org.usuario WHERE usuario = v_usuario AND activo;
  IF v_usuario IS NOT NULL AND FOUND AND NOT (u.es_admin OR u.finanzas) AND (u.fin_proveedores OR u.fin_efectivo) THEN
    IF u.fin_proveedores AND NEW.orden_pago_id IS NOT NULL AND (SELECT tipo FROM fin.cuenta WHERE id = NEW.cuenta_id) = 'caja' THEN
      NULL;  -- proveedores: órdenes de pago desde una caja
    ELSIF u.fin_efectivo AND NEW.orden_pago_id IS NULL AND NEW.anula_a IS NULL AND (
            -- rendir efectivo: lo que sale (o entra, un sobrante) de la cuenta de efectivo de un local
            (fin.es_efectivo_local(NEW.cuenta_id) AND (NEW.tipo IN ('egreso', 'ingreso') OR (NEW.tipo = 'transferencia' AND NEW.salida > 0)))
            -- y la entrada a la caja mayor de una transferencia que sale del efectivo de un local
         OR (NEW.tipo = 'transferencia' AND NEW.entrada > 0 AND fin.es_caja_mayor(NEW.cuenta_id) AND EXISTS (
               SELECT 1 FROM fin.movimiento_tes o WHERE o.transferencia_id = NEW.transferencia_id AND o.salida > 0
                  AND fin.es_efectivo_local(o.cuenta_id)))) THEN
      NULL;
    ELSIF u.fin_proveedores AND NOT u.fin_efectivo THEN
      RAISE EXCEPTION 'Con permiso de proveedores sólo se paga desde una caja.';
    ELSE
      RAISE EXCEPTION 'Con tu permiso sólo se paga a proveedores desde una caja o se rinde el efectivo de un local a la caja mayor.';
    END IF;
  ELSE
    PERFORM org.exigir_finanzas();
  END IF;
  IF NOT (SELECT activa FROM fin.cuenta WHERE id = NEW.cuenta_id) AND NEW.anula_a IS NULL THEN
    RAISE EXCEPTION 'La cuenta está inactiva.';
  END IF;
  NEW.registrado_por := COALESCE(v_usuario, NEW.registrado_por);
  RETURN NEW;
END $function$;

-- Avisos para el administrador: los ve al entrar, hasta marcarlos como vistos.
CREATE TABLE org.aviso (
  id          bigserial PRIMARY KEY,
  creado_en   timestamptz NOT NULL DEFAULT now(),
  tipo        text NOT NULL,
  texto       text NOT NULL CHECK (btrim(texto) <> ''),
  enlace      text,
  creado_por  text,
  visto_por   text,
  visto_en    timestamptz
);
CREATE INDEX aviso_pendiente_ix ON org.aviso (creado_en) WHERE visto_en IS NULL;
COMMENT ON TABLE org.aviso IS 'Avisos para el administrador (por ahora: diferencias de caja cargadas sin finanzas). Se ven al entrar hasta marcarlos.';

-- Operaciones rinde el efectivo.
UPDATE org.perfil SET fin_efectivo = true WHERE nombre = 'Operaciones';
INSERT INTO org.acceso (usuario, evento, detalle, por) VALUES (NULL, 'perfil', 'Operaciones: suma rendir efectivo', 'migración');
