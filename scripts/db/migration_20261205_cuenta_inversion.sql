-- Cuentas de inversión (Fer, 26/12/2026): lo que se paga por el fondo de comercio de SORELLE (el primer pago, $3.500.000 a USPALLATA
-- 3100 SRL desde PEYA WALLET el 21/12) no es gasto ni disponible: es una inversión. Tipo nuevo `inversion`, al nivel de PRÉSTAMOS DE
-- SOCIOS: no suma al disponible y sólo se mueve con transferencias (la plata que sale de un banco o una caja hacia la inversión). Su
-- saldo positivo es lo invertido.
ALTER TABLE fin.cuenta DROP CONSTRAINT cuenta_tipo_check;
ALTER TABLE fin.cuenta ADD CONSTRAINT cuenta_tipo_check
  CHECK (tipo = ANY (ARRAY['banco', 'caja', 'cartera', 'cobranza', 'socios', 'inversion']));

CREATE OR REPLACE FUNCTION fin.socios_solo_transferencias() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  IF NEW.transferencia_id IS NULL AND NEW.anula_a IS NULL THEN
    t := (SELECT tipo FROM fin.cuenta WHERE id = NEW.cuenta_id);
    IF t = 'socios' THEN
      RAISE EXCEPTION 'Los socios le prestan a la sociedad y es ella la que paga: un gasto pagado con plata de los socios se registra en la caja, con el préstamo de los socios a la caja.';
    ELSIF t = 'inversion' THEN
      RAISE EXCEPTION 'Una cuenta de inversión sólo se mueve con transferencias: lo que se invierte sale de un banco o una caja hacia ella.';
    END IF;
  END IF;
  RETURN NEW;
END $$;

INSERT INTO fin.cuenta (nombre, tipo, sociedad_id)
SELECT 'INVERSIÓN FONDO COMERCIO SORELLE', 'inversion', sociedad_id FROM fin.cuenta WHERE nombre = 'PEYA WALLET';
