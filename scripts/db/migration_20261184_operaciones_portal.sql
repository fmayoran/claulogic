-- Operaciones del portal de Pago24, una por cobro (pedido de Fer, 29/11/2026: en "Pago24 Acepto" había 8 operaciones con crédito y
-- 9 con débito, y en Fudo se cargan todas como "Pago 24 Débito"). El portal (Reportes > Ventas > Por Filtros) lista cada cobro y su
-- detalle dice la forma de pago (crédito o débito, la tarjeta y las cuotas), la tasa y el plazo, los cargos (gasto, IVA, impuesto a
-- los débitos y créditos) y el neto, antes de que se liquide. El extracto (Cta. Cte. Disponible) recién lo trae al liquidarse, con el
-- número del "Pago Cliente" como operación.
--   · Se cruza con el cobro de la venta por importe y hora (`ticket_pago_id`): así se sabe cuándo entra y por cuánto (informado),
--     a qué cuenta va (la del procesador del portal, aunque en el sistema de venta se haya cargado con otro), y la conciliación parea
--     la línea del extracto con su venta por el número de operación.
--   · No mueve plata ni cambia el cobro: es información del procesador, como el neto y la liquidación que informa Fudo Pagos.
BEGIN;

CREATE TABLE fin.operacion_portal (
  procesador_id  uuid NOT NULL REFERENCES fin.procesador(id),
  operacion      text NOT NULL,                 -- Nro. de la operación de cobro (el de la lista del portal)
  pago_cliente   text,                          -- Nro. del "Pago Cliente": la operación con que la trae el extracto
  momento        timestamptz NOT NULL,
  importe        numeric(16,2) NOT NULL,
  estado         text NOT NULL,
  forma_pago     text,                          -- como la dice el portal: "Tarjeta Credito", "Tarjeta Debito"…
  tipo_operacion text CHECK (tipo_operacion IN ('debito', 'credito', 'qr', 'transferencia', 'otro')),
  tarjeta        text,                          -- "Credito > Visa"
  cuotas         int,
  tasa           numeric(6,3),                  -- % del gasto de la operación, sin IVA
  plazo_dias     int,
  plazo_habiles  boolean,
  liquida_el     date,                          -- la fecha de acreditación si el portal la da; si no, fecha + plazo
  neto           numeric(16,2),
  costos         jsonb,                         -- [{concepto, importe}] tal como el detalle del portal
  cuenta_portal  text,
  ticket_pago_id uuid UNIQUE REFERENCES pos.ticket_pago(id) ON DELETE SET NULL,
  traida_en      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (procesador_id, operacion)
);
CREATE INDEX operacion_portal_pago_ix ON fin.operacion_portal (procesador_id, pago_cliente);
CREATE INDEX operacion_portal_momento_ix ON fin.operacion_portal (procesador_id, momento);

COMMENT ON TABLE fin.operacion_portal IS
  'Cada cobro que lista el portal del procesador (Pago24), con su forma de pago, cargos, neto y fecha de liquidación, y el cobro de la venta con que se cruzó.';

COMMIT;
