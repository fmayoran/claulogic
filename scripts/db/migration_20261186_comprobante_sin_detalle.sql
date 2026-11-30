-- Comprobantes sin detalle (pedido de Fer, 30/11/2026: para avanzar con la cuenta corriente de proveedores, cargar las facturas sólo por
-- el total, sin renglones; es temporal). `sin_detalle`: se registra por el total impreso, sin renglones ni percepciones, y sin el control
-- contra lo calculado. Entra igual en la cuenta corriente, se paga y se aplica como cualquier otro. Queda fuera del libro IVA hasta que
-- tenga detalle (no se sabe el neto ni el IVA) y su pago no se reparte por rubros (no tiene renglones).
BEGIN;

ALTER TABLE fin.comprobante ADD COLUMN sin_detalle boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN fin.comprobante.sin_detalle IS 'Cargado sólo por el total, sin renglones (temporal): fuera del libro IVA, el pago no se reparte por rubros.';
CREATE INDEX comprobante_sin_detalle_ix ON fin.comprobante (fecha) WHERE sin_detalle AND estado <> 'anulado';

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
  IF c.sin_detalle THEN
    IF EXISTS (SELECT 1 FROM fin.comprobante_item WHERE comprobante_id = p_id)
       OR EXISTS (SELECT 1 FROM fin.comprobante_tributo WHERE comprobante_id = p_id) THEN
      RAISE EXCEPTION 'Un comprobante sin detalle va sólo con el total: sacale los renglones y las percepciones.';
    END IF;
    IF p_total_impreso IS NULL OR p_total_impreso <= 0 THEN RAISE EXCEPTION 'Cargá el total del comprobante.'; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM fin.comprobante_item WHERE comprobante_id = p_id) THEN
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
  IF c.sin_detalle THEN
    dif := 0;
  ELSE
    SELECT * INTO t FROM fin.comprobante_totales WHERE comprobante_id = p_id;
    calculado := t.neto_gravado + t.iva + t.no_gravado + t.tributos;
    dif := p_total_impreso - calculado;
    IF abs(dif) > 1 THEN
      RAISE EXCEPTION 'El total impreso (%) no coincide con el calculado (%): revisá cantidades, precios y alícuotas.',
        p_total_impreso, calculado;
    END IF;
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
END
$function$;

COMMIT;
