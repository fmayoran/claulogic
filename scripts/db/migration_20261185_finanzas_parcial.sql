-- Finanzas en partes (pedido de Fer, 30/11/2026: un usuario de operaciones que vea el proceso de ingresos sin ejecutarlo, y que trabaje
-- con proveedores: cargar facturas y pagarlas con las cajas). `finanzas` sigue siendo todo; además:
--   · fin_ingresos_ver: ve el proceso de ingresos (sólo lectura; lo controla la app, la base no tiene nada que verificar al leer).
--   · fin_proveedores: comprobantes de proveedor, órdenes de pago y cuenta corriente. En tesorería sólo puede asentar los movimientos
--     de una orden de pago (y su anulación) en una caja: nada de bancos, transferencias, arqueos ni cheques.
BEGIN;

ALTER TABLE org.usuario
  ADD COLUMN fin_ingresos_ver boolean NOT NULL DEFAULT false,
  ADD COLUMN fin_proveedores boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN org.usuario.fin_ingresos_ver IS 'Ve el proceso de ingresos sin poder ejecutarlo (finanzas parcial).';
COMMENT ON COLUMN org.usuario.fin_proveedores IS 'Facturas de proveedor, órdenes de pago desde cajas y cuenta corriente (finanzas parcial).';

CREATE FUNCTION org.exigir_finanzas_proveedores() RETURNS void LANGUAGE plpgsql STABLE AS $f$
DECLARE v_usuario text := org.usuario_actual();
BEGIN
  IF v_usuario IS NULL THEN
    IF current_setting('logic.origen', true) = 'app' THEN
      RAISE EXCEPTION 'No hay usuario identificado: volvé a iniciar sesión.';
    END IF;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM org.usuario WHERE usuario = v_usuario AND activo AND (es_admin OR finanzas OR fin_proveedores)) THEN
    RAISE EXCEPTION 'Hace falta permiso de finanzas o de proveedores para esto.';
  END IF;
END $f$;

-- Tesorería: con finanzas, todo; con proveedores, sólo lo de una orden de pago en una caja.
CREATE OR REPLACE FUNCTION fin.movimiento_tes_firma() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE v_usuario text := org.usuario_actual();
BEGIN
  IF v_usuario IS NOT NULL AND EXISTS (SELECT 1 FROM org.usuario WHERE usuario = v_usuario AND activo AND NOT (es_admin OR finanzas) AND fin_proveedores) THEN
    IF NEW.orden_pago_id IS NULL OR (SELECT tipo FROM fin.cuenta WHERE id = NEW.cuenta_id) <> 'caja' THEN
      RAISE EXCEPTION 'Con permiso de proveedores sólo se paga desde una caja.';
    END IF;
  ELSE
    PERFORM org.exigir_finanzas();
  END IF;
  IF NOT (SELECT activa FROM fin.cuenta WHERE id = NEW.cuenta_id) AND NEW.anula_a IS NULL THEN
    RAISE EXCEPTION 'La cuenta está inactiva.';
  END IF;
  NEW.registrado_por := COALESCE(v_usuario, NEW.registrado_por);
  RETURN NEW;
END $f$;

-- Comprobantes y órdenes de pago: finanzas o proveedores (mismas funciones, sólo cambia el permiso que exigen).
CREATE OR REPLACE FUNCTION fin.registrar_comprobante(p_id uuid, p_total_impreso numeric)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  c record; t record; p record;
  calculado numeric(16,2); dif numeric(16,2);
