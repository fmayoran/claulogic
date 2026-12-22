-- Pagar a un colaborador en efectivo sin finanzas completo (pedido de Fer, 22/12/2026, para el perfil Operaciones).
-- Permiso "Pagar colaboradores en efectivo" (org.usuario.fin_colab_efectivo, también en el perfil): registrar el pago de un colaborador
-- desde la caja mayor (Inicio > "Pagar a un colaborador"). La base lo vuelve a controlar: con este permiso sólo se asienta un egreso de
-- la caja mayor, y al terminar la transacción ese egreso tiene que estar atado a un colaborador (rrhh.pago).

ALTER TABLE org.usuario ADD COLUMN fin_colab_efectivo boolean NOT NULL DEFAULT false;
ALTER TABLE org.perfil ADD COLUMN fin_colab_efectivo boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN org.usuario.fin_colab_efectivo IS 'Pagar a colaboradores en efectivo desde la caja mayor (sin finanzas completo).';

ALTER TABLE org.perfil DROP CONSTRAINT perfil_da_algo;
ALTER TABLE org.perfil ADD CONSTRAINT perfil_da_algo
  CHECK (es_admin OR finanzas OR fin_ingresos_ver OR fin_proveedores OR fin_efectivo OR fin_colab_efectivo OR rol_sedes IS NOT NULL);

CREATE OR REPLACE FUNCTION org.usuario_del_perfil() RETURNS trigger AS $$
DECLARE p org.perfil;
BEGIN
  IF NEW.perfil_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO p FROM org.perfil WHERE id = NEW.perfil_id;
  NEW.es_admin := p.es_admin; NEW.finanzas := p.finanzas;
  NEW.fin_ingresos_ver := p.fin_ingresos_ver AND NOT p.finanzas;
  NEW.fin_proveedores := p.fin_proveedores AND NOT p.finanzas;
  NEW.fin_efectivo := p.fin_efectivo AND NOT p.finanzas;
  NEW.fin_colab_efectivo := p.fin_colab_efectivo AND NOT p.finanzas;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER usuario_del_perfil ON org.usuario;
CREATE TRIGGER usuario_del_perfil BEFORE INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores, fin_efectivo, fin_colab_efectivo
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_del_perfil();
DROP TRIGGER usuario_roles_perfil ON org.usuario;
CREATE TRIGGER usuario_roles_perfil AFTER INSERT OR UPDATE OF perfil_id, es_admin, finanzas, fin_ingresos_ver, fin_proveedores, fin_efectivo, fin_colab_efectivo
  ON org.usuario FOR EACH ROW EXECUTE FUNCTION org.usuario_roles_perfil();

CREATE OR REPLACE FUNCTION org.perfil_a_usuarios() RETURNS trigger AS $$
BEGIN
  UPDATE org.usuario u SET es_admin = NEW.es_admin, finanzas = NEW.finanzas, fin_ingresos_ver = NEW.fin_ingresos_ver,
         fin_proveedores = NEW.fin_proveedores, fin_efectivo = NEW.fin_efectivo, fin_colab_efectivo = NEW.fin_colab_efectivo
   WHERE u.perfil_id = NEW.id;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fin.movimiento_tes_firma()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE v_usuario text := org.usuario_actual(); u org.usuario;
BEGIN
  SELECT * INTO u FROM org.usuario WHERE usuario = v_usuario AND activo;
  IF v_usuario IS NOT NULL AND FOUND AND NOT (u.es_admin OR u.finanzas) AND (u.fin_proveedores OR u.fin_efectivo OR u.fin_colab_efectivo) THEN
    IF u.fin_proveedores AND NEW.orden_pago_id IS NOT NULL AND (SELECT tipo FROM fin.cuenta WHERE id = NEW.cuenta_id) = 'caja' THEN
      NULL;  -- proveedores: órdenes de pago desde una caja
    ELSIF u.fin_efectivo AND NEW.orden_pago_id IS NULL AND NEW.anula_a IS NULL AND (
            (fin.es_efectivo_local(NEW.cuenta_id) AND (NEW.tipo IN ('egreso', 'ingreso') OR (NEW.tipo = 'transferencia' AND NEW.salida > 0)))
         OR (NEW.tipo = 'transferencia' AND NEW.entrada > 0 AND fin.es_caja_mayor(NEW.cuenta_id) AND EXISTS (
               SELECT 1 FROM fin.movimiento_tes o WHERE o.transferencia_id = NEW.transferencia_id AND o.salida > 0
                  AND fin.es_efectivo_local(o.cuenta_id)))) THEN
      NULL;  -- rendir efectivo de un local a la caja mayor
    ELSIF u.fin_colab_efectivo AND NEW.tipo = 'egreso' AND NEW.orden_pago_id IS NULL AND NEW.anula_a IS NULL AND NEW.transferencia_id IS NULL
          AND NEW.entrada = 0 AND fin.es_caja_mayor(NEW.cuenta_id) THEN
      NULL;  -- pagar a un colaborador desde la caja mayor (fin.movimiento_tes_colaborador controla el pago al terminar)
    ELSE
      RAISE EXCEPTION 'Con tu permiso no se puede registrar este movimiento: pedíselo a finanzas.';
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

-- El egreso de la caja mayor que registra quien sólo paga colaboradores tiene que quedar atado a un colaborador.
CREATE OR REPLACE FUNCTION fin.movimiento_tes_colaborador() RETURNS trigger AS $$
BEGIN
  IF NEW.tipo = 'egreso' AND NEW.anula_a IS NULL AND EXISTS (
       SELECT 1 FROM org.usuario u WHERE u.usuario = NEW.registrado_por AND u.fin_colab_efectivo AND NOT (u.es_admin OR u.finanzas))
     AND NOT fin.es_efectivo_local(NEW.cuenta_id)
     AND NOT EXISTS (SELECT 1 FROM rrhh.pago p WHERE p.movimiento_id = NEW.id) THEN
    RAISE EXCEPTION 'Con tu permiso, un egreso de la caja mayor sólo puede ser el pago a un colaborador.';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER movimiento_tes_colaborador AFTER INSERT ON fin.movimiento_tes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.movimiento_tes_colaborador();

UPDATE org.perfil SET fin_colab_efectivo = true WHERE nombre = 'Operaciones';
INSERT INTO org.acceso (usuario, evento, detalle, por) VALUES (NULL, 'perfil', 'Operaciones: suma pagar colaboradores en efectivo', 'migración');
