-- Editar un comprobante registrado sin anularlo (pedido de Fer, 02/12/2026: "si no toco el monto, ¿es necesario anular?").
-- Lo que mueve la cuenta corriente no cambia: proveedor, sociedad, tipo, letra, fecha, total, "sin detalle" y el comprobante asociado
-- (para eso, Corregir: anular y recargar). Sí cambian el punto de venta, el número, el vencimiento, el CAE, las notas, los renglones y
-- las percepciones, siempre que el total calculado siga dando el total impreso (hasta $1 de redondeo, como al registrar). La edición
-- se abre sólo dentro de la transacción que la pide (`fin.edita_registrado` = el id) y la cierra fin.cerrar_edicion_registrado.

CREATE OR REPLACE FUNCTION fin.comprobante_cerrado() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.estado <> 'borrador' THEN RAISE EXCEPTION 'Sólo se borra un comprobante en borrador; uno registrado se anula.'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.estado = 'anulado' THEN RAISE EXCEPTION 'El comprobante está anulado: no cambia más.'; END IF;
  IF OLD.estado = 'registrado' AND NEW.estado = 'registrado' THEN
    IF COALESCE(current_setting('fin.edita_registrado', true), '') <> OLD.id::text THEN
      RAISE EXCEPTION 'El comprobante está registrado: no se modifica. Usá Editar, o anulalo y cargalo de nuevo.';
    END IF;
    IF (NEW.proveedor_id, NEW.tipo, NEW.letra, NEW.fecha, NEW.total, NEW.sociedad_id, NEW.sin_detalle, NEW.asociado_id)
       IS DISTINCT FROM (OLD.proveedor_id, OLD.tipo, OLD.letra, OLD.fecha, OLD.total, OLD.sociedad_id, OLD.sin_detalle, OLD.asociado_id) THEN
      RAISE EXCEPTION 'En un comprobante registrado no cambian el proveedor, la sociedad, el tipo, la letra, la fecha ni el total: usá Corregir.';
    END IF;
  ELSIF OLD.estado = 'registrado' AND (NEW.estado <> 'anulado' OR
       (NEW.proveedor_id, NEW.tipo, NEW.letra, NEW.punto_venta, NEW.numero, NEW.fecha, NEW.vencimiento, NEW.total, NEW.ajuste_redondeo)
       IS DISTINCT FROM
       (OLD.proveedor_id, OLD.tipo, OLD.letra, OLD.punto_venta, OLD.numero, OLD.fecha, OLD.vencimiento, OLD.total, OLD.ajuste_redondeo)) THEN
    RAISE EXCEPTION 'El comprobante está registrado: no se modifica. Anulalo y cargalo de nuevo, o hacé una nota de crédito.';
  END IF;
  -- Cambiar la letra a B, C o X con renglones que tienen alícuota dejaría IVA discriminado donde no va.
  IF NEW.letra IN ('B','C','X') AND EXISTS (SELECT 1 FROM fin.comprobante_item WHERE comprobante_id = NEW.id AND alicuota IS NOT NULL) THEN
    RAISE EXCEPTION 'Un comprobante % no discrimina IVA: quitá las alícuotas de los renglones.', NEW.letra;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fin.comprobante_detalle_cerrado() RETURNS trigger AS $$
DECLARE c record; cid uuid;
BEGIN
  cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.comprobante_id ELSE NEW.comprobante_id END;
  SELECT estado, letra, sin_detalle INTO c FROM fin.comprobante WHERE id = cid;
  IF c.estado IS NULL THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;  -- cascada del borrado
  IF TG_TABLE_NAME = 'comprobante_compra' AND TG_OP = 'INSERT' AND c.estado = 'registrado' THEN
    RETURN NEW;
  END IF;
  IF c.estado = 'registrado' AND COALESCE(current_setting('fin.edita_registrado', true), '') = cid::text THEN
    IF c.sin_detalle AND TG_OP = 'INSERT' AND TG_TABLE_NAME <> 'comprobante_compra' THEN
      RAISE EXCEPTION 'Un comprobante sin detalle va sólo con el total: no lleva renglones ni percepciones.';
    END IF;
  ELSIF c.estado <> 'borrador' THEN
    RAISE EXCEPTION 'El comprobante está %: no se modifica. Anulalo y cargalo de nuevo, o hacé una nota de crédito.', c.estado;
  END IF;
  -- Anidado a propósito: PL/pgSQL no corta la evaluación, y NEW.alicuota no existe en los tributos.
  IF TG_TABLE_NAME = 'comprobante_item' AND TG_OP <> 'DELETE' AND c.letra IN ('B','C','X') THEN
    IF NEW.alicuota IS NOT NULL THEN
      RAISE EXCEPTION 'Un comprobante % no discrimina IVA: sus renglones van sin alícuota.', c.letra;
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$ LANGUAGE plpgsql;

-- Abre la edición de un comprobante registrado en esta transacción (con el permiso de proveedores).
CREATE OR REPLACE FUNCTION fin.abrir_edicion_registrado(p_id uuid) RETURNS void AS $$
BEGIN
  PERFORM org.exigir_finanzas_proveedores();
  IF NOT EXISTS (SELECT 1 FROM fin.comprobante WHERE id = p_id AND estado = 'registrado') THEN
    RAISE EXCEPTION 'Sólo se edita así un comprobante registrado.';
  END IF;
  PERFORM set_config('fin.edita_registrado', p_id::text, true);
END $$ LANGUAGE plpgsql;

-- Cierra la edición: el total calculado tiene que seguir dando el total impreso (hasta $1, que queda como redondeo).
CREATE OR REPLACE FUNCTION fin.cerrar_edicion_registrado(p_id uuid) RETURNS void AS $$
DECLARE c record; t record; calculado numeric(16,2); dif numeric(16,2);
BEGIN
  SELECT * INTO c FROM fin.comprobante WHERE id = p_id FOR UPDATE;
  IF NOT c.sin_detalle THEN
    IF NOT EXISTS (SELECT 1 FROM fin.comprobante_item WHERE comprobante_id = p_id) THEN
      RAISE EXCEPTION 'El comprobante no puede quedar sin renglones.';
    END IF;
    SELECT * INTO t FROM fin.comprobante_totales WHERE comprobante_id = p_id;
    calculado := t.neto_gravado + t.iva + t.no_gravado + t.tributos;
    dif := c.total - calculado;
    IF abs(dif) > 1 THEN
      RAISE EXCEPTION 'Con los cambios el total calculado (%) no coincide con el registrado (%): el total no cambia sin anular (usá Corregir).',
        calculado, c.total;
    END IF;
    IF dif IS DISTINCT FROM c.ajuste_redondeo THEN UPDATE fin.comprobante SET ajuste_redondeo = dif WHERE id = p_id; END IF;
  END IF;
  PERFORM set_config('fin.edita_registrado', '', true);
END $$ LANGUAGE plpgsql;
