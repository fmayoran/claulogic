-- PedidosYa de SORELLE deposita desde el 18/12/2026 en la billetera de PedidosYa (Peya Wallet), no en SANTANDER (Fer, 26/12/2026).
-- La cuenta nueva es de SORELLE CIUCIO SA, en la misma sede que SANTANDER, y pasa a ser el "Deposita en" de PEDIDOSYA SORELLE.
-- El lote no guarda la cuenta: la toma del procesador al confirmarse. Las semanas ya confirmadas (pagadas hasta el 11/12) quedan
-- en SANTANDER; las del 18/12 y el 25/12, todavía esperadas, se confirman en PEYA WALLET.
DO $$
DECLARE s fin.cuenta; nueva uuid;
BEGIN
  SELECT * INTO s FROM fin.cuenta WHERE nombre = 'SANTANDER';
  IF s.id IS NULL THEN RAISE EXCEPTION 'No está la cuenta SANTANDER'; END IF;
  INSERT INTO fin.cuenta (nombre, tipo, banco, sede_id, sociedad_id)
       VALUES ('PEYA WALLET', 'banco', 'PEDIDOSYA', s.sede_id, s.sociedad_id) RETURNING id INTO nueva;
  UPDATE fin.procesador SET cuenta_acredita_id = nueva WHERE nombre = 'PEDIDOSYA SORELLE' AND cuenta_acredita_id = s.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'PEDIDOSYA SORELLE no depositaba en SANTANDER'; END IF;
END $$;