BEGIN
  PERFORM org.exigir_finanzas_proveedores();
  SELECT * INTO c FROM fin.comprobante WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No existe ese comprobante.'; END IF;
  IF c.estado <> 'borrador' THEN RAISE EXCEPTION 'El comprobante ya está %.', c.estado; END IF;
  IF NOT EXISTS (SELECT 1 FROM fin.comprobante_item WHERE comprobante_id = p_id) THEN
    RAISE EXCEPTION 'El comprobante no tiene renglones.';
  END IF;
  SELECT cuit, condicion_iva, nombre INTO p FROM logic.proveedor WHERE id = c.proveedor_id;
  IF c.letra IN ('A','M') THEN
    IF p.cuit IS NULL THEN RAISE EXCEPTION 'Una factura % necesita el CUIT de %: cargalo en Proveedores.', c.letra, p.nombre; END IF;
    IF p.condicion_iva IS DISTINCT FROM 'responsable_inscripto' AND p.condicion_iva IS NOT NULL THEN
      RAISE EXCEPTION '% no es responsable inscripto: no emite comprobantes %.', p.nombre, c.letra;
    END IF;
  END IF;
  IF c.tipo <> 'factura' AND c.asociado_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM fin.comprobante WHERE id = c.asociado_id AND proveedor_id = c.proveedor_id AND estado = 'registrado') THEN
    RAISE EXCEPTION 'El comprobante asociado no es una factura registrada de este proveedor.';
  END IF;
  SELECT * INTO t FROM fin.comprobante_totales WHERE comprobante_id = p_id;
  calculado := t.neto_gravado + t.iva + t.no_gravado + t.tributos;
  dif := p_total_impreso - calculado;
  IF abs(dif) > 1 THEN
    RAISE EXCEPTION 'El total impreso (%) no coincide con el calculado (%): revisá cantidades, precios y alícuotas.',
      p_total_impreso, calculado;
  END IF;
  UPDATE fin.comprobante SET estado = 'registrado', total = p_total_impreso, ajuste_redondeo = dif,
         registrado_en = now(), registrado_por = org.usuario_actual()
   WHERE id = p_id;
  INSERT INTO fin.movimiento_cc (fecha, proveedor_id, tipo, comprobante_id, debe, haber, detalle)
  VALUES (c.fecha, c.proveedor_id, c.tipo, p_id,
          CASE WHEN c.tipo = 'nota_credito' THEN p_total_impreso ELSE 0 END,
          CASE WHEN c.tipo = 'nota_credito' THEN 0 ELSE p_total_impreso END,
          CASE c.tipo WHEN 'factura' THEN 'Factura' WHEN 'nota_credito' THEN 'Nota de crédito' ELSE 'Nota de débito' END
            || ' ' || c.letra || ' ' || lpad(c.punto_venta::text, 5, '0') || '-' || lpad(c.numero::text, 8, '0'));
END $function$
;

