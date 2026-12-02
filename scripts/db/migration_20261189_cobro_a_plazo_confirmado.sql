-- Un QR, online o "sin nombre" de Mercado Pago acredita en el momento, salvo que el cliente lo haya pagado con una tarjeta de crédito
-- cargada en la app (Mercado Pago lo libera a plazo). Antes esperaban 12 días todos; desde el 02/12/2026 (pedido de Fer: a los 12 días
-- es difícil de rastrear) se revisan al día siguiente, y quien revisa confirma "se pagó con tarjeta": recién ahí espera 12 días.
ALTER TABLE pos.ticket_pago ADD COLUMN a_plazo_en timestamptz, ADD COLUMN a_plazo_por text;
COMMENT ON COLUMN pos.ticket_pago.a_plazo_en IS 'Confirmado como pagado con tarjeta de crédito en Mercado Pago (se libera a plazo): espera 12 días antes de volver a revisarse.';
