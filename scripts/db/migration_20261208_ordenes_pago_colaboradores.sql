-- Órdenes de pago a colaboradores (pedido de Fer, 27/12/2026).
-- Operaciones ya no paga: arma una orden (colaborador, concepto, período, importe y si va en efectivo o por transferencia) y el
-- administrador la ejecuta eligiendo la caja o el banco de donde sale la plata. Recién ahí hay movimiento de tesorería y rrhh.pago.
-- El permiso sigue siendo org.usuario.fin_colab_efectivo (y el del perfil), que ahora quiere decir "órdenes de pago a colaboradores":
-- ya no asienta movimientos (se saca su rama de fin.movimiento_tes_firma y el control diferido de fin.movimiento_tes_colaborador).
-- Con el permiso también se mira la ficha del colaborador y se cambia sólo el alias (eso lo controla la app).

CREATE TABLE rrhh.orden_pago (
  id             bigserial PRIMARY KEY,
  colaborador_id uuid NOT NULL REFERENCES rrhh.colaborador(id),
  concepto       text NOT NULL CHECK (concepto IN ('sueldo','presentismo','adelanto','extra','sac','vacaciones','semana','jornal','liquidacion_final','otro')),
  desde          date,
  hasta          date,
  jornadas       numeric(6,2) CHECK (jornadas IS NULL OR jornadas > 0),
  detalle        text,
  importe        numeric(16,2) NOT NULL CHECK (importe > 0),
  medio          text NOT NULL CHECK (medio IN ('efectivo','transferencia')),
  sede_id        uuid REFERENCES org.sede(id),           -- el local del costo (sin elegir, el del colaborador)
  estado         text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','ejecutada','anulada')),
  creada_en      timestamptz NOT NULL DEFAULT now(),
  creada_por     text DEFAULT org.usuario_actual(),
  movimiento_id  bigint UNIQUE REFERENCES fin.movimiento_tes(id),
  ejecutada_en   timestamptz,
  ejecutada_por  text,
  anulada_en     timestamptz,
  anulada_por    text,
  anulada_motivo text,
  CHECK (hasta IS NULL OR desde IS NULL OR hasta >= desde),
  CHECK ((estado = 'ejecutada') = (movimiento_id IS NOT NULL)),
  CHECK (estado <> 'anulada' OR btrim(coalesce(anulada_motivo, '')) <> '')
);
CREATE INDEX orden_pago_pendiente_ix ON rrhh.orden_pago (colaborador_id) WHERE estado = 'pendiente';
COMMENT ON TABLE rrhh.orden_pago IS 'Orden de pago a un colaborador: la arma Operaciones, la ejecuta finanzas desde una caja o un banco.';

-- La base vuelve a controlar: arma (o anula una pendiente) quien tiene finanzas o el permiso de órdenes; ejecuta sólo finanzas, y lo
-- ejecutado o anulado no se toca más.
CREATE OR REPLACE FUNCTION rrhh.orden_pago_firma() RETURNS trigger AS $$
DECLARE v_usuario text := org.usuario_actual();
BEGIN
  IF v_usuario IS NOT NULL AND NOT EXISTS (SELECT 1 FROM org.usuario WHERE usuario = v_usuario AND activo AND (es_admin OR finanzas OR fin_colab_efectivo)) THEN
    RAISE EXCEPTION 'Hace falta permiso para órdenes de pago a colaboradores.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado <> 'pendiente' THEN RAISE EXCEPTION 'Una orden de pago nace pendiente.'; END IF;
    NEW.creada_por := COALESCE(v_usuario, NEW.creada_por);
    RETURN NEW;
  END IF;
  IF OLD.estado <> 'pendiente' THEN RAISE EXCEPTION 'La orden de pago ya está %.', OLD.estado; END IF;
  IF NEW.estado = 'ejecutada' THEN
    PERFORM org.exigir_finanzas();
    NEW.ejecutada_en := now(); NEW.ejecutada_por := v_usuario;
  ELSIF NEW.estado = 'anulada' THEN
    NEW.anulada_en := now(); NEW.anulada_por := v_usuario;
  ELSE
    RAISE EXCEPTION 'Una orden pendiente se ejecuta o se anula.';
  END IF;
  IF (NEW.colaborador_id, NEW.concepto, NEW.importe, NEW.medio, NEW.desde, NEW.hasta) IS DISTINCT FROM
     (OLD.colaborador_id, OLD.concepto, OLD.importe, OLD.medio, OLD.desde, OLD.hasta) THEN
    RAISE EXCEPTION 'Una orden de pago no se edita: anulala y armá otra.';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER orden_pago_firma BEFORE INSERT OR UPDATE ON rrhh.orden_pago FOR EACH ROW EXECUTE FUNCTION rrhh.orden_pago_firma();
CREATE OR REPLACE FUNCTION rrhh.orden_pago_sin_borrar() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Una orden de pago no se borra: se anula.'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER orden_pago_sin_borrar BEFORE DELETE ON rrhh.orden_pago FOR EACH ROW EXECUTE FUNCTION rrhh.orden_pago_sin_borrar();

-- Quien sólo arma órdenes ya no asienta movimientos.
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
            (fin.es_efectivo_local(NEW.cuenta_id) AND (NEW.tipo IN ('egreso', 'ingreso') OR (NEW.tipo = 'transferencia' AND NEW.salida > 0)))
         OR (NEW.tipo = 'transferencia' AND NEW.entrada > 0 AND fin.es_caja_mayor(NEW.cuenta_id) AND EXISTS (
               SELECT 1 FROM fin.movimiento_tes o WHERE o.transferencia_id = NEW.transferencia_id AND o.salida > 0
                  AND fin.es_efectivo_local(o.cuenta_id)))) THEN
      NULL;  -- rendir efectivo de un local a la caja mayor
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

DROP TRIGGER movimiento_tes_colaborador ON fin.movimiento_tes;
DROP FUNCTION fin.movimiento_tes_colaborador();

COMMENT ON COLUMN org.usuario.fin_colab_efectivo IS 'Órdenes de pago a colaboradores (las ejecuta finanzas); ver la ficha y cambiar el alias.';
COMMENT ON COLUMN org.perfil.fin_colab_efectivo IS 'Órdenes de pago a colaboradores (las ejecuta finanzas); ver la ficha y cambiar el alias.';
INSERT INTO org.acceso (usuario, evento, detalle, por)
VALUES (NULL, 'perfil', 'Operaciones: pagar colaboradores en efectivo pasa a órdenes de pago a colaboradores (las ejecuta finanzas)', 'migración');