CREATE OR REPLACE FUNCTION fin.anular_comprobante(p_id uuid, p_motivo text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE c record; m record;
BEGIN
  PERFORM org.exigir_finanzas_proveedores();
  IF coalesce(btrim(p_motivo), '') = '' THEN RAISE EXCEPTION 'Falta el motivo de la anulación.'; END IF;
  SELECT * INTO c FROM fin.comprobante WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No existe ese comprobante.'; END IF;
  IF c.estado = 'anulado' THEN RAISE EXCEPTION 'El comprobante ya está anulado.'; END IF;
  IF c.estado = 'registrado' THEN
    IF EXISTS (SELECT 1 FROM fin.comprobante WHERE asociado_id = p_id AND estado = 'registrado') THEN
      RAISE EXCEPTION 'Hay notas registradas asociadas a este comprobante: anulalas primero.';
    END IF;
    IF EXISTS (SELECT 1 FROM fin.pago_previo WHERE comprobante_id = p_id) THEN
      RAISE EXCEPTION 'El comprobante tiene pagos de tesorería vinculados: desvinculalos primero.';
    END IF;
    SELECT * INTO m FROM fin.movimiento_cc WHERE comprobante_id = p_id AND anula_a IS NULL AND tipo <> 'anulacion'
     ORDER BY id LIMIT 1;
    INSERT INTO fin.movimiento_cc (fecha, proveedor_id, tipo, comprobante_id, debe, haber, detalle, anula_a)
    VALUES (current_date, m.proveedor_id, 'anulacion', p_id, m.haber, m.debe, 'Anula: ' || m.detalle || ' — ' || p_motivo, m.id);
  END IF;
  UPDATE fin.comprobante SET estado = 'anulado', anulado_en = now(), anulado_por = org.usuario_actual(), motivo_anulacion = p_motivo
   WHERE id = p_id;
END $function$
;

CREATE OR REPLACE FUNCTION fin.registrar_orden_pago(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  op record; a record; v record; ch record;
  v_valores numeric(16,2); v_ret numeric(16,2); v_aplicado numeric(16,2); v_pend numeric(16,2);
  v_cheque uuid; nro text;
BEGIN
  PERFORM org.exigir_finanzas_proveedores();
  SELECT * INTO op FROM fin.orden_pago WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No existe esa orden de pago.'; END IF;
  IF op.estado <> 'borrador' THEN RAISE EXCEPTION 'La orden de pago ya está %.', op.estado; END IF;
  nro := 'OP-' || lpad(op.numero::text, 6, '0');
  -- Bloquea el proveedor: dos órdenes simultáneas no pueden aplicar el mismo pendiente.
  PERFORM pg_advisory_xact_lock(hashtext('fin.proveedor:' || op.proveedor_id::text));

  v_aplicado := 0;
  FOR a IN SELECT x.*, c.tipo, c.proveedor_id, c.estado AS c_estado,
                  'Comprobante ' || c.letra || ' ' || lpad(c.punto_venta::text, 5, '0') || '-' || lpad(c.numero::text, 8, '0') AS descr
             FROM fin.orden_pago_aplicacion x JOIN fin.comprobante c ON c.id = x.comprobante_id
            WHERE x.orden_pago_id = p_id LOOP
    IF a.proveedor_id <> op.proveedor_id OR a.c_estado <> 'registrado' THEN
      RAISE EXCEPTION '% no es un comprobante registrado de este proveedor.', a.descr;
    END IF;
    IF a.tipo = 'nota_credito' THEN
      SELECT disponible INTO v_pend FROM fin.credito_pendiente WHERE comprobante_id = a.comprobante_id;
      IF v_pend IS NULL THEN RAISE EXCEPTION '%: una nota de crédito asociada a una factura ya descuenta de esa factura.', a.descr; END IF;
      IF a.importe > v_pend THEN RAISE EXCEPTION '%: se aplican % y quedan % de crédito.', a.descr, a.importe, v_pend; END IF;
      v_aplicado := v_aplicado - a.importe;
    ELSE
      SELECT pendiente INTO v_pend FROM fin.comprobante_pendiente WHERE comprobante_id = a.comprobante_id;
      IF a.importe > v_pend THEN RAISE EXCEPTION '%: se aplican % y el pendiente es %.', a.descr, a.importe, v_pend; END IF;
      v_aplicado := v_aplicado + a.importe;
    END IF;
  END LOOP;

  SELECT COALESCE(SUM(importe), 0) INTO v_ret FROM fin.orden_pago_retencion WHERE orden_pago_id = p_id;
  SELECT COALESCE(SUM(importe), 0) INTO v_valores FROM fin.orden_pago_valor WHERE orden_pago_id = p_id;
  IF v_valores + v_ret <= 0 THEN RAISE EXCEPTION 'La orden de pago no tiene valores ni retenciones.'; END IF;
  IF v_valores + v_ret < v_aplicado THEN
    RAISE EXCEPTION 'Lo aplicado (%) supera lo que se paga (valores % + retenciones %).', v_aplicado, v_valores, v_ret;
  END IF;

  FOR v IN SELECT * FROM fin.orden_pago_valor WHERE orden_pago_id = p_id LOOP
    IF v.medio IN ('transferencia','efectivo') THEN
      IF (SELECT tipo FROM fin.cuenta WHERE id = v.cuenta_id) <> (CASE v.medio WHEN 'transferencia' THEN 'banco' ELSE 'caja' END) THEN
        RAISE EXCEPTION '%', CASE v.medio WHEN 'transferencia' THEN 'Una transferencia sale de una cuenta bancaria.'
                                          ELSE 'Un pago en efectivo sale de una caja.' END;
      END IF;
      INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, orden_pago_id)
      VALUES (op.fecha, v.cuenta_id, 'pago', v.importe,
              nro || ' · ' || initcap(v.medio) || COALESCE(' ' || v.referencia, ''), p_id);
    ELSIF v.medio = 'cheque_propio' THEN
      IF (SELECT tipo FROM fin.cuenta WHERE id = v.cuenta_id) <> 'banco' THEN
        RAISE EXCEPTION 'Un cheque propio es de una cuenta bancaria.';
      END IF;
      INSERT INTO fin.cheque (tipo, formato, banco, numero, importe, fecha_emision, fecha_pago, cuenta_id, estado, proveedor_id, orden_pago_id)
      VALUES ('propio', COALESCE(v.cheque_formato, 'fisico'), (SELECT COALESCE(banco, nombre) FROM fin.cuenta WHERE id = v.cuenta_id),
              v.cheque_numero, v.importe, op.fecha, v.cheque_fecha_pago, v.cuenta_id, 'emitido', op.proveedor_id, p_id)
      RETURNING id INTO v_cheque;
      UPDATE fin.orden_pago_valor SET cheque_id = v_cheque WHERE id = v.id;
    ELSE
      SELECT * INTO ch FROM fin.cheque WHERE id = v.cheque_id FOR UPDATE;
      IF ch.tipo <> 'tercero' OR ch.estado <> 'en_cartera' THEN
        RAISE EXCEPTION 'El cheque % Nº % no está en cartera.', ch.banco, ch.numero;
      END IF;
      IF ch.importe <> v.importe THEN
        RAISE EXCEPTION 'El cheque % Nº % es por %: se endosa entero.', ch.banco, ch.numero, ch.importe;
      END IF;
      UPDATE fin.cheque SET estado = 'endosado', proveedor_id = op.proveedor_id, orden_pago_id = p_id WHERE id = ch.id;
      INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, salida, concepto, orden_pago_id, cheque_id)
      VALUES (op.fecha, fin.cartera(), 'endoso', v.importe, nro || ' · endoso cheque ' || ch.banco || ' Nº ' || ch.numero, p_id, ch.id);
    END IF;
  END LOOP;

  UPDATE fin.orden_pago SET estado = 'registrada', registrado_en = now(), registrado_por = org.usuario_actual(),
         total_valores = v_valores, total_retenciones = v_ret, total_aplicado = v_aplicado,
         a_cuenta = v_valores + v_ret - v_aplicado
   WHERE id = p_id;
  INSERT INTO fin.movimiento_cc (fecha, proveedor_id, tipo, debe, detalle, orden_pago_id)
  VALUES (op.fecha, op.proveedor_id, 'pago', v_valores + v_ret,
          'Orden de pago ' || nro || CASE WHEN v_ret > 0 THEN ' (incluye retenciones ' || v_ret || ')' ELSE '' END, p_id);
