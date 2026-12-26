-- Los dos extractos de PEYA WALLET (el mismo archivo importado dos veces) quedaron sin saldo inicial ni final: el archivo de la
-- billetera redondea el saldo y una fila del 18/12 no cierra por un centavo, y la importación no adivinaba los saldos. Se ponen los del
-- archivo: arranca en cero el 11/12 y termina en $143.053,20 el 21/12 (el sistema da $143.053,21: ese centavo es el redondeo de la
-- billetera). Desde ahora la importación admite hasta un centavo por fila.
UPDATE fin.extracto e SET saldo_inicial = 0, saldo_final = 143053.20
  FROM fin.cuenta c WHERE c.id = e.cuenta_id AND c.nombre = 'PEYA WALLET' AND e.desde = '2026-12-11' AND e.hasta = '2026-12-21'
   AND e.saldo_inicial IS NULL AND e.saldo_final IS NULL;
