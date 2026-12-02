-- Editar un comprobante registrado (02/12/2026): sin pagos, cambiar la deuda anula y registra de nuevo en el mismo paso; el mensaje
-- del control del total ya no manda a "Corregir", que quedó dentro de Editar.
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
      RAISE EXCEPTION 'Con los cambios el total calculado (%) no coincide con el registrado (%): si el total cambió, cargá también el nuevo total impreso.',
        calculado, c.total;
    END IF;
    IF dif IS DISTINCT FROM c.ajuste_redondeo THEN UPDATE fin.comprobante SET ajuste_redondeo = dif WHERE id = p_id; END IF;
  END IF;
  PERFORM set_config('fin.edita_registrado', '', true);
END $$ LANGUAGE plpgsql;
