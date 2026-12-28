-- Cuota 1 del fondo de comercio de SORELLE ($6.600.000, 20/11/2026): la pagaron los socios con su plata y no estaba registrada
-- (Fer, 28/12/2026). Transferencia de PRÉSTAMOS DE SOCIOS a INVERSIÓN FONDO COMERCIO SORELLE: sube lo que se les debe y lo invertido;
-- no cambia la caja ni el resultado.
SELECT fin.transferir(
  (SELECT id FROM fin.cuenta WHERE tipo = 'socios' AND activa),
  (SELECT id FROM fin.cuenta WHERE tipo = 'inversion' AND nombre = 'INVERSIÓN FONDO COMERCIO SORELLE'),
  6600000, '2026-11-20', 'Cuota 1 del fondo de comercio de SORELLE, pagada por los socios');
