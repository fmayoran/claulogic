-- Pago24 con dos cuentas (pedido de Fer, 29/11/2026): CORTAFUEGO abrió "Pago24 Acepto" y las ventas que se cobran por ahí quedan
-- cargadas en Fudo como Pago24, igual que las de la cuenta 210973.
--   · portal_cuenta: el número de la cuenta del portal que trae el extracto (si el usuario ve más de una cuenta de punto de venta).
--   · cobros_de: el procesador con el que se cargan en el sistema de venta los cobros que también pueden llegar a la cuenta de éste.
--     La conciliación de su cuenta parea sus líneas también contra esos cobros (salen del "a acreditar" de aquél).
BEGIN;

ALTER TABLE fin.procesador
  ADD COLUMN portal_cuenta text CHECK (portal_cuenta IS NULL OR portal_cuenta ~ '^\d{4,12}$'),
  ADD COLUMN cobros_de uuid REFERENCES fin.procesador(id),
  ADD CONSTRAINT procesador_cobros_de_otro CHECK (cobros_de IS NULL OR cobros_de <> id);

COMMENT ON COLUMN fin.procesador.portal_cuenta IS 'Número de la cuenta del portal (Pago24) de la que se trae el extracto, si el usuario ve más de una.';
COMMENT ON COLUMN fin.procesador.cobros_de IS 'Procesador con el que se cargan en el sistema de venta los cobros que llegan también a la cuenta de éste.';

-- La cuenta de siempre queda fijada, por si el mismo usuario del portal pasa a ver la nueva.
UPDATE fin.procesador SET portal_cuenta = '210973' WHERE marca = 'pago24' AND nombre = 'PAGO 24';

COMMIT;
