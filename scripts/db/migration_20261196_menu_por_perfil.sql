-- Menú por perfil (pedido de Fer, 22/12/2026: a Operaciones no le sirven Ventas importadas, ni Abastecimiento ni Producción, que todavía
-- no se usan). El perfil dice qué pantallas del menú esconde. Es sólo el menú: los permisos siguen siendo los del perfil, y una pantalla
-- escondida se puede abrir con su dirección si el permiso alcanza.
ALTER TABLE org.perfil ADD COLUMN menu_oculto text[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN org.perfil.menu_oculto IS 'Pantallas (href del menú, comun.js) que el perfil no muestra en el menú. Sólo el menú, no los permisos.';

UPDATE org.perfil SET menu_oculto = ARRAY['procesar-ventas.html',
  'tablero-compras.html', 'abastecimiento.html', 'pagos-sin-factura.html', 'comprobantes.html?sin_detalle=1',
  'tablero.html', 'stock.html', 'movimientos.html', 'pedidos.html', 'remitos.html', 'recetas.html', 'produccion.html', 'platos.html',
  'frio.html', 'trazabilidad.html', 'etiquetas.html']
 WHERE nombre = 'Operaciones';
INSERT INTO org.acceso (usuario, evento, detalle, por) VALUES (NULL, 'perfil', 'Operaciones: sin Ventas importadas, Abastecimiento ni Producción en el menú', 'migración');
