-- Cargo sobre los pagos que salen de la cuenta de un procesador (pedido de Fer, 02/12/2026): al pagar desde PAGO 24 BLUE, Pago24 le suma
-- un 1% al importe. Ese 1% es un gasto bancario, no parte de la factura: la grilla de egresos y la conciliación automática lo separan.
ALTER TABLE fin.procesador ADD COLUMN cargo_pagos numeric(5,2) CHECK (cargo_pagos > 0 AND cargo_pagos <= 10);
COMMENT ON COLUMN fin.procesador.cargo_pagos IS 'Porcentaje que el procesador suma a los pagos que salen de su cuenta (Pago24: 1%). Va a Gastos bancarios.';
UPDATE fin.procesador SET cargo_pagos = 1 WHERE nombre = 'PAGO 24 BLUE';
