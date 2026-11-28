-- Colaboradores duplicados al asignar los pagos (Fer, 28/11/2026): "Alcelmo" y "Alselmo" son Anselmo; "Chimuelo" es Mauricio Chimuelo;
-- "Lautaro" es Lautaro Gabriel Velazquez. Los pagos pasan al que queda, con el rubro de su tipo (los tres son fijos: Sueldos y jornales),
-- cada uno con su local; el jornal de "Lautaro" (horas extras, según Fudo) pasa a horas extra, porque un fijo no cobra jornales.
BEGIN;

UPDATE rrhh.colaborador SET nombre = 'Anselmo' WHERE id = '5dfb00a7-951a-4c38-af4f-01f49fa05ef0';                    -- era Alselmo
UPDATE rrhh.pago SET colaborador_id = '5dfb00a7-951a-4c38-af4f-01f49fa05ef0' WHERE colaborador_id = '526648b3-6b12-4180-a9bb-0f867961f06c';  -- Alcelmo
UPDATE rrhh.pago SET colaborador_id = '16182159-4b91-4d35-a3e2-06c1281f0cc1' WHERE colaborador_id = '62b1b1c8-127f-4eda-aca9-84deb33df054';  -- Chimuelo
UPDATE rrhh.pago SET colaborador_id = '2b7a4c55-8e7b-4e7b-952f-e4a2822f723b', concepto = 'extra'
 WHERE colaborador_id = '5b954fdd-b055-4e74-8f11-5c98c923f171';                                                       -- Lautaro (jornal)

UPDATE fin.clasificacion SET rubro_id = (SELECT id FROM fin.rubro WHERE clave = 'sueldos'), por = org.usuario_actual(), en = now()
 WHERE movimiento_id IN (25962, 25952, 25957);

DELETE FROM rrhh.colaborador WHERE id IN ('526648b3-6b12-4180-a9bb-0f867961f06c', '62b1b1c8-127f-4eda-aca9-84deb33df054', '5b954fdd-b055-4e74-8f11-5c98c923f171');

COMMIT;
