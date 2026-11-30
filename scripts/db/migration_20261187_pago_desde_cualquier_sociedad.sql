-- Pagar desde cualquier cuenta (pedido de Fer, 30/11/2026: "que me aparezcan todos los medios de pago que tienen saldo, sin importar la
-- empresa"). La orden de pago sigue siendo de una sociedad (la de sus comprobantes), pero sus valores pueden salir de una cuenta de otra
-- sociedad. Como con las compras del centro, eso no se lleva como deuda entre sociedades.
BEGIN;

DROP TRIGGER IF EXISTS orden_pago_valor_sociedad ON fin.orden_pago_valor;
DROP FUNCTION IF EXISTS fin.orden_pago_valor_sociedad();

COMMIT;