END $function$
;

CREATE OR REPLACE FUNCTION fin.anular_orden_pago(p_id uuid, p_motivo text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE op record; m record; ch record;
BEGIN
  PERFORM org.exigir_finanzas_proveedores();
  IF coalesce(btrim(p_motivo), '') = '' THEN RAISE EXCEPTION 'Falta el motivo de la anulación.'; END IF;
  SELECT * INTO op FROM fin.orden_pago WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No existe esa orden de pago.'; END IF;
  IF op.estado <> 'registrada' THEN RAISE EXCEPTION 'Sólo se anula una orden de pago registrada (un borrador se borra).'; END IF;
  IF EXISTS (SELECT 1 FROM fin.cheque WHERE orden_pago_id = p_id AND tipo = 'propio' AND estado = 'debitado') THEN
    RAISE EXCEPTION 'Un cheque propio de esta orden ya se debitó: la plata ya salió del banco.';
  END IF;
  -- Cada movimiento de tesorería de la orden, al revés.
  FOR m IN SELECT * FROM fin.movimiento_tes WHERE orden_pago_id = p_id AND anula_a IS NULL AND tipo <> 'anulacion' LOOP
    INSERT INTO fin.movimiento_tes (fecha, cuenta_id, tipo, entrada, salida, concepto, orden_pago_id, cheque_id, anula_a)
    VALUES (current_date, m.cuenta_id, 'anulacion', m.salida, m.entrada, 'Anula: ' || m.concepto || ' — ' || p_motivo, p_id, m.cheque_id, m.id);
  END LOOP;
  UPDATE fin.cheque SET estado = 'anulado' WHERE orden_pago_id = p_id AND tipo = 'propio' AND estado = 'emitido';
  UPDATE fin.cheque SET estado = 'en_cartera', proveedor_id = NULL, orden_pago_id = NULL
   WHERE orden_pago_id = p_id AND tipo = 'tercero' AND estado = 'endosado';
  SELECT * INTO m FROM fin.movimiento_cc WHERE orden_pago_id = p_id AND anula_a IS NULL AND tipo = 'pago';
  INSERT INTO fin.movimiento_cc (fecha, proveedor_id, tipo, haber, detalle, anula_a, orden_pago_id)
  VALUES (current_date, m.proveedor_id, 'anulacion', m.debe, 'Anula: ' || m.detalle || ' — ' || p_motivo, m.id, p_id);
  UPDATE fin.orden_pago SET estado = 'anulada', anulado_en = now(), anulado_por = org.usuario_actual(), motivo_anulacion = p_motivo
   WHERE id = p_id;
END $function$
;


COMMIT;
