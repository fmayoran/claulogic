# CLAUDE.md — ClauLogic

## Qué es esto
**ClauLogic es una aplicación independiente.** No es un componente de ClaUsina ni una cápsula de
negocio: tiene su propio repo, su propia base, su propia clave de cifrado y su propio proyecto en
EasyPanel. Lo único que comparte con ClaUsina es el VPS.

**No mezclar las dos.** Si una tarea es de ClaUsina, se hace parado en `/root/clausina`, con su
propio CLAUDE.md. Acá no se leen contextos de marca de ClaUsina ni se tocan sus archivos.

## Qué hace

**Gestión de almacén y producción para un negocio gastronómico.** Identificación de productos,
compras, control de stock, ingresos y egresos de mercadería, control de cámaras de frío, control
de almacenamiento, gestión de recetas y producción.

### Alcance ampliado (decidido el 20/10/2026)
Un **grupo gastronómico** con varios **locales** (puntos de venta) y gestión centralizada: la
administración financiera (tesorería, compras, pago a proveedores) y la logística, que opera desde
un **centro de abastecimiento y producción** (puede tener varios almacenes y varias unidades
productivas). ClauLogic NO es un punto de venta: se **integra** con los POS para traer las ventas,
por el lado financiero (cobros por medio de pago) y por el de consumo (artículo vendido → receta de
venta → descuento teórico de stock).

Decisiones de Fer:
- **Varios POS distintos** entre locales: formato de importación propio + un adaptador por sistema.
  La importación entra a una tabla de recepción idempotente (reimportar un cierre no duplica).
- **Stock por local**: cada local tiene almacén; centro → local es un traslado con remito interno.
  Ventas descuentan consumo teórico; los conteos del local dan la diferencia teórico vs. real.
- **Una sola razón social** (si aparecen más, se agrega con migración a facturas, cuentas y pagos). **Desde el 01/11/2026 hay
  dos**: CORTAFUEGO S R L y **SORELLE CIUCIO SA** (local Sorelle, Maxirest). **CF CENTRAL es un holding que consolida, sin CUIT**
  (decisión de Fer): la caja mayor es plata del grupo, el efectivo de las dos filiales se rinde ahí sin marcarlo como movimiento
  entre sociedades, y los resultados de las filiales se consolidan en la central. Pendiente: empresas en el modelo (facturas,
  IVA, cuentas y procesadores de cada razón social) y facturación de lo que el centro le manda a SORELLE.
- **Contabilidad afuera**: exportaciones para el sistema del contador, sin plan de cuentas propio.
- Los saldos financieros (cuenta corriente de proveedores, cajas y bancos) **se derivan de un libro
  mayor inmutable**, como el stock.
- Esquemas por área: `org` (sedes, usuarios), `logic` (lo existente), `fin` (proveedores, cuentas a
  pagar, tesorería), `pos` (importación de ventas).

Fases: 0 autenticación y permisos por sede → 1 sedes, almacenes por sede, unidades productivas,
traslados → 2 facturas de proveedor y cuenta corriente → 3 tesorería (pagos, retenciones,
conciliación) → 4 integración POS → 5 tablero (food cost, CMV, teórico vs. real, flujo de caja).

### Organización del grupo (decisiones de Fer, 07/11/2026; migración 20261129)
- **Grupo** CF CENTRAL (la sede central): el holding que consolida, sin CUIT ni sociedad. Es dueño del **centro de producción** y de la
  **caja mayor**.
- **Sociedad** (`org.sociedad`: razón social, CUIT validado): CORTAFUEGO SRL y SORELLE CIUCIO S.A. Son dueñas de las **cuentas
  bancarias** y de las **cuentas de cobro** (`fin.cuenta.sociedad_id`, `fin.procesador.sociedad_id`); una cuenta de cobro la usan los
  stores de la sociedad que la tengan en sus medios (la de Mercado Pago de SORELLE: Lo de Titi, Wera y Di Ciucio).
- **Local** (`org.sede` tipo local, `sociedad_id` obligatorio): el lugar físico, con su depósito, su caja de efectivo (de la sociedad del
  local) y sus sistemas de venta. El centro (`tipo = 'centro'`) no tiene sociedad.
- **Store** ("Store" en pantalla; la tabla sigue siendo `org.comercio`): lo que se vende con una marca. Cada local tiene uno o más
  (CORTAFUEGO PARRILLA; Lo de Titi Bodegón y Wera Sushi en SORELLE BODEGON Y SUSHI; Di Ciucio Caffe en SORELLE CAFETERIA).
  Un medio del sistema de venta se asigna sólo a una cuenta de cobro de la sociedad de su local (o del grupo): los combos piden
  `/pos/medios-pago?integracion=` y `PUT /pos/medios/:id` lo vuelve a controlar; el alta rápida (`nuevoMedioPago(sociedad)`) crea
  la cuenta de cobro en la sociedad del local. Con un solo
  store activo, todo lo del local es suyo (`pos.comercio_peso_dia` da peso 1); con varios, se reparte por rubros y tiendas de PedidosYa.
  Un local nuevo nace con un store con su nombre.
- Pantalla **Organización** (`organizacion.html`, Configuración, administrador): el árbol con los sistemas de venta de cada local y las
  cuentas de cada sociedad; alta y edición de sociedades (`/sociedades`, del administrador). "Sedes y puntos de venta" pasó a llamarse
  **Locales y centro** y pide la sociedad del local. En Cuentas y Medios de pago se elige la sociedad (vacía = del grupo).
- **Resultado y tesorería por sociedad** (migración 20261130): cada hecho de `fin.resultado` lleva su `sociedad_id` (la del local; si no
  tiene local, la de la cuenta). Un movimiento de una cuenta de una sociedad (banco, cuenta de cobro) sin venta ni local elegido **no va a
  ningún local**: es de la sociedad y `fin.resultado_comercio` lo reparte entre sus stores por las ventas del mes (regla `sociedad`).
  El estado de resultados se mira del **grupo consolidado**, de una sociedad, "sólo el grupo" (el centro y la caja mayor) o de un store
  (`/fin/resultados?sociedad=&comercio=`); al reclasificar un gasto se elige el store, el grupo o "según la cuenta". El tablero de
  tesorería filtra por la sociedad de la cuenta ("Todo el grupo", cada sociedad, y "Grupo" para las cuentas sin sociedad).
- **Facturas y pagos por sociedad** (migración 20261131): cada comprobante de proveedor es de una **sociedad** (la que lo recibe:
  `fin.comprobante.sociedad_id`, obligatoria; se propone la del último comprobante del proveedor, `GET /fin/sociedad-sugerida`). Una
  **orden de pago** es de una sociedad (sin elegir, la de sus comprobantes): aplica sólo comprobantes de esa sociedad y paga desde
  cuentas de esa sociedad o del grupo (la caja mayor); lo controlan triggers en la base. La cuenta corriente (`fin.movimiento_cc`)
  toma la sociedad de lo que la mueve (trigger); `fin.saldo_proveedor_sociedad` da el saldo por proveedor y sociedad
  (`fin.saldo_proveedor` sigue siendo el total con el grupo). **Libro IVA compras y retenciones practicadas, uno por sociedad** (su
  CUIT): con "Todas las sociedades" se baja un archivo por cada una. Facturas, Órdenes de pago y Cuenta corriente filtran por sociedad;
  el pago rápido y el asistente de abastecimiento ofrecían sólo las cuentas de la sociedad del comprobante y las del grupo. **Desde el
  30/11/2026 (Fer) se paga desde cualquier cuenta con saldo, de cualquier sociedad** (migración 20261187 sacó el trigger
  `orden_pago_valor_sociedad`; la orden de pago sigue siendo de la sociedad de sus comprobantes y no se lleva deuda entre sociedades):
  `cuentasParaPagar` lista los bancos y las cajas aunque estén en cero o en negativo (Fer, 12/12/2026: la caja mayor queda negativa hasta el arqueo; 28/12/2026: un banco, por una acreditación que todavía no está en el extracto), primero los de la sociedad y el grupo, con la sociedad entre paréntesis, sin el
  efectivo de los locales.

### Las cuatro decisiones del modelo (no las deshagas sin entender por qué están)

1. **El stock NO se guarda: se deriva.** No hay ninguna columna `cantidad_actual`. El stock sale
   de sumar `logic.movimiento`, que es un libro mayor inmutable. Guardar el stock como número es
   cómodo el primer día y es el origen de todos los problemas después: dos operaciones simultáneas
   lo pisan, una corrección a mano lo desvía, y cuando el número del sistema no coincide con el de
   la estantería nadie puede saber cuál miente ni desde cuándo. Derivándolo, cada unidad tiene su
   movimiento con fecha, motivo y responsable. Se consulta por `logic.stock` y `logic.stock_producto`.

2. **El libro mayor es inmutable, y se hace cumplir en la BASE.** Triggers bloquean UPDATE, DELETE
   y TRUNCATE sobre `logic.movimiento`. Para revertir algo se asienta un movimiento nuevo con
   `anula_a`, y quedan los dos. No se reescribe el pasado — ni desde la app, ni desde pgadmin, ni
   desde un script apurado.

3. **Todo en la unidad base del producto.** Se compra en cajas, se cocina en gramos y se cuenta en
   unidades. `logic.presentacion` convierte la presentación de compra a la base. `logic.unidad`
   tiene la magnitud (masa/volumen/conteo) para que no se pueda convertir kg a litros.

4. **Cantidades y plata en NUMERIC, nunca en float.** 0,1 + 0,2 en coma flotante no da 0,3, y un
   inventario que no cierra por centésimas es un inventario que nadie vuelve a mirar.

### Reglas que impone la base

- Un producto **perecedero exige lote** en cada movimiento: sin lote no hay vencimiento ni
  trazabilidad, que es lo que de verdad se le pide a un almacén gastronómico.
- Un lote tiene que pertenecer al producto del movimiento.
- Cantidades siempre positivas; el sentido lo dan `origen_id` y `destino_id`. Origen NULL = entra
  al sistema, destino NULL = sale, los dos = traslado.
- Una **cámara, heladera o freezer no se puede dar de alta sin rango de temperatura**: sin eso no
  hay contra qué comparar y el control de frío no existe.

- Todo producto pertenece a una **categoría**; toda ubicación (heladera, cámara) a un **almacén**.
- Un **ajuste** no escribe el stock: se registra lo contado y `logic.ajustar_stock` asienta el
  movimiento por la diferencia. El conteo queda en `logic.ajuste` aunque la diferencia sea cero.
- El **costo vigente** sí se guarda (`producto.costo_base`, por unidad base): actualizarlo es una
  decisión al recibir la compra (`compra_item.costo_decision`). Cada cambio lo asienta un trigger
  en `logic.costo_historial`, inmutable.
- El **stock puede quedar negativo** por ahora: decisión de Fer (20/10/2026), a revisar.

- **Compra y factura son cosas distintas**: la compra es la mercadería (pedido y recepción, precios netos,
  total con IVA estimado por la alícuota habitual de cada producto); la factura (`fin.comprobante`) tiene
  número, IVA real y percepciones, y puede no coincidir. Desde la compra recibida, quien tiene finanzas ve
  "Factura y pago": **Cargar factura** abre el comprobante con la compra vinculada y sus renglones
  copiados (`comprobantes.html?compra=&proveedor=`), y **Pagar** abre la orden de pago con el comprobante
  tildado por lo pendiente (`ordenes-pago.html?proveedor=&comprobante=`).
- **Pago rápido** (`pagoRapido` en `comun.js`, decisión de Fer: pocos usuarios, menos pasos): "Pagar" en la
  compra o el comprobante abre un diálogo con cuenta (banco = transferencia, caja = efectivo), importe y
  fecha; arma la orden de pago y la registra en un paso (si no se puede registrar, borra el borrador).
  Con cheques o retenciones, la orden de pago completa. La compra estima IVA sólo si el proveedor es
  responsable inscripto.
- Las **compras recibidas** no se editan ni se borran, y sus movimientos (como los de una
  producción) no se anulan sueltos. Recibir crea lote sólo para perecederos; los no perecederos se
  mueven sin lote.
- **Producir** recalcula el plan FEFO adentro de la transacción con los ingredientes bloqueados
  (`logic.bloquear_stock`) y no produce si algo no alcanza. La merma de la receta se suma sobre la
  cantidad neta: neto / (1 - merma).
- Las **unidades del sistema** (g, kg, ml, l, u) no cambian de equivalencia; las demás tampoco si
  son base de algún producto. La de **referencia** (una por magnitud) es la que muestra costos.
- La conexión fija la zona horaria en `America/Argentina/Buenos_Aires`: "hoy" es el de la cocina.

### Identificación (GS1)
- **SKU** = `producto.codigo`, propio del negocio. Si se deja vacío al crear, lo genera la base con el
  **prefijo de la categoría** (`LAC-0001`, trigger `producto_sku` con candado por categoría): sigue al mayor
  número con ese prefijo, así que uno tipeado con el mismo formato no se pisa. Las categorías tienen su
  pantalla (`categorias.html`): nombre, prefijo (2 a 6, único, se sugiere del nombre) y activa. **GTIN** en `logic.gtin`, siempre en 14 dígitos
  con dígito verificador validado en la base.
- El GTIN de **fabricante** va en la **presentación** (cada nivel de empaque tiene el suyo: sachet
  y caja son códigos distintos). Escanearlo resuelve producto y cantidad.
- Todo producto nace con un **GTIN interno** con prefijo **040** (rango GS1 de circulación
  restringida dentro de una empresa, 040-049). No hay prefijo de empresa GS1 Argentina todavía:
  si se tramita, los elaborados pasan a GTIN reales. Los 04x los genera sólo la secuencia; un 04x
  tipeado o de otro fabricante se rechaza.
- **Código de lote** limitado a 20 caracteres del juego GS1 (sin espacios ni acentos): es el AI (10).
- **Etiqueta de lote** = QR con **GS1 Digital Link** (`/01/<GTIN>/10/<lote>?17=<AAMMDD>`); la app
  resuelve esa ruta y abre la trazabilidad. Etiqueta de góndola = EAN-13 del GTIN interno. Los
  códigos se generan en el servidor con `bwip-js`, con zona de silencio incluida.
- La lectura (`app/gs1.js`) entiende GTIN suelto, cadenas de AIs con o sin separador GS (los
  lectores en modo teclado lo mandan como Ctrl+]), formato entre paréntesis y Digital Link. Cámara:
  BarcodeDetector si el navegador lo trae; si no, `@zxing/library`, servido desde la app.
- La URL que va en los QR sale de `APP_URL` si está definida; si no, del pedido (`trust proxy`).
- **Catálogo externo** (`app/catalogo.js`): al escanear en Productos un GTIN desconocido se consulta
  **Open Food Facts** (base pública de la comunidad, 3 s de espera máxima) y se precompletan
  nombre, unidad base y presentación. Es sugerencia: nada se guarda en el producto sin que el
  encargado lo revise y guarde. Caché en `logic.catalogo_externo` (encontrados 180 días, no
  encontrados 30). Es la única llamada de la app a un tercero; si algún día hay prefijo GS1,
  la fuente oficial es Verified by GS1.
- **Foto de producto** (`app/fotos.js`, `logic.producto_foto`): una por producto, en la BASE (el
  disco del contenedor se pierde en cada deploy). Propia (el navegador la achica a 800 px + miniatura
  de 160 antes de subirla) o **copia** de Open Food Facts con atribución CC BY-SA obligatoria; nunca
  se enlaza al servidor de ellos. Sólo JPEG/PNG/WebP verificados por contenido (un SVG ejecutaría
  código). La descarga de afuera toma la URL de la caché, nunca del navegador, y exige el host.
  Su servidor de imágenes tarda 5-9 s: la vista previa la baja y la deja en la caché, y guardar
  la copia desde ahí.

### Autenticación y permisos (fase 0, 20/10/2026)
- Esquema `org`: `sede` (centro | local), `usuario`, `usuario_sede` (rol por sede), `sesion`,
  `dispositivo`, `acceso` (registro inmutable de entradas, fallos y cambios de permisos).
  `logic.almacen.sede_id` ata cada almacén a una sede; hoy hay una sola, "Centro".
- **Roles por sede**: encargado, operador, consulta. El **administrador** es global. El catálogo
  (productos, recetas, proveedores, unidades, compras) lo gestiona el **encargado del centro**.
  Anular un movimiento y configurar almacenes o ubicaciones es de encargado de esa sede. Mover el
  costo vigente al recibir una compra también es del catálogo: un operador recibe manteniendo costo.
- **La firma y el permiso por sede los pone la BASE**: la app fija `logic.usuario` en cada conexión
  que presta el pool (`db.js`, AsyncLocalStorage) y los triggers de `movimiento`, `ajuste` y
  `lectura_temperatura` verifican rol de encargado u operador en la sede de la ubicación y escriben
  `registrado_por`. Desde la app (`logic.origen=app` en la cadena de conexión) sin usuario, la base
  rechaza: falla cerrado. Desde psql no se verifica.
- Permiso por ruta en `app/auth.js` (`POLITICA`): una ruta que modifica y no está en la lista exige
  `catalogo`. Una ruta nueva arranca cerrada.
- **Finanzas en partes** (pedido de Fer, 30/11/2026; migración 20261185): además de `finanzas` (todo), `org.usuario.fin_ingresos_ver`
  (ve el proceso de ingresos con sus datos, el tablero de tesorería y la jornada de Inicio, sin ejecutar nada: todas las lecturas de `/pos/` y las de tesorería corren como finanzas) y `fin_proveedores` (facturas de proveedor, órdenes de pago y cuenta corriente), con sus
  casillas en Usuarios. `parteFinanzas` en `auth.js` abre a cada parte sólo sus rutas (`FIN_PROVEEDORES`, `FIN_INGRESOS_LECTURA`, ésta sólo
  GET y la conciliación sólo con `lado=ingresos`) y el pedido corre como finanzas; quien sólo ve ingresos tampoco trae ni importa ventas
  aunque sea operador del local. En la base, `org.exigir_finanzas_proveedores()` en comprobantes y órdenes de pago, y
  `fin.movimiento_tes_firma` deja a `fin_proveedores` asentar sólo movimientos de una orden de pago en una caja. En el navegador,
  `puede.fin_ingresos` y `puede.fin_proveedores`; Ingresos en modo consulta (`body.solo-ver`: aviso y sin botones de acción) y el pago
  rápido ofrece sólo cajas.
- **Perfiles de usuario** (pedido de Fer, 22/12/2026; migración 20261193): `org.perfil` (nombre, las mismas casillas que el usuario y
  `rol_sedes`, un rol para todas las sedes activas) y `org.usuario.perfil_id` (NULL = personalizado, como antes). **El perfil manda**
  (decisión de Fer): los triggers `usuario_del_perfil` y `usuario_roles_perfil` copian sus casillas y sus roles al usuario, cambiar el perfil
  cambia a todos los que lo tienen (`perfil_a_usuarios`, que pasa por `queda_un_admin`) y un local nuevo o reactivado pasa solo a los
  usuarios de un perfil con rol en las sedes (`sede_a_perfiles`). Todo lo que verifica permisos sigue leyendo `org.usuario` y
  `org.usuario_sede`. Arrancó con **Administrador** (fer) y **Operaciones** (ver ingresos, proveedores y operador en todas las sedes;
  asador.cortafuego). En Usuarios, el perfil se elige en el usuario y los perfiles se editan en su sección (`/perfiles`, administrador).
- **Rendir efectivo** (pedido de Fer, 22/12/2026; migración 20261194): casilla `fin_efectivo` (usuario y perfil; Operaciones la tiene). En el
  paso 2 de Ingresos (el resto sigue en consulta, `body.rinde-efectivo`) rinde el efectivo de un local con sus gastos y carga diferencias
  de caja: `FIN_EFECTIVO` en `auth.js` corre esas dos rutas como finanzas. **Sólo a la caja mayor** (decisión de Fer; `fin.es_caja_mayor`:
  la caja de la sede central), y la base lo vuelve a controlar en `fin.movimiento_tes_firma` (movimientos de la cuenta de efectivo de un
  local y la entrada de su transferencia a la caja mayor). **Una diferencia de caja cargada por alguien que no es administrador deja un
  aviso** (`org.aviso`, decisión de Fer): el administrador lo ve arriba de cualquier pantalla al entrar (`avisosAdmin` en `comun.js`, cuenta
  en `/sesion`) hasta tocar "Visto" (`/avisos`, administrador).
- **Ver como un perfil** (pedido de Fer, 22/12/2026; migración 20261195): un administrador elige "Ver como…" abajo del menú y la sesión
  (`org.sesion.ver_como`) toma los permisos del perfil en `sesionDe` (menú, pantallas y rutas; los roles, el del perfil en cada sede
  activa). Mientras tanto la app rechaza toda modificación salvo `POST /cuenta/ver-como`, que vuelve (aviso arriba de cada pantalla).
  Queda en el registro de accesos.
- **Modo consulta sin acciones** (Fer, 22/12/2026, viendo como Operaciones: en Extractos le pedía importar): en Ingresos, `body.solo-ver`
  esconde todos los botones, campos, archivos y "cómo bajarlo" del proceso, salvo los que sólo muestran (`.ver`, `.ir`, ayuda, ver más,
  imprimir, la cuenta elegida, seguir y volver) y, con rendir efectivo, los del paso 2. En Inicio, sin finanzas, no hay "Traer ahora" y las
  acciones de la jornada dicen "Ver" (salvo Rendir para quien rinde).
- **Menú por perfil** (Fer, 22/12/2026; migración 20261196): `org.perfil.menu_oculto` (los href del menú de `comun.js` que no muestra;
  se eligen en el perfil, un tilde por área y por pantalla). Es sólo el menú: los permisos no cambian. Operaciones no ve Ventas importadas,
  Abastecimiento ni Producción (todavía no se usan).
- **Órdenes de pago a colaboradores** (Fer, 27/12/2026; migración 20261208; reemplaza a "Pagar colaboradores en efectivo" del 22/12, migración
  20261197): la casilla sigue siendo `fin_colab_efectivo` (usuario y perfil; Operaciones la tiene) y ahora quiere decir órdenes de pago.
  Operaciones entra a **Colaboradores** (`legajos.html`, `body.solo-orden`: sin "Nuevo colaborador", ve la ficha entera y cambia sólo el alias,
  `PUT /fin/colaboradores/:id/alias`) y en cada fila, la ficha o el panel de pagos toca **"Orden de pago"**: el diálogo de siempre (`PagoColab`
  con `orden: true`) sin cuenta ni fecha, sólo **efectivo o transferencia**; por transferencia exige el alias del colaborador (pantalla y
  servidor). Queda en `rrhh.orden_pago` (pendiente, ejecutada o anulada; no se edita ni se borra) **sin mover plata**. El administrador (finanzas
  completo) las paga en **Colaboradores > Órdenes de pago** (`ordenes-colaboradores.html`): elige la caja (efectivo) o el banco (transferencia,
  con el alias y el CBU para copiar) y la fecha; `POST /fin/colaboradores/ordenes/:id/ejecutar` registra el egreso y el pago como
  `POST /fin/colaboradores/pagos` (`registrarPago`) y ata el movimiento a la orden. Anular pide motivo (también quien la armó). Las pendientes se ven
  debajo de "Falta pagar" en la grilla, en el panel de pagos y en la tarjeta del diálogo, que las descuenta de lo que resta. `FIN_COLAB` en
  `auth.js` abre armar y anular órdenes, el alias y lo que leen esas pantallas (`GET /fin/colaboradores`, ahora con la ficha completa,
  `/pagos` y `/ordenes`). La base: `rrhh.orden_pago_firma` (arma o anula quien tiene finanzas o el permiso; ejecuta sólo finanzas) y quien sólo
  tiene este permiso ya no asienta movimientos (salió su rama de `fin.movimiento_tes_firma` y `fin.movimiento_tes_colaborador`).
  `pagar-colaborador.html` redirige a Colaboradores.
- **Pantalla de entrada por perfil** (Fer, 22/12/2026; migración 20261198): `org.perfil.inicio` (href del menú; NULL = Inicio). Con
  una elegida, Inicio sale del menú, sus enlaces van a esa pantalla e `index.html` redirige (`u.inicio` en `/sesion`, también en "Ver como").
  Operaciones entra al Tablero de ventas (Inicio tenía demasiada información). Se elige en el perfil, en Usuarios.
- Entrada con **usuario y clave** (scrypt N=2^15, ojo con la RAM antes de subirlo). Cookie HttpOnly,
  SameSite=Lax, en la base sólo el sha256 del token. Las mutaciones exigen `application/json` (CSRF).
  12 h de inactividad, 7 días como máximo. Al quinto fallo, 15 min de bloqueo; además, freno por IP.
- **PIN** (4-6 dígitos, sin series) sólo en un **dispositivo de cocina** que habilitó un encargado o
  admin entrando con su clave. Ahí las sesiones duran 30 min sin uso. Al quinto PIN malo se
  inhabilita hasta entrar con clave. Los dispositivos se revocan desde Usuarios.
- El nombre de usuario no cambia (firma el historial), un usuario no se borra (se desactiva) y la
  base no deja quedar sin administrador activo.
- **Primer administrador o recuperación** desde la consola del contenedor, que imprime una clave
  temporal: `docker exec -it $(docker ps -q -f name=claulogic_app.1.) node admin.js admin <usuario> "<Nombre>"`
  (o `... node admin.js clave <usuario>` para blanquear).

### Sedes, remitos y pedidos (fase 1, 21/10/2026)
- **Sedes**: las da de alta el administrador (`sedes.html`); un local nuevo nace con almacén
  "Depósito" y ubicación "General". El nombre de almacén es único **dentro de la sede**. Una sede con
  stock o con remitos abiertos no se desactiva.
- **Lo que cada uno ve**: stock, movimientos, ajustes, frío, producciones, remitos, pedidos, almacenes
  y unidades productivas, sólo de sus sedes (`filtroSedes` en `auth.js`, que además acepta
  `?sede=`). El catálogo es común. Las compras sólo las ve quien tiene rol en un centro.
- **Un traslado entre sedes sólo con remito**: lo rechaza el trigger `movimiento_firma` si no trae
  `remito_id`. Con remito, el permiso se verifica en la punta de la sede que despacha.
- **Remito** (`logic.remito`, `RI-000001`): borrador → despachado → recibido, o anulado. Decisión
  de Fer: **traslado directo**, sin stock en tránsito: despachar asienta los traslados al local en el
  momento. El local confirma lo recibido; la diferencia exige motivo y queda como **merma** (faltante)
  o **ajuste** (sobrante) atados al remito. Despachado y sin recibir, sólo el encargado de origen
  anula (vuelven los traslados). Recibido no se anula: remito de devolución. Despachar exige stock
  suficiente por lote y ubicación (a diferencia de los egresos sueltos).
- **Nota de pedido** (`logic.pedido`, `NP-000001`): manual, sin mínimos por local (decisión de Fer).
  El local la arma y la envía; el centro la convierte en remito con lotes por FEFO y avisa lo que
  no alcanza. Si se anula el remito, el pedido vuelve a "enviado".
- **Unidad productiva** (`logic.unidad_productiva`): sector de una sede con almacén de insumos y
  ubicación de salida de la misma sede. Recetas y producciones se asignan a una (opcional).
- Pendiente: mínimos de stock por sede (hoy el mínimo es uno por producto, y en una vista de varias
  sedes compararlo es orientativo).

### Finanzas: comprobantes y cuenta corriente (fase 2, 21/10/2026)
- Esquema `fin`. **Permiso de finanzas** global por usuario (`org.usuario.finanzas`, lo da un admin):
  todo `/api/fin/` lo exige, también para leer, y `fin.registrar_comprobante` y
  `fin.anular_comprobante` lo vuelven a verificar en la base. Un usuario sólo de finanzas no
  necesita sedes. Decisión mía, avisada a Fer: la deuda no la ve un operador.
- **Comprobante** (`fin.comprobante`): factura, nota de crédito o de débito, letra A/B/C/M, renglón por
  renglón (decisión de Fer) con producto opcional, precio neto, descuento y alícuota; más percepciones
  e impuestos. Vinculado a compras recibidas **sólo como referencia**, sin control de importes
  (decisión de Fer). La razón social es **responsable inscripta**: A y M discriminan IVA; en B y C la
  base no admite alícuota. El IVA se calcula por alícuota sobre el neto sumado (como la factura), en
  la base, también para la vista previa (`/fin/comprobantes/calcular`). Se carga el total impreso:
  hasta $1 de diferencia se guarda como redondeo; más, no se registra.
- Borrador → registrado → anulado. Registrado no se edita: se anula (movimiento inverso) y se recarga,
  o se hace nota de crédito. **"Corregir"** (Fer, 02/12/2026) lo hace en un paso para uno registrado sin pagos ni liquidación de PedidosYa:
  `POST /fin/comprobantes/:id/corregir` lo anula y crea un borrador igual (renglones, percepciones y compras) que se abre para editar.
  **"Editar"** (Fer, 02/12/2026; migraciones 20261190 y 20261191; reemplaza a "Corregir"): `PUT /fin/comprobantes/:id/registrado`.
  Si no cambia nada de la deuda, se edita en el lugar (punto de venta, número, vencimiento, CAE, notas, renglones y percepciones):
  `fin.abrir_edicion_registrado` habilita la edición sólo en esa transacción (`fin.edita_registrado`) y `fin.cerrar_edicion_registrado`
  exige que el total calculado siga dando el registrado (hasta $1, redondeo); el renglón de la cuenta corriente conserva el número viejo en
  su texto. Si cambia el proveedor, la sociedad, el tipo, la letra, la fecha, el total, "sin detalle" o el asociado y **no tiene pagos**
  (ni orden de pago, ni pago vinculado, ni liquidación de PedidosYa), en la misma transacción se anula el original ("Editado: cambió …") y
  se registra el nuevo; con pagos, eso queda fijo en pantalla y el servidor lo rechaza. El total se manda sólo si se tocó. No se anula una factura con notas registradas asociadas. Mismo número,
  mismo proveedor: no se carga dos veces (salvo que el anterior esté anulado).
- **Cuenta corriente** = libro mayor inmutable `fin.movimiento_cc` (haber: lo que se debe; debe: lo que
  lo baja). El saldo se deriva (`fin.saldo_proveedor`), como el stock. `fin.comprobante_pendiente`:
  hasta la fase 3, pendiente = total menos notas de crédito asociadas.
- **Factura directa** (sin compra): en los renglones, la descripción ofrece los productos (trae unidad de
  referencia y alícuota habitual, y queda vinculada) o acepta un concepto libre (flete, servicio). Registra la
  deuda; la mercadería entra al stock sólo al recibir una compra. **Recibir mercadería** (factura que llega
  con la mercadería, decisión de Fer): desde la factura directa (borrador o registrada, con renglones de
  producto y sin compra vinculada) `POST /compras/desde-comprobante/:id` arma la compra pedida con esos
  renglones (unidad del renglón = código de unidad o nombre de presentación; precio = importe redondeado),
  la vincula y abre la recepción (`compras.html#<id>/recibir`). A una factura registrada se le puede
  SUMAR un vínculo con compra (migración 20261102); guardar un borrador no borra el vínculo con una
  compra todavía sin recibir. **Vencimiento** propuesto: fecha del
  comprobante + plazo del proveedor (sin plazo, la misma fecha), editable.
- **Pagos sin factura** (pedido de Fer, 15/11/2026; migración 20261147): muchas compras se registraron desde el extracto como egresos
  con rubro, sin proveedor ni factura (270 por $116,9 M al 15/11). `pagos-sin-factura.html` (Registros) los lista (por defecto las líneas
  de compras y servicios; con un tilde, también sueldos, impuestos y bancarios) y "Cargar factura" abre `comprobantes.html?pago=<id>` con
  fecha, sociedad, total y un renglón con el rubro, como no fiscal, y el proveedor si su nombre aparece en el concepto o el destinatario.
  Al registrarla queda **pagada con ese pago**: `fin.pago_previo` (factura, movimiento de tesorería, importe) y un movimiento `pago` en la
  cuenta corriente. **No mueve plata ni cambia el estado de resultados**: el costo sigue saliendo del egreso, en el mes del pago (decisión
  de Fer). En una factura registrada, "Ya está pagado…" elige el pago entre los sin factura (sociedad de la factura o del grupo); se
  desvincula con una anulación en la cuenta corriente. Un pago cubre varias facturas y una factura varios pagos, sin pasar lo que salió
  (trigger diferido) ni lo pendiente (`comprobante_pendiente` lo descuenta); una factura con pagos vinculados no se anula. La mercadería
  entra al stock sólo si se toca "Recibir mercadería" en la factura (opcional, decisión de Fer).
  **Armar proveedores y comprobantes** (mismo día, porque cargar uno por uno los 270 no era práctico): en esa pantalla, el servidor propone
  el proveedor de cada pago (`proveedorDelPago` en `finanzas.js`: en un gasto de Fudo, lo que va después de la categoría; en el efectivo de
  SORELLE, la descripción; si no, el destinatario de Mercado Pago sin "Transferencia enviada", o el concepto del banco), agrupa por nombre
  (sin acentos ni "SA", "SRL"…; un grupo contenido en otro se junta) y reconoce los proveedores ya cargados. Fer revisa nombres, elige uno
  existente, la sociedad si los pagos son del grupo, o destilda; al crear (`POST /fin/pagos-sin-factura/armar`, una transacción por
  proveedor) se dan de alta los que faltan y un comprobante **X por pago**, registrado y pagado con él. La sociedad de cada comprobante: la
  del local clasificado en el pago, si no la de la cuenta; si el rubro es del centro, la de las compras del centro (abajo).
- **Mercadería e insumos son del centro** (decisión de Fer, 15/11/2026; migraciones 20261148 y 20261149): lo que se compra de
  mercadería e insumos es de CF CENTRAL, pague la cuenta que pague; el costo llega a cada local cuando el centro le traslade la mercadería
  (pendiente: imputar el costo al local con el remito). `fin.rubro.del_centro` marca esos rubros (todos los "Mercadería · …", Mercadería
  varios, Descartables y packaging, Limpieza, Vajilla y utensilios) y un trigger en `fin.clasificacion` les pone la sede central y les
  saca el comercio, se clasifiquen como se clasifiquen; las reglas con esos rubros no llevan sede. Se reclasificaron los 222 movimientos
  de octubre y noviembre ($89,6 M; respaldo en `/root/claulogic_respaldos/clasificacion_antes_centro_20261115.sql`): en el estado de
  resultados quedan en "sólo el grupo" y no restan en los locales mientras no haya traslados. Sus facturas van siempre a la sociedad de
  `org.sociedad.compras_del_centro` (CORTAFUEGO), aunque las pague una cuenta de SORELLE (eso no se lleva como deuda entre sociedades).
  El 15/11/2026 se armaron en bloque (con `proponerProveedores` y `armarComprobantes` desde la consola del contenedor) los 222 comprobantes X
  de esos pagos, de 47 proveedores (41 nuevos, con la nota "Creado desde los pagos sin factura"). Criterios aplicados: "Pesce" (efectivo de
  SORELLE) es Pecse Pescadería; "Juan" quedó "Juan (verdulería)"; lo comprado por el personal o sin nombre de comercio (Camila, Personal por
  día, Gastos chicos varios, Vinos, "Carnicería", "Limpieza", "Verdulería", "Tortas") fue a "Compras varias sin proveedor identificado".
- **Pantalla de Proveedores** (pedido de Fer, 15/11/2026: el foco en los que ya están, no en el alta): grilla con buscador y filtros
  (todos, con saldo, sin CUIT, inactivos); para finanzas, cifras arriba y por proveedor el último comprobante, lo comprado en 30 días y el
  saldo con "vencido" (`GET /fin/proveedores/resumen`), ordenada por lo comprado. "Nuevo proveedor" arriba y "Editar" por fila abren el
  mismo diálogo; "Movimientos" abre un panel lateral con los datos y los últimos 20 comprobantes, **una fila por comprobante** con lo
  facturado y lo pagado (no una línea por la factura y otra por el pago; Fer, 15/11/2026), lo pendiente debajo y "Ver detalle" con las
  líneas de la cuenta corriente; y el enlace a la cuenta corriente completa. `proveedores.html#nuevo` abre el alta.
- **Tablero de compras** (`tablero-compras.html`, pedido de Fer, 24/11/2026; primero en Abastecimiento y en Tableros): lo estadístico de
  compras y pagos, con los períodos de los otros tableros y por sociedad. Cifras con variación (comprado, pagado, deuda al cierre,
  vencido hoy, plazo de pago ponderado sin los X armados desde un pago ni los compensados en una liquidación), compras y pagos por mes
  (`GET /fin/compras/tablero`), por rubro y por proveedor (a su ficha), precios contra la compra anterior, pagos por medio y por
  proveedor. Lo pagado no incluye las facturas de PedidosYa (se compensan en la liquidación). Sus pestañas "Compras del período" y
  "Pagos realizados" salieron de Cuentas por pagar, que queda operativa (pendiente y calendario), y las cifras generales de la grilla
  de Proveedores también. **Producción** arranca con el tablero de food cost (`tablero.html`).
- **Ficha del proveedor** (pedido de Fer, 24/11/2026: una visión centrada en el proveedor, en vez de tantas pantallas sueltas):
  `proveedores.html#p/<id>` (tocar una fila de la grilla), con sus datos, para transferir, cifras (saldo, vencido, comprado en 30 días,
  último comprobante) y acciones (**Cargar factura** = `comprobantes.html?proveedor=`, **Pagar** = pago rápido si hay una pendiente o la
  orden de pago si hay varias, **Hacer un pedido** = `abastecimiento.html?proveedor=<id>#nuevo`, Editar), y pestañas Facturas (con
  "Pagar" por factura), Pagos (líneas `pago` de la cuenta corriente, con su orden de pago), Cuenta corriente (del más nuevo al más viejo)
  y Compras (`/compras?proveedor=`). Reemplaza el panel lateral de "Movimientos". Abierta desde Cuentas por pagar o el Tablero de compras (`?volver=<pantalla>`), "Volver" regresa a esa pantalla (Fer, 08/12/2026). Compras, Facturas de proveedor, Órdenes de pago y
  Cuenta corriente salieron del menú (`OCULTAS` en `comun.js`: las encuentra "Buscar o ir a…"). El buscador de la grilla, con 4
  dígitos o más, lista las facturas con ese número. **Exportaciones para el contador** (`exportaciones.html`, Finanzas): libro IVA
  compras y retenciones practicadas del mes (por defecto el anterior), uno por sociedad; salieron de Facturas y Órdenes de pago.
- **Datos para transferir** (pedido de Fer, 17/11/2026; migración 20261154): el proveedor tiene banco, titular de la cuenta, **CBU o CVU**
  (22 dígitos, sin espacios; la base controla los dos verificadores con `fin.cbu_valido`, el mismo cálculo para CVU) y **alias** (6 a 20
  letras, números, punto o guion). Se cargan en Proveedores ("Para transferir"); en su panel y en el **pago rápido** (siempre, también si arranca en una caja; Fer, 12/12/2026)
  se muestran con "Copiar" (`datosTransferencia` en `comun.js`, `dl.datos-tr`). El CBU cargado entra en `fin.proveedor_cbu` y **manda**
  sobre el deducido de los pagos, así la grilla de egresos reconoce al proveedor desde la primera transferencia.
- **Cuentas por pagar** (pedido de Fer, 18/11/2026; `cuentas-pagar.html`, primera de Compras, sólo finanzas; `GET /fin/cuentas-por-pagar?sociedad=`; el proveedor con su razón social debajo si es distinta, Fer, 09/12/2026):
  cifras (a pagar, vencido, vence en 7 días, mercadería por recibir, recibido sin factura), **antigüedad** por tramos de vencimiento (tocar
  uno filtra), **facturas por pagar** por factura (con "Pagar", el pago rápido) o por proveedor (orden de pago, cuenta corriente),
  **mercadería por recibir** (compras pedidas o en borrador, "Recibir"/"Seguir" en el asistente), **recibido sin factura** (compras
  recibidas sin comprobante registrado, "Cargar factura"), notas de crédito a favor y cheques propios por debitar. No guarda nada. Las
  compras son del centro y no se filtran por sociedad.
  **En Finanzas, debajo del Tablero de tesorería** (Fer, 30/11/2026): las cifras de arriba filtran (vencido y vence en 7 días, las
  facturas; por recibir y recibido sin factura, sólo su lista), sin el cuadro de antigüedad (las facturas a todo el ancho), y **varias
  facturas en un pago**: se tildan las de un mismo proveedor y sociedad (tildar una de otro empieza otra selección) y "Pagar juntas", o
  "Pagar todo" en la vista por proveedor (agrupada por proveedor y sociedad). `pagoRapido({ comprobantes })` arma una sola orden de
  pago y aplica lo pagado, en pesos enteros, de la más vieja a la más nueva, cada una hasta su pendiente; lo que sobra queda a cuenta.
  Pestañas (mismo día): **Calendario de pagos** (`/fin/cuentas-por-pagar/calendario?semanas=`: lo que vence por semana de lunes a domingo,
  lo vencido en la semana en curso, cheques por fecha de pago, contra el disponible de hoy en bancos y cajas de la sociedad y del grupo;
  no suma lo que entra), **Compras del período** (`/compras`: por proveedor contra el período anterior, por rubro de los renglones, y
  precios: último costo por unidad de referencia de cada producto recibido contra la compra anterior) y **Pagos realizados** (`/pagos`:
  valores de las órdenes de pago, retenciones y egresos vinculados a facturas por `fin.pago_previo`, por medio y por proveedor). Los
  270 comprobantes X armados desde los pagos recibieron el rubro de su egreso en el renglón (migración 20261156).
- **Comprobantes sin detalle** (pedido de Fer, 30/11/2026, temporal: avanzar con la cuenta corriente de proveedores sin cargar los
  renglones; migración 20261186): tilde "Sin detalle" en Facturas (`fin.comprobante.sin_detalle`): se registra sólo por el total impreso,
  sin renglones, compras ni percepciones, y sin el control contra lo calculado (`fin.registrar_comprobante`). Entra en la cuenta corriente,
  se paga y se aplica como cualquier otro; queda **fuera del libro IVA** (no se sabe el neto ni el IVA). **Lleva un rubro**
  (`fin.comprobante.rubro_id`, obligatorio al cargarlo; se propone el habitual del proveedor, `GET /fin/rubro-sugerido`; migración 20261192,
  Fer 11/12/2026: sin renglones, sus pagos no entraban en ninguna línea del estado de resultados, $17,8 M en diciembre): su pago va entero a
  ese rubro (`fin.reparto_pago`) y el Tablero de compras lo cuenta en él. Se cambia con Editar aunque esté pagado.
  En el menú, Abastecimiento > "Comprobantes sin detalle" (`comprobantes.html?sin_detalle=1`, filtro "Sin detalle" de la lista).
  Pendiente: completar el detalle de uno registrado (hoy, anularlo y volver a cargarlo si no tiene pagos).
- **Eliminar un proveedor** (pedido de Fer, 30/11/2026: duplicados inactivos que tenían el CUIT tomado): en su ficha, "Eliminar" sólo
  si está inactivo (`DELETE /proveedores/:id`, permiso `proveedor`); si tiene compras, lotes, lista de compras, comprobantes, cuenta
  corriente, órdenes de pago o cheques, lo rechaza diciendo qué tiene y queda inactivo. Ese día se unificaron DISVAL en Disval S.A. (su
  pedido pasó a ésta y el CUIT 33710873939 también) y el SanExpedito duplicado (CUIT 27405094814 al activo); copias de sus filas en
  `/root/claulogic_respaldos/proveedor_*_20261130.json`.
- **Proveedor nuevo** desde la factura o la compra (`nuevoProveedor` en `comun.js`): lo mínimo, el resto en
  Proveedores. Alta y edición de proveedores: permiso `proveedor` = catálogo o finanzas.
- **Nombre comercial y razón social** (pedido de Fer, 25/11/2026; migración 20261174): `logic.proveedor.nombre` es el nombre comercial,
  obligatorio, con el que se lo ve en toda la app; `razon_social` es **obligatoria si tiene CUIT** (CHECK en la base) y es la que va en
  el libro IVA compras y en las retenciones practicadas (`COALESCE(razon_social, nombre)`). En la grilla y la ficha aparece debajo del
  nombre si es distinta, en su propia línea, en gris y cursiva (Fer, 09/12/2026); el buscador también la encuentra. El alta rápida (`nuevoProveedor`) la pide cuando se carga el CUIT.
- **CUIT** validado con dígito verificador en la base y guardado sin guiones; único entre proveedores.
  Factura A exige CUIT del proveedor. Proveedor con condición IVA y plazo de pago (propone vencimiento).
  Producto con **alícuota habitual** (21 por defecto; 10,5 para carnes, frutas, verduras, harinas).
- **Libro IVA compras** del mes en CSV (`;` y coma decimal, con BOM), notas de crédito en negativo.
- Sin importación de ARCA por ahora (decisión de Fer). Moneda: sólo pesos.
- **Comprobante no fiscal** (decisión de Fer, 22/10/2026): tilde "Comprobante fiscal" al cargarlo; sin tilde es
  **letra X**: precio final sin IVA discriminado, sin CAE ni exigencia de CUIT, punto de venta y número
  opcionales (sin número, la base pone `00000-` + `fin.comprobante_x_seq`). Mismo circuito que el fiscal
  (compra, cuenta corriente, pago); sólo queda fuera del libro IVA.
- El cliente manda cuerpo JSON en toda modificación (también DELETE): el servidor exige JSON contra
  CSRF y un DELETE sin cuerpo no lleva tipo de contenido. Estaba roto desde la fase 0.

### Tesorería (fase 3, 21/10/2026)
- **Cuentas** (`fin.cuenta`): bancos, una caja por sede (decisión de Fer) y una sola cartera de cheques
  de terceros (cuenta del sistema, no se edita; la pantalla lo explica). **Saldo derivado** de `fin.movimiento_tes`, libro mayor inmutable; todo insert exige
  permiso de finanzas en la base (`fin.movimiento_tes_firma`). Movimientos manuales (ingreso/egreso con
  concepto obligatorio), transferencias (dos patas, se anulan juntas) y **arqueo de caja** por diferencia
  (`fin.arquear`, como el conteo de stock).
- **Orden de pago** (`fin.orden_pago`, `OP-000001`): aplica a facturas y notas de débito pendientes
  (total o parcial) y puede usar notas de crédito sin factura asociada (`fin.credito_pendiente`).
  **Retenciones cargadas a mano** con certificado (decisión de Fer: sin cálculo de escalas ni padrones).
  Valores: transferencia (banco), efectivo (caja), cheque propio o e-cheq (banco), cheque de tercero
  de la cartera (se endosa entero). Lo que sobra sobre lo aplicado queda **a cuenta**.
  `fin.registrar_orden_pago` valida contra lo pendiente con lock por proveedor, mueve tesorería,
  emite o endosa cheques y baja la deuda por el **bruto** (valores + retenciones).
  `fin.anular_orden_pago` revierte todo; no se puede si un cheque propio ya se debitó. Una factura con
  pagos registrados no se anula. Los números de OP pueden tener huecos (un borrador borrado consume
  el suyo).
- **Cajas y bancos por filial** (pedido de Fer, 01/11/2026: con dos empresas se mezclaba todo): un selector arriba (Todas y cada
  filial, la sede de la cuenta; "Sin filial" si alguna no tiene); "Todas" muestra sólo una fila por filial (disponible, por
  acreditar, efectivo a rendir, líneas sin conciliar) y tocarla la abre; en una filial, sus cuentas y "Cuándo entra" de sus
  cobros (`soloDe`). Se recuerda la última elegida. **Lo por acreditar va a la filial del punto de venta que cobró**, no a la de la
  cuenta (03/11/2026: la cuenta de Mercado Pago de SORELLE es de Bodegón y la usa también la cafetería): `parteDe` reparte la cuenta
  "a acreditar" por los cobros pendientes (`/fin/tesoreria/por-acreditar` trae `sede_id`; `/por-cobrar?por_sede=1` agrupa además por
  filial) y el resto sin cobro que lo explique queda en la filial de la cuenta. Lo ya acreditado (el banco o la cuenta de MP) sigue en
  la filial de la cuenta.
- **Cajas y bancos es un tablero** (pedido de Fer, 27/10/2026; `tesoreria.html`): arriba Disponible (bancos, incluidas las
  cuentas donde depositan los procesadores, y cajas de las sedes), Por acreditar y Efectivo a rendir; después cada grupo con
  sus cuentas: lo por acreditar por procesador y, debajo, **de qué punto de venta viene** (`GET /fin/tesoreria/por-acreditar`:
  cobros procesados sin acreditar ni en lote confirmado), y el efectivo de cada punto de venta. `/fin/cuentas` dice para qué
  es cada cuenta (`procesador_pendiente`, `procesador_deposita`, `punto_venta`). Tocar una cuenta abre sus movimientos.
- **Tablero de tesorería** (antes "Cajas y bancos"; pedido de Fer, 03/11/2026, con el estilo del de ventas; en Inicio): filial en un
  combo como el local en ventas, y período (7 días, este mes, mes anterior, fechas; se recuerda); cifras con variación contra el período
  anterior de la misma duración (disponible al cierre, entradas, salidas) y lo de hoy (por acreditar, efectivo a rendir); **dónde está el
  disponible** al cierre del período, dona por banco y caja (`donde` en `/fin/tesoreria/tablero`; lo que está en descubierto se avisa
  aparte), junto al área del disponible por día con el anterior punteado;
  entradas y salidas por día; donas "De dónde entró" y "En qué salió"; cuándo entra lo por acreditar en columnas; movimientos a
  pedido, filtrados por lo que se toca; y debajo las cuentas. `GET /fin/tesoreria/tablero` y `/tablero/movimientos` (`CATEGORIA_TES`
  en `tesoreria.js`): disponible = bancos y cajas sin el efectivo de los puntos de venta; una transferencia entre dos disponibles no
  es flujo; desde "a acreditar" es "Acreditaciones <marca>", desde el efectivo de un punto de venta "Rendiciones de efectivo"; si no,
  el rubro clasificado, el tipo de gasto, pagos a proveedores, cobros o "sin clasificar". Una anulación resta en la categoría de lo que
  anula, así saldo inicial + entradas − salidas = final. El saldo de apertura de un extracto no es flujo (se avisa).
- **Tablero de tesorería por vistas** (pedido de Fer, 07/11/2026: primero lo consolidado, el detalle a medida que se navega). Arriba
  sólo las cifras (Disponible, Entradas, Salidas, Por acreditar, Efectivo a rendir); tocar una abre su vista y se recuerda: Disponible
  (dónde está, disponible por día, por filial o las cuentas), Entradas y salidas (por día y donas), **Por acreditar** y Efectivo. Los
  movimientos del período van con Disponible y Entradas y salidas. Por acreditar (`/fin/tesoreria/por-cobrar?detalle=1`, se pide al
  abrirla) dice de dónde tiene que venir lo que falta y por qué no llegó: **para revisar** (el extracto ya cubre la fecha esperada y
  los 4 días de margen de la conciliación, o 1 día para QR, transferencia, online y "otro", que acreditan en el momento (09/11/2026), y no apareció: el mismo criterio que "Cobros que no aparecen en el extracto"), **falta el extracto**, **falta indicar dónde deposita**, **liquidado esperando el banco** (lote) y **todavía no es la
  fecha**; por procesador y punto de venta, sumando como el saldo de la cuenta (PedidosYa por el neto). La vista es sólo números
  (cuánto hay en cada estado y una grilla procesador por estado); tocar un importe abre un panel lateral con la explicación, de qué
  punto de venta viene y qué hacer (pedido de Fer: no mezclar números con texto). Cada renglón del panel tiene "Ver las ventas" (pedido de Fer, 08/11/2026: buscarlas a mano en el
  sistema de venta): número, día y hora, medio e importe, y cada una se despliega con sus pagos (también los anulados) y artículos, y se resuelve
  ahí con las rutas de la conciliación: "Es un ingreso del extracto…" (los ingresos sin conciliar de la cuenta donde deposita,
  `GET /fin/conciliacion/ingresos-libres`, los de importe más parecido primero; con motivo si difiere), **"Cambiar el medio de pago…"**
  o "No va a llegar". **Cambiar el medio** (pedido de Fer, 08/11/2026: casi siempre el cobro que no llega se cargó con otro medio en
  el sistema de venta; migración 20261134): otro medio del mismo sistema de venta con cuenta, también Efectivo, con motivo
  (`POST /fin/conciliacion/cambiar-medio`). La plata pasa con una transferencia de la cuenta del medio anterior a la del nuevo en el
  día de la venta (el cobro del día no se reescribe), `ticket_pago.medio_id` queda con el nuevo y `medio_original_id` con el que vino;
  desde ahí el cobro espera el extracto del procesador nuevo, o cuenta como efectivo de ese día. Volver a traer las ventas no lo pisa.
  Se deshace (`DELETE …/cambiar-medio/:pago`) mientras no se haya acreditado con el medio nuevo. No va para PedidosYa. Una importación
  con cobros corregidos a mano (medio cambiado, cobrado en efectivo o que no llega) no se anula sin deshacerlos. La cifra dice "Por acreditar", no "hoy": cuándo
  entra lo dice el detalle. La consulta del flujo
  (`CATEGORIA_TES`) va materializada y con índice en `movimiento_tes.transferencia_id` (migración 20261128): octubre tardaba 14 s.
- **Tablero de tesorería: Hoy primero** (pedido de Fer, 17/11/2026: lo más importante es el disponible en tiempo real y el flujo
  planificado; el corte a una fecha es secundario). Al entrar, **"Hoy y lo que viene"**: cuatro cifras (disponible ahora, por acreditar,
  efectivo a rendir, saldo proyectado al final del horizonte, en rojo si en algún día queda negativo), **dónde está la plata** (cada banco y
  caja con su saldo, por sociedad si se mira todo el grupo, cada cuenta "a acreditar" y el efectivo de cada local), el **saldo proyectado**
  día por día con lo que entra y sale, y **día por día** (14, 30 o 60 días; sólo los días con algo, cada uno abre de dónde sale).
  `GET /fin/tesoreria/plan?filial=&dias=`: entra lo por acreditar por el neto en su fecha (`porCobrar`, de la sociedad del punto de venta;
  lo atrasado va hoy y se avisa), sale lo comprometido (facturas pendientes por vencimiento, lo vencido hoy, y cheques propios por fecha).
  **"Lo que pasó"** es el tablero por período de antes (vistas, cruce, movimientos), sin cambios.
  **En gráficos** (pedido de Fer, 23/11/2026: dónde está y lo por acreditar eran todo texto): debajo de las cifras, **dónde está el
  disponible** en dona por cuenta (lo que está en negativo se avisa aparte; tocar una parte abre la cuenta) y **por acreditar** en dona
  por procesador; en una segunda fila, cada una en su tarjeta, el **efectivo a rendir** en dona por local y **cuándo entra** en columnas
  apiladas por día y procesador (mismo color que en la dona de por acreditar; `apilar` en `Graf.columnasSeries`; tocar un día lo abre en "Día por día"). Tocar un procesador en la dona de por acreditar abre de qué se compone (`abrirProcAcr`: el panel de la vista Por acreditar, por estado y punto de venta, con sus ventas o semanas liquidadas; Fer, 02/12/2026) y el efectivo a rendir, por local (`panelEfectivo`). El saldo proyectado y lo que entra y sale
  van a todo el ancho; la lista de cuentas con su saldo queda plegada ("Todas las cuentas con su saldo").
  **El efectivo a rendir es por acreditar con demora cero** (decisión de Fer, 23/11/2026): en "Hoy y lo que viene" suma en la cifra
  Por acreditar (procesadores + efectivo de los locales; no hay cifra aparte) y en su dona, y `/fin/tesoreria/plan` lo pone como entrada
  de hoy, una por local (`efectivo: true`, total en `efectivo`); rendido, pasa al disponible. "Lo que pasó" sigue con las dos cifras separadas. Ojo: el disponible "ahora" llega hasta el
  último extracto importado, y casi no hay facturas pendientes (los gastos se registran ya pagados), así que los egresos todavía no se
  proyectan. **Pendiente para más adelante** (decisión de Fer, 17/11/2026: no hay información confiable todavía): una funcionalidad de
  **planificación financiera** donde se arme el presupuesto (compromisos fijos, estimado por rubro desde la historia) antes de llevarlo al
  flujo; se retoma cuando lo operativo esté aceitado.
- **Saldos a una fecha en "Lo que pasó"** (Fer, 19/11/2026): el disponible y dónde está son una foto al "hasta" (la cifra dice "Disponible hoy"
  o "Disponible al dd/mm/aaaa"); el "desde" sólo cambia lo que va por día (disponible por día, entradas y salidas). Las listas de cuentas
  de abajo (por sociedad, cuentas, préstamos de socios) van con el saldo al "hasta" (`GET /fin/cuentas?al=`), y también las cifras de
  por acreditar y efectivo a rendir ("Por acreditar al 30/09/2026": al 30/09 mostraba lo de PedidosYa de hoy, que no existía). La
  vista Por acreditar, a una fecha pasada, muestra sólo lo que había en cada cuenta "a acreditar" a esa fecha: por qué no llegó y cuándo
  entra se calculan para hoy y se ven con un período que llegue a hoy.
- **Sin conciliar de una cuenta** (pedido de Fer, 19/11/2026): la vista de una cuenta del tablero de tesorería tiene "Todos · Sin conciliar"
  (`#<cuenta>/sin`; tocar la etiqueta "N sin conciliar" abre directo ahí). Sin fechas, todo lo pendiente: las líneas del extracto sin
  movimiento (las que cuenta la etiqueta) y los movimientos del sistema desde el primer extracto que el extracto no trae, con el mismo
  criterio que Conciliación (`GET /fin/cuentas/:id/sin-conciliar`, sin sugerencias). Se resuelve en Conciliación o en Proceso de egresos.
- **Movimientos de una cuenta** (Fer, 28/11/2026): en un banco con extracto, arriba el saldo de hoy (con lo movido después del extracto; Fer, 09/12/2026) y el del sistema contra el del último extracto a
  su fecha y qué explica la diferencia (`GET /fin/cuentas/:id/cuadre`: líneas sin registrar, movimientos que el extracto no trae y lo
  que no explican). Los anulados y sus anulaciones van ocultos ("Ver anulados") y el saldo de cada renglón no los cuenta, aunque la
  anulación tenga otra fecha. El concepto no repite el nombre de la cuenta y lo conciliado no tiene "Anular".
- **Entradas y Salidas del tablero de tesorería** (pedido de Fer, 16/11/2026): cada cifra abre su vista (antes las dos abrían "Entradas y salidas"). Entradas: por día, **por forma de ingreso** (acreditaciones de cada procesador, rendiciones de efectivo, transferencias, otros), **por sociedad** de la cuenta ("Grupo" = sin sociedad) y el **cruce** forma × sociedad en una tabla; Salidas, lo mismo por rubro. Todo sale de `cruce` en `/fin/tesoreria/tablero` (día × lado × categoría × sociedad) y lo que se toca (día, forma, sociedad, una celda o un total) filtra los otros gráficos. Los movimientos se piden **con el botón**, siempre a demanda, con los filtros como chips (`/tablero/movimientos` acepta `soc`); si ya están abiertos, se actualizan. Lo elegido se ve además en una barra fija arriba ("Filtrando por:", cada filtro con su × y "Quitar todos los filtros"; Escape también los quita).
- **Cuándo entra lo por acreditar** (pedido de Fer, 27/10/2026; etapa 2 del rediseño, sin tablas nuevas): `porCobrar` en
  `tesoreria.js` (`GET /fin/tesoreria/por-cobrar`) toma los mismos cobros que `/por-acreditar` y les pone fecha y neto. **Informado**:
  lo que da el procesador (Fudo Pagos: `liquida_el` y `neto` por cobro; un lote esperado entra en su fecha). **Estimado**: la
  demora es la mediana de días entre la venta y el depósito de lo ya acreditado (línea del extracto o lote confirmado) del mismo
  procesador y tipo de operación (o del procesador), y el neto sale del costo real por tipo de `resumenProcesador`; sin historia,
  al día siguiente y por el bruto. Lo que debía entrar antes de hoy va como **atrasado**. Se ve en Cajas y bancos ("Cuándo
  entra", por día, con "Cómo se estima"), en el paso 5 del proceso de ingresos y en el **flujo de caja** del tablero, que
  suma el neto en su semana (lo atrasado, en la semana en curso). Con los datos de Fer (27/10): Fudo crédito a 15 días
  (14 a 17), débito al día siguiente; Mercado Pago y Pago24 transferencia en el día.
- **Sin cheques de terceros por ahora** (decisión de Fer, 27/10/2026; migración 20261112): la cartera no se borra (la usan las
  funciones de cheques) sino que queda **inactiva**, y `fin.cartera()` rechaza recibir, depositar o endosar mientras lo esté.
  Cheques muestra sólo los propios y la orden de pago no ofrece "cheque de tercero". Para volver a usarla se activa desde la
  base (`UPDATE fin.cuenta SET activa = true WHERE tipo = 'cartera'`).
- **Cheques** (`fin.cheque`): propio emitido → debitado (recién ahí sale del banco; el saldo proyectado
  lo descuenta antes); tercero en cartera → endosado o depositado. CUIT del librador validado.
- **Conciliación**: extracto en **CSV** (sin Excel: la librería usual de npm tiene vulnerabilidades),
  mapeo de columnas en el navegador, importes y fechas normalizados en el servidor (el separador
  decimal lo dice el usuario). `fin.extracto_linea` con clave única + `ocurrencia`: reimportar no
  duplica. Pareo sugerido por importe exacto y fecha cercana (±10 días), incluido el débito de cheques
  propios; una línea sin pareo se registra como movimiento desde ahí. `fin.conciliacion` se puede deshacer.
- **Retenciones practicadas** del mes en CSV para el contador.
- **Montos en pesos enteros** (decisión de Fer, 22/10/2026): la plata se tipea sin coma ni centavos y el punto
  es separador de miles ("20.000" = veinte mil). En el servidor, `monto()` (`util.js`) rechaza coma y centavos;
  en el navegador, `pesos()` muestra al peso y `miles()` precarga los campos ("15.000"). Lo calculado (IVA,
  costo por unidad) queda exacto en la base y se muestra redondeado; la diferencia contra el total impreso
  entra en el redondeo de hasta $1. Al copiar renglones de la compra a la factura, si el unitario no da
  entero va 1 por el total con la cantidad en la descripción. Los archivos importados (extractos, POS)
  conservan su separador decimal. Cantidades: la coma es decimal (decisión de Fer): "1,5" kg son 1500 g.

### Proceso de abastecimiento (24/10/2026)
- Idea de Fer: un **asistente paso a paso** para usuarios no técnicos, que **convive** con las pantallas de
  Compras y Facturas (decisión de Fer). `abastecimiento.html` + `app/abastecimiento.js`. **El flujo manda** y
  arranca en el Panel ("Necesito comprar" / "Llegó mercadería"); una sola entrada en el menú. Seis pasos:
  **Necesidad** (la lista de compras, `#lista`) → **Proveedor** (`#lista/proveedor`, agrupado por proveedor;
  "generar pedidos" sigue con el único pedido o deja elegir con cuál) → **Pedido** (proveedor y productos; se cargan UNA vez y arman la compra y los
  renglones del comprobante; el precio puede faltar en un pedido pero es obligatorio para recibir) →
  **Recepción** (ubicación, lote, vencimiento, costo propuesto en "actualizar") → **Comprobante** (fiscal o X,
  datos; fecha y vencimiento arrancan hoy y el plazo del proveedor se muestra como referencia; percepciones
  sólo si es fiscal; total impreso y registrar) → **Pago** (caja o banco, o "pagar después"). El comprobante
  se puede cargar antes de recibir (la factura que llega primero).
- **No hay tablas nuevas**: cada paso guarda en `logic.compra`, `fin.comprobante` y órdenes de pago. La compra
  nace `pedida`; el comprobante se arma desde la compra (`POST /abastecimiento/:id/comprobante`, renglones con
  `compra_item_id`). El pedido se corrige hasta recibir (`PUT /abastecimiento/:id`): si ya hay borrador de
  comprobante, se rehace con los productos nuevos y su misma cabecera. Dos entradas: "Llegó mercadería" y
  "Hacer un pedido".
- **Pedidos en curso en el asistente** (18/11/2026: Fer entró por "Llegó mercadería" y el pedido aparecía vacío, porque arranca una compra
  nueva): en la lista de compras se ven las compras abiertas con el paso que les falta, y en "Llegó mercadería", arriba, "¿Llegó alguno de
  estos pedidos?" con las que esperan mercadería (`verEnCurso`, desde `/abastecimiento/pendientes`); lo de abajo queda para lo que llega sin pedido.
- **Bandeja** dentro del Panel, común por ahora (decisión de Fer; después, por rol): **se deduce** del
  estado (`GET /abastecimiento/pendientes`), como el stock: pedido sin terminar, esperando mercadería, falta
  el comprobante, comprobante sin registrar, por pagar (primero lo vencido), más las facturas por pagar
  cargadas sin compra. Cada pendiente abre el asistente en el paso que falta (`#<compra>/<paso>`). Los
  importes, sólo para finanzas.
- Segunda vuelta (decisión de Fer): mandar el pedido al proveedor (imprimir, PDF o WhatsApp). Mismo molde
  para el abastecimiento del local (pedido, remito, recepción) y el cierre de ventas del POS.
- En Facturas también: vencimiento por defecto = fecha del comprobante; sin tilde fiscal no hay percepciones.
- **Lista de compras** (decisión de Fer, 24/10/2026: primero qué hace falta, después a quién): una sola lista
  del centro (`logic.necesidad`, pasos 1 y 2 del asistente; `lista-compras.html` sólo redirige), a la que más adelante se suman los pedidos de los
  locales (origen `local`). Se carga a mano o con el botón "sumar lo que está bajo el mínimo" (contra el stock
  de las sedes centro, en unidad de referencia; nunca automático, decisión de Fer). Cada renglón sugiere el
  proveedor de la última compra con su último precio, y lista los demás que lo vendieron. "Generar pedidos"
  arma una compra `pedida` por proveedor con precio estimado (último costo de ese proveedor); lo que queda sin
  proveedor sigue en la lista. Si un pedido se borra o se anula, sus renglones vuelven a la lista (trigger).
- **Entrega parcial** (`POST /abastecimiento/:id/recibir`): en la recepción cada producto tiene "recibido";
  la compra se ajusta a lo que llegó (cantidad y precio en proporción; lo que no llegó se quita) y lo que
  faltó vuelve a la lista como `faltante` (sin proveedor) o se descarta. Si el comprobante ya está registrado
  por lo pedido, no se admite parcial. La recepción en sí es `recibirCompra` de `compras.js`.

### Puntos de venta (fase 4, 21/10/2026)
- Esquema `pos`. Fer: **Fudo y Maxirest**, por **API o archivo según haya**, **ticket por ticket**, y lo que
  no alcanza **queda en negativo**.
- **Fudo por API** (`app/fudo.js`): token en `auth.fu.do/api` (apiKey + apiSecret, 24 h), ventas de
  `api.fu.do/v1alpha1/sales` con `filter[closedAt]`, `include=items.product,payments.paymentMethod`,
  páginas de 500. Requiere plan Pro y habilitar "API Pública General". Su OpenAPI no es del todo
  JSON:API (las relaciones a veces vienen como lista de `{data}`): el adaptador acepta las dos formas.
  **Verificado con la cuenta real de Fer el 25/10/2026** contra lo que muestra Fudo:
  - El **día de una venta es el de su apertura** (`createdAt`), como lo cuenta Fudo: así coinciden ventas,
    cobros y medios (por cierre, la mesa cobrada después de medianoche caía en el día siguiente). Se pide
    `filter[createdAt]=and(gte.<desde>,lte.<hasta>)` (este filtro exige `lte`; el de cierre exige `lt`).
    `pos.ticket.abierto_en` y `pos.ticket.dia` (migración 20261106): `dia` es la apertura, o la fecha si el
    POS no la trae (archivos); cobros por día y tablero agrupan por `dia`.
  - En Fudo, el `price` de un renglón es el **total del renglón**, no el unitario: se guarda como `importe` y
    el unitario es price / cantidad.
  - Las **ventas vacías** (sin productos ni pagos) se ignoran. Una mesa todavía abierta llega al volver a
    sincronizar ese día. **Abierta = ni CLOSED ni CANCELED**: Fudo anula sin `closedAt` los deliveries
    descartados (el 22/10 dos así figuraban como abiertos); una anulada sin cierre toma la apertura. Una abierta **en $0** no cuenta como
    abierta ni frena el día (decisión de Fer, 07/11/2026: un "para llevar" del 06/11 quedó abierto sin nada cargado).
  - `saleType`: `EAT-IN` salón, `TAKEAWAY` para llevar, `DELIVERY` delivery (antes del 25/10 el delivery se
    guardaba como salón; los tickets ya importados no se reescriben).
  Las ventas traen además `discounts`, `tips` y `shippingCosts`, que todavía no se leen. Los errores de Fudo
  llevan su detalle (`errors[].detail`). `FUDO_AUTH_URL` y `FUDO_API_URL` existen para las pruebas (el
  simulador también rechaza `lte`). Credenciales cifradas con `crypto.js`.
- **Maxirest por API** (`app/maxirest.js`; pedido de Fer, 01/11/2026, para SORELLE CIUCIO SA; migración 20261115). No tiene API
  pública: se usa el servicio de su propia página (cloud.maxirest.com), relevado con Claude in Chrome y la sesión de Fer, sabiendo
  que puede cambiar sin aviso. Login en dos pasos: `POST cloud-api…/usuarios/auth {mail, password}` da el token de usuario y los
  restaurantes; `POST …/usuarios/login/cuentas/<codigo>` (con ese token, cuerpo vacío) da el token del restaurante; los dos duran 8
  h y no se renuevan (se vuelve a entrar). "Ventas detalladas": `GET api-informes-legacy…/ventas/totales/detalles?from=<ms>&to=<ms>
  &fechaComp=false`, con el día a las 00:00 de Buenos Aires en milisegundos (en texto da 500), el rango entero sin paginado. Una fila
  por comprobante **y forma de pago**: con una sola forma el importe es `total`; con dos, el comprobante se repite y `subtotal` es lo
  de cada forma. Así octubre de Sorelle da 808 comprobantes y $55.200.445, como sus pantallas. Tipo: Salon/Mostrador/Delivery; mozo
  sólo el código ("Mozo 3"); forma vacía = medio "SIN NOMBRE". No trae artículos por comprobante (sólo el total por artículo del día,
  `…/totales/articulos`) ni mesas abiertas. En la ficha de la sede: usuario (mail), clave y código del restaurante (49502), cifrados. Guardar conserva campo por campo lo que no se volvió a tipear, y el usuario tiene que ser un mail (30/12/2026: la clave quedó guardada como usuario).
  **Probar conexión** (pedido de Fer, 03/11/2026): botón en la ficha de la sede, con modo API (`POST /pos/integraciones/probar`,
  sólo administrador). Prueba lo que está en la ficha sin guardar; lo que no se volvió a tipear sale de lo guardado. Maxirest: el
  login en dos pasos y las ventas de ayer ("Restaurante 49503 · …: N comprobante(s) ayer"); Fudo: el token y una venta de ayer
  (confirma que la API Pública está habilitada). Los errores del sistema van con 424 y su mensaje.
  Sorelle maneja **dos cartas en el mismo sistema y la misma cuenta de Mercado Pago** (Wera Sushi y Lo de Titi Bodegón): una sola
  cosa en lo financiero; se separan al ver ventas por producto. La sede se llama **SORELLE BODEGON Y SUSHI**. **SORELLE CAFETERIA**
  (03/11/2026) es otro Maxirest (restaurante 49503, con su propio usuario) de la misma sociedad y **la misma cuenta de Mercado
  Pago**: es otro punto de venta y, por decisión de Fer, un local separado en el estado de resultados. Compartir la cuenta no se
  configura aparte: sus medios electrónicos se asignan a MERCADO PAGO SORELLE y la conciliación parea por procesador.
- **Por archivo** (cualquier POS): renglones de venta y pagos, con mapeo de columnas que se recuerda por integración
  (`pos.integracion.mapeo`). La exportación de "Ventas detalladas" de Maxirest no trae la forma de pago aunque se vea en pantalla.
- **Recepción idempotente**: `pos.ticket` único por (integración, id del POS); reimportar no duplica y
  una importación sin tickets nuevos no se guarda.
- **Ventas históricas, sin cobros** (decisión de Fer, 08/11/2026, para traer septiembre; migración 20261132):
  `pos.integracion.cobros_desde` es el primer día cuyos cobros se procesan (01/10/2026 en todos). Los días anteriores se importan y
  cuentan como ventas (tableros, estado de resultados, lo más vendido), pero la jornada queda **histórica**: `procesarListos` la saltea,
  el cierre y el paso 1 de Ingresos no la miran (la serie de días arranca en `cobros_desde`), Procesar ventas no la pone para revisar,
  y un trigger en `pos.cobro` rechaza cobrarla. Sin cobros tampoco hay costos de PedidosYa ni de procesadores en esos días. Traer a
  mano llega hasta 120 días atrás (antes 62); de a un mes por vez.
- **Días sin ventas** (07/11/2026: el 02/11 CORTAFUEGO cerró y PedidosYa decía "falta importar"): un archivo importado cubre su rango,
  así que los días del medio sin ventas quedan como traídos (`pos.sincronizacion_dia`, también al reimportar el mismo archivo). Un día
  suelto se marca con "No hubo ventas" en el paso 1 de Ingresos (`POST /pos/integraciones/:id/sin-ventas`; con ventas importadas, no).
- **Plato de carta** (`logic.plato`): la receta de venta, lo que consume una porción (insumos o
  elaborados, con merma). `pos.articulo` lo vincula con el artículo del POS, o lo marca sin consumo.
- **Procesar es aparte y en dos partes**: el **consumo** (operación, permiso en la sede) descuenta del
  almacén del local por FEFO sin lotes vencidos, un movimiento `venta` por producto y lote (no por
  ticket), y lo que falta va en negativo: en el último lote conocido si es perecedero, sin lote si no.
  Un perecedero que nunca tuvo lote frena el proceso. Los **cobros** (finanzas) entran por cuenta y por
  día a la cuenta de cada medio (`pos.medio.cuenta_id`): efectivo a la caja del local, tarjetas y QR
  a una cuenta de tipo **cobranza**, que pasa al banco con una transferencia cuando se acredita.
- Anular una importación revierte consumo y cobros y borra sus tickets para reimportar. Con cobros
  procesados, la anula finanzas. Finanzas ve las integraciones de todos los locales.
- **Sede central, puntos de venta y medios de pago** (decisiones de Fer, 25/10/2026; migración 20261104):
  - **Sede central** (`org.sede.es_central`, una sola, configurable en Sedes para usar la app en otro negocio;
    hoy CF CENTRAL): consolida las finanzas del grupo y **no tiene puntos de venta**.
  - **Una sede tipo "punto de venta" (`tipo = 'local'`) ES un sistema de venta** (decisión de Fer, 25/10/2026;
    migración 20261105): su configuración (sistema, modo, código, credenciales), sus artículos y sus medios se
    cargan en la **ficha de la sede** (`sedes.html`, sólo el administrador); no hay pantalla de puntos de
    venta (`puntos-venta.html` redirige). Por debajo sigue `pos.integracion`, **una por sede**
    (`integracion_sede_ux`), con el nombre de la sede y su única ubicación. Si un local tiene dos sistemas, son
    dos sedes. El tipo de una sede no cambia. Un local tiene **un solo almacén y una sola ubicación, de tipo
    depósito** (triggers `local_un_almacen` y `local_una_ubicacion`): lo de adentro del local está fuera de
    control; **stock y frío se gestionan sólo en el centro**. Nace con su **cuenta de efectivo**
    (`Efectivo · <sede>`, `cuenta_efectivo_id`): su saldo es lo que tiene pendiente de rendir a la central;
    rendir es una transferencia a la caja de la central.
  - **Medios de pago globales** (`fin.procesador` + `fin.medio_pago`, pantalla `medios-pago.html`):
    procesador (Mercado Pago, Getnet, Fudo Pagos) × tipo de operación (QR, transferencia, débito, crédito), más
    el efectivo. **Marca y cuenta de cobro** (decisión de Fer, 03/11/2026; migración 20261116): `fin.procesador.marca` es de una lista
    fija (`mercadopago`, `pago24`, `fudo`, `getnet`, `otro`; en pantalla Mercado Pago, Pago24, Fudo Pagos, Getnet, Otro) y lo que
    se llama procesador es la **cuenta de cobro** de una empresa en esa marca ("MERCADO PAGO SORELLE", "MERCADO PAGO CORTAFUEGO":
    una sola marca, dos cuentas). Los reportes agrupan por marca y tipo: el medio se muestra "Mercado Pago · QR" (`etiquetaMedio`;
    con la cuenta entre paréntesis donde hay que distinguirla, al asignarlo en la ficha de una sede) y la dona del Tablero de
    ventas va por marca (Efectivo, Mercado Pago, Pago24, Fudo Pagos) y, al tocar una, por tipo (filtros `marca:<marca>` y
    `mt:<marca>:<tipo>`). La conciliación sigue por cuenta de cobro, y el formato de un extracto (Pago24, Mercado Pago) se
    reconoce por la marca, no por el nombre. "SIN NOMBRE SORELLE" quedó inactivo.
    Cada procesador acredita en **una** cuenta (si no se elige, se crea "<procesador> a
    acreditar"); el tipo queda en cada cobro (`pos.ticket_pago` → `pos.medio.medio_pago_id`) para calcular
    después el costo de cada operación.
  - Cada texto del sistema ("TARJETA DEBITO") se asigna a un medio global en Puntos de venta (encargado o
    finanzas; finanzas puede dar de alta un medio desde la última opción). La cuenta del medio **se deriva**
    (trigger `pos.medio_cuenta`: la del procesador, o la de efectivo del punto de venta) y se recalcula si
    cambia la cuenta del procesador. El procesamiento de cobros no cambió: usa `pos.medio.cuenta_id`.
- **El día del punto de venta es la unidad financiera** (decisiones de Fer, 25/10/2026; migración 20261107):
  - Estado **deducido** (`pos.jornada`, como el stock): *con pendientes* (algún pago con un medio del sistema
    sin su medio de pago) → *diferencia* (lo cobrado no coincide con lo vendido) → *listo para cobrar* →
    *cobrado*. Alertas: medios sin asignar, diferencia, ventas anuladas, y ventas que seguían **abiertas** al
    sincronizar (`pos.sincronizacion_dia`, lo único que se guarda: ese día no está completo).
  - **Una venta abierta no frena el día** (pedido de Fer, 02/12/2026: un delivery de $2.000 abierto dejó sin cobrar el 01/12 de
    CORTAFUEGO): `procesarListos` cobra lo cerrado; la abierta no se trae hasta que cierra y queda el aviso para volver a traer el día.
    Al traerla entra como venta nueva y su pago va en otro cobro del mismo día (un día puede tener varios `pos.cobro`).
  - **Los días sin observaciones se procesan solos** (decisión de Fer, 25/10/2026): al sincronizar o importar,
    si quien lo hace tiene finanzas, `procesarListos` procesa cada día del rango con medios asignados, cobrado
    = vendido y sin ventas abiertas, cada uno en su transacción; la respuesta trae `cobros.procesados` y
    `cobros.revisar` (con el motivo). Sin finanzas quedan "listos" y finanzas los procesa todos con
    `POST /pos/jornadas/:integracion/procesar` (botón en Procesar ventas). A mano sólo lo que tiene algo.
  - Los **cobros se procesan por día y todo o nada** (`POST /pos/jornadas/:integracion/:dia/cobros`, finanzas):
    con un medio sin asignar no se procesa; con diferencia, sólo con un **motivo**, que queda en `pos.cobro`
    con la diferencia. La ruta vieja por importación procesa cada día que trae, con las mismas reglas.
  - Anular una importación revierte enteros los cobros que tocan sus pagos (los de otras importaciones del día
    vuelven a pendientes). La anula el encargado del local o finanzas (antes un usuario sólo de finanzas no
    podía, aunque la regla decía que era suya).
  - En Procesar ventas, la lista de **Días** con su estado y el detalle del día (cifras, alertas, medios y su cuenta,
    procesar). Lo financiero no depende del consumo: los artículos y las recetas quedan para después (Fer).
  - Un día con un medio sin asignar queda bloqueado, pero **se corrige desde el detalle del día**: quien procesa
    (finanzas o el administrador) asigna ahí el medio de pago, con "+ Agregar medio de pago…" al final
    (`nuevoMedioPago` en `comun.js`), y termina de cobrar. Por eso `PUT /pos/medios/` es admin o finanzas.
  - **El día en curso no se importa** (decisión de Fer): ni Fudo (el rango tiene que terminar ayer) ni un
    archivo con ventas de hoy. Procesar ventas propone ayer por defecto.
- **Ventas importadas** (`procesar-ventas.html`, ex "Procesar ventas"; Fer, 23/11/2026): pasó a ser **de consulta**. Traer, importar
  (Fudo, Maxirest, PedidosYa), asignar medios y cobrar los días se hace sólo en el Proceso de ingresos; acá quedan los días con su
  estado y sus cobros por medio (sin asignar ni cobrar), las importaciones con tickets y artículos, **anular una importación** y
  **descontar el consumo del stock**. El importador genérico por archivo (mapeo de columnas) sigue acá para un sistema sin API (hoy
  ninguno). Lo que sigue describe cómo era antes; las rutas no cambiaron.
- **Ventas = tablero; Procesar ventas = back office** (decisión de Fer, 25/10/2026). `ventas.html` es para ver y
  analizar, con estilo de tablero (pedido de Fer: moderno, minimalista, gráficos de resumen y el detalle a medida
  que se navega): período en botones (ayer, 7 días, este mes, mes anterior, fechas) y local; **cifras** (vendido,
  cubiertos (en vez de la cantidad de ventas desde el 04/12/2026, Fer), ticket promedio, por cubierto, cobrado) con **variación contra el período anterior** de la misma
  duración y mini curva por día; **área** de ventas por día con el anterior punteado (un solo día: columnas por
  hora); **dona** de medios de pago (global, o el nombre del sistema si falta asignarlo) con cobrado contra vendido;
  por hora, **dona** por tipo de venta y ranking por mozo (por local si hay varios). **Tocar** un día, medio, hora,
  tipo o mozo agrega un filtro (chips) y abre el detalle; una venta se abre en un panel lateral. El promedio por
  cubierto es lo vendido en las ventas con personas sobre esas personas (para llevar y delivery no traen
  cubiertos). Sólo lectura: `GET /pos/ventas/resumen` (con `anterior`), `/pos/ventas` (filtros `medio`, `tipo`,
  `hora`, `mozo`; máximo 1.000) y `/pos/ventas/:id`, con el alcance por sede de las importaciones. Horas en la de
  Buenos Aires. `procesar-ventas.html` tiene importar, días y cobros, importaciones y consumo; **primero los totales y el
  detalle a pedido** (pedido de Fer, 27/10/2026): al traer, "Lo que se trajo" en cifras y qué pasó con cada día plegado; en
  Días, las cifras, sólo los días para revisar y los cobrados plegados; el detalle de una importación, plegado.
- **Tablero de ventas: un panel de un vistazo** (pedido de Fer, 07/11/2026). Las cinco cifras y, debajo, todo junto: ventas por día
  contra el **mismo día de la semana** del período anterior y el **promedio por día de la semana** (el período anterior se corre en
  semanas enteras: ayer contra el mismo día de la semana pasada, un mes contra los mismos días cinco semanas antes; un martes no se
  compara con un sábado); **por store**, **por canal** (Salón, Take Away, Delivery propio, PedidosYa: "para llevar" se muestra Take Away,
  también en el estado de resultados) y **por medio de pago** (abajo sólo se avisa si lo cobrado difiere de lo vendido); **lo más
  vendido** por importe y por cantidad, en dos rankings (top 10: los artículos de cada venta de Fudo más el informe de artículos del día
  de Maxirest; PedidosYa trae los artículos sin precio y va en su sección). Por hora queda sólo como gráfico principal de un período de un día. La lista de ventas se pide
  al abrir el detalle. Ajustes del 08/11/2026: el orden es cifras, después store, canal y medio de pago, después **vendido acumulado**
  (reemplaza a ventas por día) y por día de la semana (primero el promedio anterior), y al final lo más vendido. Con **"este mes"** el
  acumulado va sobre el mes entero contra el **mes calendario anterior**, día del mes contra día del mes (`mes=1` en
  `/pos/ventas/resumen`, devuelve `mes_anterior`); las cifras y el promedio por día de la semana siguen contra el período anterior
  corrido en semanas. Si el anterior no tiene ventas traídas (hay desde el 01/10/2026), se avisa y no se dibuja. Por cantidad no
  entran los artículos en $0 (el cubierto).
  **Comidas y bebidas en lo más vendido** (pedido de Fer, 16/11/2026; migración 20261151): "Todo · Comidas · Bebidas" sobre los dos
  rankings (se recuerda, `ventas-top-clase`); el servidor manda los 50 primeros de todo y de cada clase y la pantalla muestra 5, numerados, y "Ver los N siguientes" suma de a 10, con "Ver menos" para volver a 5 (Fer, 17/11/2026: que no ocupe tanto al cargar; vuelve a 5 al cambiar de clase o de período; lo mismo lo más pedido de PedidosYa y la lista de cancelados). La clase la da
  `pos.clase_articulo(nombre, rubro)`: una corrección a mano por nombre (`pos.articulo_clase`, todavía sin pantalla), si no "otro" para
  lo que no es producto (cubiertos, envío, descuento, Art. Inex.), si no el rubro del sistema (Maxirest: `articulo_dia.rubro`; Fudo: la
  categoría del producto, que ahora se trae con `items.product.productCategory` y queda en `pos.articulo.rubro`), y si no dice nada
  (PedidosYa, "Sin Rubro", "Promo") el nombre: bebidas conocidas, café incluido; lo demás es comida. Lo de entre corchetes (el agregado
  elegido) no cuenta. Eventos y menús van como comida.
  Período **Por mes** (08/11/2026): los últimos doce meses hasta ayer; el gráfico principal pasa a columnas por mes desde el primero
  con ventas (el mes en curso dice cuántos días van y el tooltip compara el promedio por día con el mes anterior); tocar un mes lo abre.
- **Tablero por vistas** (como el de tesorería): arriba sólo las cifras; tocar una abre su vista y se recuerda (`tablero-vista`).
  **Tablero**: Ventas netas, Food cost y
  Stock abren el food cost por local; Consumo real (con el desvío en la nota) la composición y los productos; **Platos con receta** la
  rentabilidad por plato; los productos se piden al abrir su vista. Las ventas del Tablero son el total de cada venta (antes la suma de
  sus artículos: Maxirest y PedidosYa, que no los traen, daban cero).
- **Períodos de los tableros, iguales en todos** (pedido de Fer, 16/11/2026): Ventas, Tesorería, Food cost y caja y Estado de resultados tienen Ayer, 7 días, Este mes, Mes anterior, Este año, Año anterior y Fechas (Ventas además "Últimos 12 meses", el ex "Por mes"; con Este año y Año anterior también va mes por mes). Un solo cálculo, `rangoPeriodo(p, tope)` en `comun.js` (`tope` = ayer en Ventas, donde el día en curso no se trae; hoy en los demás), y `anteriorPeriodo`: lo que arranca el 1 de enero y dura más de un mes se compara con el mismo tramo del año anterior (también en el servidor de tesorería); Ventas sigue comparando en semanas enteras y el estado de resultados, mes contra mes.
- **Gráficos de los tableros**: `graficos.js` (`Graf.area`, `columnas`, `dona`, `mini`, `ranking`, `variacion`) y
  `graficos.css` (tarjetas, cifras, botones de período, chips, panel lateral `dialog.panel-lado`; ojo: la clase
  `lateral` es la barra del menú). Paleta categórica de 6 en orden fijo validada para claro y oscuro contra los
  fondos de la app; la leyenda lleva valor y porcentaje porque en claro tres colores quedan bajo 3:1.
- **Acreditación de los procesadores** (decisiones de Fer, 25/10/2026; migración 20261108). Dos cuentas por
  procesador: la **"a acreditar"** (cobranza: lo vendido que todavía no depositó) y la **cuenta real** donde deposita
  (`fin.procesador.cuenta_acredita_id`, tipo banco; Pago24: "Pago24 · 210973"), que se elige en Medios de pago. Su
  extracto se importa en **Conciliación** (con la columna de **saldo**: toma el inicial y el final; si la cuenta no
  tiene movimientos, el inicial queda como **apertura** el día anterior) y **"Conciliar automáticamente"**:
  1. compensa cada línea con su **reverso** (`extracto_linea.compensa_a`, sin movimientos);
  2. parea cada **ingreso** con un pago de venta de ese procesador ya procesado (mismo importe, del día de la venta
     hasta 4 días después, el más cercano): transferencia de "a acreditar" a la cuenta real, conciliada, y
     `ticket_pago.acreditado_linea_id`;
  3. asienta **cargos** (`gasto = comision`, con `iva` incluido si el procesador no lo cobra en línea aparte: el
     "Cargo de Pago24" de las transferencias es 3% + IVA), **IVA** (`iva_credito`), **impuesto a los débitos y
     créditos** (`imp_debitos_creditos`) y **retenciones**, atados al pago por el **número de operación** del
     procesador (`extracto_linea.operacion`, sacado de la referencia: "#1580009466", "Pago Cliente - …");
  4. lo demás queda pendiente (la **Recaudación** de Pago24 son pagos que salen de esa cuenta: se conciliarán con
     las órdenes de pago a proveedores, decisión de Fer).
  **Egresos ya registrados** (Fer, 01/12/2026: un pago a Disval hecho con orden de pago desde MERCADO PAGO SORELLE quedaba en la
  conciliación de egresos): `parearEgresosDelSistema`, antes de las reglas y en cualquier cuenta, concilia una línea de egreso con un
  movimiento sin conciliar de la cuenta (pago de una orden, egreso manual, transferencia o débito de cheque) del mismo importe y hasta 5
  días de distancia, si la referencia del valor de la orden aparece en la operación o el concepto, o si es el único candidato de los dos lados.
  Un pago a un colaborador (`rrhh.pago`) se reconoce también por su nombre en la línea, sin acentos ni mayúsculas (Fer, 05/12/2026: cinco
  sueldos de $1.000.000 por BRUBANK el 04/12 no eran únicos y las reglas los registraron por segunda vez), o por el CBU de destino si es el
  del colaborador. **Intercambiables** (Fer, 07/12/2026: tres sueldos de $1.000.000 por MERCADO PAGO SORELLE el 04/12, sin nombre en las
  líneas): si las líneas de un día e importe y los movimientos de ese día por ese importe son tantos de un lado como del otro y no tienen
  otra opción, se parean en orden.
  **Los ingresos también** (Fer, 03/12/2026: una transferencia de PAGO 24 ACEPTO a BRUBANK cargada en Operaciones de tesorería quedaba para
  confirmar a mano): una línea de ingreso se concilia sola con un ingreso manual, una transferencia o un depósito de cheque sin conciliar
  del mismo importe, con el mismo criterio, después del pareo con las ventas.
  **Varios pagos en una línea** (Fer, 03/12/2026: una Recaudación de PAGO 24 BLUE pagó la OP-000020 y la OP-000021 juntas, más el 1%):
  `parearEgresosEnSuma` concilia una línea de egreso con 2 o 3 egresos sin conciliar de la cuenta (hasta 5 días) cuya suma, o la suma más
  el cargo de la cuenta (hasta $1), da la línea, si es la única combinación; el cargo va a Gastos bancarios.
  **Redondeo** (Fer, 03/12/2026: Metrogas debitó $226.948,37 y la orden de pago, en pesos enteros, es de $226.948): en una segunda vuelta,
  un egreso que difiere hasta $1 de un pago registrado se concilia con él y la diferencia ("Redondeo del débito") va a Gastos bancarios.
  **Pago parecido de la misma cuenta** (Fer, 24/12/2026: la OP-000090 a Pilotti es de $3.646.637 y MERCADO PAGO SORELLE debitó
  $3.646.647): `pagosParecidos` (`pagos_parecidos` en `/fin/conciliacion`, lado egresos) propone para una línea de egreso el egreso sin
  conciliar de la misma cuenta (pago de una orden, egreso manual o débito de cheque) más parecido, hasta 5 días y hasta $1.000 o el 1% de
  diferencia. En la grilla, "Es el pago OP-… a …" con "Marcar" y "Otra cosa"; `POST /fin/conciliacion/pago-parecido` concilia la línea con
  el pago y con un movimiento por la diferencia (egreso si salió de más, ingreso si de menos) a Gastos bancarios.
  **Pago registrado desde otra cuenta** (Fer, 02/12/2026: OP-000016 y OP-000017 quedaron desde BRUBANK y salieron de MERCADO PAGO SORELLE):
  `pagosEnOtraCuenta` (`pagos_otra_cuenta` en `/fin/conciliacion`) propone una línea de egreso cuya operación o concepto contiene la
  referencia de un valor (transferencia o efectivo) de una orden registrada desde otra cuenta, mismo importe, hasta 5 días, con el pago sin
  conciliar (sólo por referencia, y si hay una sola orden posible). **Con el impuesto adentro** (Fer, 07/12/2026: la OP-000027 a Metrogas se cargó por
  los $557.475,84 que muestra Mercado Pago, y el extracto trae $554.150,93 más $3.324,91 de impuesto a los débitos y créditos, que ya se
  asienta aparte): también se propone una orden, de cualquier cuenta, por la línea más las líneas "Impuesto…" de su misma operación (hasta
  $1); "mover-pago" la vuelve a registrar por lo de la línea, bajando lo aplicado desde la factura más nueva, y avisa revisar la factura. En la grilla de Conciliación de egresos se marca y se registra como las
  demás: `POST /fin/conciliacion/mover-pago` anula la orden y registra otra igual con ese valor desde la cuenta de la línea, conciliada.
  **Facturas por pagar** (Fer, 07/12/2026: "si hay una transferencia que coincide o es parecida a una cuenta por pagar, que sugiera la
  conciliación"): `facturasParaLineas` (`pagar_facturas` en `/fin/conciliacion`, lado egresos) propone, para una línea de egreso, facturas
  pendientes (`fin.comprobante_pendiente`) de hasta 10 días después. El proveedor se reconoce por el CBU de destino (`fin.proveedor_cbu`), su
  CUIT, o todas las palabras significativas de su nombre o razón social en la línea; con él, una factura o hasta 4 de la misma sociedad que
  den el importe (hasta $1 de redondeo, o el importe más el cargo de la cuenta), o una sola parecida (hasta 3% o $1.000: se paga lo que
  salió, lo que falta queda pendiente y lo que sobra a cuenta). Sin reconocerlo, sólo el mismo importe, único de los dos lados. En la grilla
  la fila dice "Paga la factura … de …" con "Marcar" y "Otra cosa" (la vuelve a la fila normal); al registrar,
  `POST /fin/conciliacion/pagar-facturas` arma una orden de pago de la sociedad de las facturas, con la fecha de la línea y una
  transferencia desde la cuenta de la línea, la registra y la concilia; el cargo o el redondeo, a Gastos bancarios. No se deshace desde
  "Registrado en los últimos 30 días": se anula la orden de pago.
  **Cargo sobre los pagos** (Fer, 02/12/2026; migración 20261188): PAGO 24 BLUE le suma un 1% a lo que se paga desde su cuenta
  (`fin.procesador.cargo_pagos`). Es un gasto bancario, no parte de la factura: la grilla de egresos registra esa línea en dos partes (lo
  pagado con proveedor, rubro y local, con su X por ese importe, y el cargo a Gastos bancarios), y `parearEgresosDelSistema` concilia una
  línea igual a un pago más el cargo (hasta $1) con el pago y un egreso por la diferencia a Gastos bancarios. Se corrigió así el pago a
  Melo Caterine del 18/11 (Recaudación de $1.717.000: $1.700.000 de la factura X 274 y $17.000 de cargo; se anularon la OP-000005, que lo
  repetía desde la 210973, y la X 351).
  El resumen muestra saldo del sistema contra el del extracto (la diferencia la explican las líneas pendientes), lo
  vendido sin acreditar por día y el **costo real por tipo de operación** (en la prueba con el extracto real:
  transferencia 4,23%, débito 6,5%, crédito 10,2%). Deshacer una línea conciliada así anula su movimiento (las dos
  patas de la acreditación) y el pago vuelve a pendiente; esos movimientos no se anulan desde Cajas y bancos.
  **La pantalla pone el foco en lo que falta resolver** (pedido de Fer): arriba el estado en una frase ("Faltan
  resolver N líneas" o "Todo conciliado") con el saldo del sistema contra el del extracto; luego "Para resolver",
  agrupado (egresos sin identificar, ingresos sin identificar, en el sistema pero no en el extracto) con qué puede
  ser cada cosa y su acción; el costo por tipo y lo vendido sin acreditar en una tarjeta chica; lo conciliado,
  cerrado, como respaldo (`GET /fin/conciliacion/hechas`, de a 100 y con búsqueda). Importar un extracto en la
  cuenta de un procesador concilia en el mismo paso. Los movimientos sin conciliar sólo cuentan desde el inicio de
  los extractos y sin los anulados.
  **Cómo se muestra una sugerencia** (pedido de Fer, 15/11/2026: mucho texto y no quedaba claro qué encontró): en bloques rotulados,
  *En el extracto* (sólo si no es la línea misma: ventas en partes y grupos en bloque), *En el sistema* (venta, hora, local y el medio como
  lo escribió el sistema de venta, con la cuenta de cobro y el tipo entre paréntesis; `conDatosDeVenta` en `tesoreria.js` completa cada
  sugerencia) y *Al confirmar* (qué movimiento hace). La explicación de cada grupo va plegada en "Cómo funciona".
  **Pareos sugeridos** (decisión de Fer, 26/10/2026; nunca automáticos, se confirman con un toque): una venta
  pagada en partes (2 o 3 ingresos pendientes que suman exacto un cobro) y un ingreso que difiere del cobro hasta
  el 10% o $5.000 (el mayor), con motivo obligatorio. `POST /fin/conciliacion/acreditar`: el cobro sale entero de
  "a acreditar" y entra lo que llegó, una pata por línea (con diferencia, las patas no son iguales y el motivo
  queda en el concepto). Deshacer una parte deshace el grupo. El costo por tipo ata los gastos al cobro por el
  número de operación del extracto (no por el movimiento), así cuentan también los cargos asentados antes de
  confirmar. Las propinas de Fudo (`tips`) siguen sin leerse (Fer: por ahora no).
  **Mercado Pago**: se importan juntos (selección múltiple) el **resumen de cuenta** (account_statement: saldo
  inicial y final, y cada movimiento por su neto, con destinatario en transferencias y pagos) y el reporte de
  **liquidaciones** (settlement: por operación, bruto, comisión e impuestos). El resumen es el extracto; cada
  "Liquidación de dinero" se busca por su número en las liquidaciones y se abre en cobro (bruto), comisión (IVA
  incluido) e impuesto a los débitos y créditos, que suman exacto el neto. "Pago de impuestos <destinatario>" es el
  impuesto a los débitos y créditos de una transferencia enviada (0,6%), no una retención. El de liquidaciones solo
  no se importan por separado: hacen falta los dos (el resumen solo deja los cobros por el neto, que no se parean
  con las ventas; pasó en la primera prueba de Fer). Un extracto importado por error se **descarta** desde
  Conciliación ("Extractos importados", `POST /fin/extractos/:id/descartar`): borra sus líneas si ninguna está
  conciliada; la apertura que haya creado queda. La conciliación automática sólo corre si el procesador tiene la
  cuenta en "Deposita en".
  Verificado con los de Fer de octubre: QR y transferencia 1,57%, débito 2,23%, crédito 7,85%.
  **Un solo archivo: el reporte de liberaciones** (pedido de Fer, 01/11/2026; `liberacionesMP` en `conciliar.js`). Se reconoce
  solo y alcanza sin el resumen. **Completo, se importa y concilia en el acto** (Fer, 28/11/2026: antes se confirmaba en un segundo
  paso; también el resumen de cuenta solo y el par resumen + liquidaciones); si le faltan columnas o el otro archivo, frena con el aviso. **Sin movimientos** el reporte no dice hasta qué día llega (sólo la fecha
  del saldo inicial): cubre hasta el día anterior a cuando se generó, que va en el nombre del archivo (28/11/2026: uno vacío del 25 al 27 quedó
  como del 25 y el paso 3 seguía pidiendo el extracto). Hace falta tildar en su configuración GROSS_AMOUNT, MP_FEE_AMOUNT, FINANCING_FEE_AMOUNT,
  TAXES_AMOUNT, TAXES_DISAGGREGATED, TRANSACTION_APPROVAL_DATE, BALANCE_AMOUNT y POS_NAME (sin ellas avisa cuáles faltan). Cada
  venta se abre en cobro bruto, comisión e impuestos por el desglose (débitos y créditos; SIRTAC y SIRCUPA como "Retención IIBB",
  que va a Ingresos Brutos), y todo suma exacto del saldo inicial al final. Las reservas que MP hace y libera al instante
  (`reserve_for_*`) y un cobro devuelto entero se cancelan y no se importan. Lo demás va por el neto: transferencias a banco,
  pagos desde la cuenta (con su impuesto aparte), rendimientos, apartados (`POTS…`) y cobros de deuda de Mercado Libre. Si la
  venta se aprobó otro día que la liberación (Point con crédito libera a los ~10 días), el concepto lleva "venta del AAAA-MM-DD"
  y la conciliación parea contra ese día (o el anterior). Canal: Point ("Venta presencial"), QR, online (sin punto de venta). Con
  dos procesadores Mercado Pago, el extracto va en la cuenta de cualquiera de los dos.
  **Qué venta toma cada cobro** (pedido de Fer, 10/11/2026; migración 20261140): el pareo uno a uno buscaba por importe y día, y un
  QR de $27.500 se pareó con una venta con débito del mismo importe, dejando pendiente la QR. Ahora se arman todos los pares posibles y
  se asignan del mejor al peor: primero la venta abierta cuando se aprobó el cobro (`extracto_linea.aprobada_en`, de
  TRANSACTION_APPROVAL_DATE del reporte de liberaciones; entre la apertura y 15 min después del cierre), después la del mismo tipo
  (QR = qr o transferencia, Point = débito o crédito; "online" y el medio "otro" sin preferencia), después la más cercana. Volver a
  importar un reporte completa la hora en las líneas que ya estaban.
  **Cobrado acá, cargado como efectivo** (sugerencia `en_efectivo`; decisión de Fer, 02/11/2026: el efectivo de octubre no se
  controló al detalle, así que si importe y día coinciden estaba mal cargado): un ingreso sin otra sugerencia que coincide con un
  pago en efectivo ya procesado de una venta de cualquier punto de venta que cobra con ese procesador (no sólo la filial de la
  cuenta: la cafetería de SORELLE usa la misma cuenta de Mercado Pago), del día de la venta o el anterior.
  Se confirman todos juntos ("Confirmar los N", grupo propio arriba de los ingresos): `/fin/conciliacion/acreditar` con
  `en_efectivo` saca el importe de "Efectivo · <sede>" y lo acredita en la cuenta. Si ese efectivo ya se rindió, la cuenta de
  efectivo queda en negativo y se corrige devolviendo esa parte de la rendición (transferencia de la caja a la cuenta de efectivo).
  En SORELLE (octubre) fueron 26 cobros por $689.000. Desde noviembre el efectivo se concilia día a día.
  **A quién se pagó: el resumen de cuenta solo** (pedido de Fer, 10/11/2026; migración 20261143). El reporte de liberaciones dice
  "Transferencia a banco" o "Pago desde Mercado Pago" sin destinatario; el resumen de cuenta (account_statement, "Resumen de cuenta" en
  Reportes) dice "Transferencia enviada Disval S.a." con el mismo número de operación. Importado solo en la cuenta, no crea líneas:
  completa `extracto_linea.destinatario` en las que ya están (`POST /fin/extractos/destinatarios`; la operación es el número al final
  del concepto; los impuestos y cargos de la operación no lo toman) y corre las reglas, que miran concepto, referencia y destinatario.
  La conciliación muestra "concepto · destinatario". Importado junto con el de liquidaciones sigue siendo el extracto viejo.
  **A quién se pagó, por día: el CBU de destino** (pedido de Fer, 15/11/2026; migración 20261150). El resumen de cuenta sólo se baja por
  mes. El reporte de liberaciones, con la columna **PAYOUT_BANK_ACCOUNT_NUMBER** tildada, trae el CBU o CVU de cada "Transferencia a
  banco" (los "Pago desde Mercado Pago" la traen vacía: esos se clasifican a mano o con el resumen mensual). Va a
  `extracto_linea.cuenta_destino`; volver a importar un reporte la completa en las líneas que ya están. El proveedor de cada CBU **no se
  guarda: se deduce** (`fin.proveedor_cbu`) de las transferencias ya conciliadas con un egreso que paga un comprobante (`fin.pago_previo`);
  manda el pago más reciente. La grilla de egresos lo propone como proveedor. Si el CBU es de una cuenta nuestra (`fin.cuenta.cbu`), la
  línea se propone como **transferencia entre cuentas propias aunque sea entre sociedades** (el CBU lo confirma; SORELLE pasó $2.500.000
  a BRUBANK de CORTAFUEGO el 13/11) y la grilla la registra con "Registrar transferencia" (también las que se proponen por importe). Desde la cuenta que recibe (que no trae CBU de origen), la entrada se propone igual con la salida que trae su CBU (12/12/2026).
  **Pareo manual y cobros que no llegan** (pedido de Fer, 08/11/2026; migración 20261133). En la cuenta de un procesador, cada ingreso
  sin identificar tiene "Es el cobro de una venta…": se elige el cobro pendiente (los más parecidos en importe primero) y, si no
  coincide, con motivo y sin el tope del 10% de las sugerencias (`/fin/conciliacion/acreditar` con `manual`). Al final de la lista van los cobros pendientes
  cargados con un medio de otro procesador del mismo sistema de venta ("cargada como …", `cobros_otros`, últimos 45 días; Fer, 04/12/2026:
  la #2862 se cargó como Mercado Pago y entró por PAGO 24 BLUE): confirmar uno cambia el medio (`cambiarMedio`, a un medio de ese sistema
  que cobre con un procesador de la cuenta, del mismo tipo si hay) y lo acredita en la misma transacción (`cambiar_medio: true`). **No registrar como
  "Otros ingresos" el cobro de una venta**: queda contado dos veces (sigue en "a acreditar" y entra como ingreso); pasó en Pago24 de
  CORTAFUEGO en octubre y se corrigió así. Los cobros que el extracto ya debería traer y no trae (4 días después de la venta, dentro
  del extracto) van en "Cobros que no aparecen en el extracto": **se cobró en efectivo** (transferencia de "a acreditar" al efectivo
  del punto de venta, en el día de la venta; cuenta como efectivo de ese día en Ingresos) o **no va a llegar** (egreso de "a
  acreditar" con motivo, Diferencias de acreditación). `pos.ticket_pago.resuelto_movimiento_id` y `resuelto_como`; se deshace con
  `DELETE /fin/conciliacion/cobro-resuelto/:pago` (todavía sin botón).
  **Líneas que no se tienen en cuenta** (decisión de Fer, 09/11/2026; migración 20261137): una línea del extracto que no se va a
  conciliar nunca (cobro de una venta anterior a `cobros_desde`, algo anterior al inicio del control de la cuenta, que se resuelve con
  el saldo inicial) se marca con motivo (`extracto_linea.descartada`, `_por`, `_en`): no mueve plata, deja de estar pendiente en todos
  lados y se vuelve a pendiente (`POST /fin/conciliacion/descartar`, `DELETE /fin/conciliacion/descartada/:linea`; en Para resolver,
  "No tener en cuenta…" y, plegado al final, "No se tienen en cuenta"). En MERCADO PAGO SORELLE: los 39 cobros de ventas de septiembre
  y los ingresos anteriores al 04/10. **Transferencia desde la línea**: "Transferencia con otra cuenta…" asienta las dos patas con la
  fecha de la línea y concilia la de esta cuenta (el apartado de Mercado Pago es la cuenta MERCADO PAGO SORE · APARTADO; su saldo
  anterior al 04/10 entra con los saldos iniciales). Las **sugerencias** (venta en partes, con diferencia, otro procesador) miden contra
  el "venta del" del extracto (ese día o el siguiente), como la automática: medidas contra la fecha de la línea, un cobro liberado diez
  días después se pareó con otra venta del día de la liberación.
  **Lotes (Fudo Pagos; decisiones de Fer, 26/10/2026; migración 20261109)**: Fudo informa por la API, pago por pago,
  la fecha de liquidación (`expectedBy`) y el neto (`receivedAmount`), sólo en el recurso `/payments` y sólo pidiendo
  esos campos (que le sacan la relación con la venta): se cruzan por el **número de pago**, que viene en la venta
  (`ticket_pago.id_externo`; los pagos anteriores se reconocen por medio e importe al volver a sincronizar). Los pagos se piden hasta 2 días después del rango de ventas (una
  mesa cobrada después de medianoche tiene el pago creado al otro día). Se toman
  sólo los que traen `receivedBy` (liquidados por un procesador); los pagos de gastos no están en las ventas y no
  entran. Al sincronizar quedan `liquida_el` y `neto`; cuando llega la fecha, **el lote se arma solo y queda esperado**
  (`acreditarLotes`, al sincronizar y al conciliar la cuenta donde deposita; por procesador, cuenta y fecha), **sin mover
  plata** (decisión de Fer, 26/10/2026; migración 20261111): lo cobrado sigue en "a acreditar" y el saldo de la cuenta
  donde deposita (Brubank para Fudo Pagos) es sólo lo que el banco confirmó. **El extracto del banco lo confirma**: la
  conciliación automática parea cada depósito con un lote esperado del mismo neto (del día del lote a 5 días después) y
  recién ahí `asentarLote` pasa el neto a la cuenta donde deposita, con la fecha del depósito, y asienta el costo (egreso
  de "a acreditar"); `fin.lote.movimiento_id` es esa entrada (NULL = esperado). Deshacer la conciliación anula los dos y
  el lote vuelve a esperado. La pantalla
  muestra los lotes por liquidar, los liquidados esperando el banco (alerta a los 3 días) y los confirmados. Estos
  cobros no entran en el pareo uno a uno ni en las sugerencias. Una importación con cobros acreditados (conciliados
  o en lotes) no se anula. Verificado con la API de Fer: débito 3,38% al día hábil siguiente, crédito 4,83% a ~15 días.
  **Contra el extracto de Brubank de octubre** coincidieron 12 de 15 depósitos; los otros tres son casos que se
  resuelven así: un depósito puede juntar **varios lotes del mismo día**; hasta **$10** de diferencia entre el depósito y sus lotes es redondeo y la
  automática lo confirma asentando la diferencia (28/11/2026: dos pagos de PedidosYa a BRUBANK, con 5 y 6 centavos, quedaron $2,9 M en "a acreditar"); (un crédito de una venta anterior, de
  septiembre, se liquida con los débitos del día: si esa venta está importada, forma su propio lote y el depósito se
  confirma solo contra la suma); un cobro con el medio "FudoPagos" a secas **no trae neto** (Fudo no lo informa):
  la sugerencia "lote + cobro" arma su lote con el neto que explica el depósito; y si no hay explicación, "lote con
  diferencia" se confirma con motivo (queda como ingreso o egreso de la cuenta). Las sugerencias de lote toman también **todos los lotes de un mismo día
  juntos** (dos sincronizaciones pueden armar dos lotes de la misma fecha) y un cobro con neto informado que Fudo **liquidó antes de la
  fecha informada**, si su neto explica exacto la diferencia (18/11/2026: un crédito del 07/11 informado para el 25/11 llegó el 17/11). Para eso una línea del extracto se
  concilia con **varios movimientos** (`fin.conciliacion` con clave (línea, movimiento); la suma se controla al
  final de la transacción, `fin.conciliacion_suma`). Deshacer anula lo que creó la confirmación (la acreditación y el
  costo de cada lote, que vuelve a esperado; la diferencia; o el lote armado con su cobro, que vuelve a pendiente). "SIRCREB" (retención de
  IIBB sobre acreditaciones) se clasifica como retención; en el extracto de Brubank los importes vacíos son "-".
  **Brubank, por archivo** (03/11/2026): el portal web (empresas.brubank.com, GraphQL) pide en cada entrada un código por mail con
  captcha o el QR de la app, y no tiene usuario sólo de consulta, así que no se automatiza. Va el CSV de **Estado de cuenta** (Fecha,
  Referencia, Descripcion, Moneda, Creditos, Debitos, Saldo, Cuenta: la pantalla lo reconoce por el encabezado y lo importa y concilia
  directo, sin mostrar el mapeo; `FORMATOS` en `conciliar.js` para sumar otros bancos), con el saldo en cada fila y
  sin filas de saldo inicial ni final: si todas cierran con la anterior, `importarExtracto` saca el inicial y el final de la columna de
  saldo. Cada acreditación trae con su misma referencia "Impuesto SIRCREB" (5%) e "Impuesto Ley 25413 s/de" (0,6%).
  **Sin movimientos** (Fer, 02/12/2026) el archivo trae sólo el encabezado: se importa igual (`formato: 'brubank'`), con el período del
  nombre ("[2026-11-29 al 2026-12-01]") y el saldo del último extracto como inicial y final; si entre los dos queda un hueco, lo rechaza.
  Pago24 (verificado con su extracto de octubre): un movimiento por transacción; las tarjetas (Prisma) liquidan con
  "Gasto Transaccion" + "AR_IVA" aparte: débito en el día, crédito a los 2 días.
- **Cierre diario** (rediseño de la operación de ingresos, etapa 1; decisiones de Fer, 26/10/2026; migración 20261110).
  Cada punto de venta vende y cobra por su cuenta; la central trae las ventas, controla el efectivo y que lo
  electrónico se acredite. `cierre-diario.html` (grupo **Ingresos** del menú, sólo finanzas) muestra por punto de venta
  lo vendido, el efectivo a rendir y lo electrónico sin acreditar, y arriba **"Para resolver"** con su acción: la
  sincronización falló o no corrió, días sin importar (archivo), medios sin asignar, diferencias, ventas abiertas y
  cobros listos (los días con el mismo problema en un renglón), efectivo a rendir, cobros sin acreditar a los 3 días y
  lotes que no aparecieron en el banco (`GET /pos/cierre?dias=`).
  - **Sincronización automática si es por API** (todos los días a las 6:00, hora de la cocina, desde el 02/12/2026 (antes 5:00); a las 8:00 `reintentarArticulos` vuelve a traer
    ayer en los Maxirest automáticos a los que les faltan artículos de las últimas dos semanas, que a las 6 Maxirest todavía no tiene y sin
    ellos la venta de un local con varios stores queda sin repartir (Fer); trae desde el día
    siguiente a la última corrida buena, al menos los 3 últimos días, hasta ayer) y **manual si es por archivo**. Se pausa
    con la casilla de la ficha de la sede (`pos.integracion.sincroniza_auto`). `app/programador.js` se fija cada minuto
    (si la app estaba caída a las 5, corre al volver; `PROGRAMADOR=no` lo apaga). Cada corrida queda en `pos.corrida`
    con su resultado o su error; una automática por punto de venta y por día (índice único). "Traer ahora" corre lo
    mismo a mano (`POST /pos/integraciones/:id/correr`) sin consumir la del día, **en el rango que se elija** (campos "desde" y
    "hasta" del paso 1 de ingresos, hasta 62 días atrás y nunca el día en curso); sin ninguna corrida buena, se trae desde el 1 del mes. El paso 1 avisa "Faltan traer
    las ventas desde el …" siempre que ayer no esté traído, también con la automática pausada (28/10/2026: con todo borrado y la
    automática en pausa decía "al día"). **Cuáles ventas seguían abiertas** (migración 20261114,
    `pos.sincronizacion_dia.abiertas_detalle`: número, estado, tipo, hora, total, cliente, mesa y mozo): en el paso 1, "Ver
    cuál/cuáles" las despliega a pedido (el 27/10 la "mesa abierta" de Fer era un delivery enviado y sin cerrar).
  - Lo automático lo firma el **usuario de sistema** `sistema` (`org.usuario.de_sistema`, finanzas, sin clave): no
    entra a la app, no aparece en Usuarios y no se edita.
  - **Efectivo**: queda en la cuenta "Efectivo · <sede>" hasta que llega; **rendir** (`POST /pos/efectivo/:id/rendir`)
    es una transferencia a mano a la caja central o un banco cuando la plata efectivamente ingresa, y lo que no va a
    llegar es una **diferencia** con motivo (faltante o sobrante, `/diferencia`). No se rinde ni falta más de lo que hay
    a rendir. Lo rendido cubre primero los días más viejos. Al rendir se eligen los días (08/11/2026); el importe es la suma (editable si llegó menos) y el detalle propone "Efectivo del dd/mm al dd/mm". **Rendición parcial**:
    el local puede usar parte del efectivo para gastos; se rinde menos y el resto queda pendiente en su cuenta de efectivo (el diálogo
    dice cuánto queda) hasta cargar esos gastos. Lo perdido, diferencia.
    **Días sueltos** (pedido de Fer, 25/11/2026; migración 20261176): los días se tildan independientes. La rendición manda los días con su
    pendiente y el servidor reparte lo rendido (los gastos primero, después la transferencia) del más viejo al más nuevo de los elegidos en
    `fin.efectivo_aplicado` (movimiento, cuenta, día, importe; inmutable, deja de contar si se anula el movimiento). El pendiente de un día
    (`/pos/cierre`) es su efectivo menos lo aplicado a él; lo rendido sin días (lo anterior, las diferencias de caja) sigue cubriendo lo más viejo.
    **Gastos pagados con el efectivo** (pedido de Fer, 25/11/2026: la diferencia entre lo cobrado y lo rendido eran gastos pagados por caja,
    y quedaba pendiente en el último día): en el mismo diálogo de rendir, "+ Agregar gasto" suma renglones con importe, rubro, proveedor
    opcional y detalle; el importe que llegó se calcula solo (días elegidos − gastos) mientras no se toque a mano, y con gastos puede ser
    cero. **Rendir más de lo pendiente** (Fer, 22/12/2026: arrastre de caja de días anteriores): el excedente se asienta como **sobrante de
    caja** en la misma rendición (`sobrante_motivo`, obligatorio; aviso al administrador si no lo cargó él) y entra todo a la caja; si pasa
    seguido, se busca otra forma. **Rendición repetida** (Fer, 31/12/2026: con la conexión lenta entraron cuatro rendiciones iguales de SORELLE en
    10 segundos, cada una con su sobrante; se anularon tres): el servidor rechaza con 409 una rendición del mismo local, importe y cuenta de
    los últimos 15 minutos salvo `repetir: true` (la pantalla lo pregunta), el botón queda apagado hasta la respuesta, y `api()` en `comun.js`
    no manda la misma modificación (ruta y cuerpo) mientras la anterior está en curso, en toda la app. `POST /pos/efectivo/:id/rendir` con `gastos`, en una transacción: cada gasto es un egreso de "Efectivo · <local>" con la fecha
    del último día elegido, concepto "Gasto pagado con el efectivo · <local>: <detalle>", clasificado con su rubro y el local (los rubros
    del centro van a la central por el trigger); después la transferencia de lo que llegó. Con proveedor, su comprobante X pagado
    (`armarComprobantes`, aparte: si falla, el gasto queda y la pantalla lo avisa).
  - Etapas siguientes del rediseño: 2 acreditaciones esperadas por procesador y proyección en el flujo de caja; 3
    egresos desde el sistema (rubros, centro de costo, gastos sin factura, sueldos directos o globales a prorratear,
    transferencias propias, cajas chicas con rendición, la conciliación como confirmación); 4 estado de resultados
    filtrable por punto de venta (falta definir IIBB, SIRCREB y Ley 25.413). Mercadería y estructura, por ahora sólo
    en la sede central.
- **Proceso de ingresos** (pedido de Fer, 27/10/2026: "ordenar los pasos", como el de abastecimiento). `ingresos.html`,
  asistente de cinco pasos que **toma todo lo pendiente hasta ayer**, de todos los puntos de venta y procesadores (sirve
  igual a diario o semanal); el estado de cada paso **se deduce** (`/pos/cierre?dias=60` y `/fin/procesadores/resumen`)
  y abre en el primero que tiene algo. Absorbe el Cierre diario (`cierre-diario.html` redirige):
  1. **Ventas**: traer hasta ayer (API) o importar (archivo), y cada problema se resuelve ahí: medio sin asignar (se elige
     el medio de pago y los días se cobran solos), diferencia (motivo y cobrar), mesa abierta (volver a traer el día),
     cobros listos. Las tareas del cierre traen su `clase` (`medios`, `diferencia`, `abiertas`, `listos`). Orden por plataforma
     (Fudo, Maxirest, otros, PedidosYa). **PedidosYa se importa ahí mismo** (08/11/2026): un bloque por sociedad (una cuenta del
     portal, un archivo con las tiendas de sus locales), con el archivo, la elección del local de cada tienda nueva, un resumen de lo
     importado y "Ver el detalle" (Procesar ventas); lo pendiente de cada local debajo. El campo "desde" de los de API propone el
     primer día que falta (la automática sigue repasando 3 días).
  2. **Efectivo**: rendir o diferencia, por punto de venta.
  3. **Extractos**: una tarjeta por **cuenta donde depositan** (un archivo: BRUBANK junta Fudo Pagos, la transferencia directa y PedidosYa;
     09/11/2026, pedido de Fer: sólo lo que falta importar, "Falta el extracto del … al …"; las cuentas al día en una línea; lo por conciliar
     queda en el paso 4), con la cuenta **ya fijada** (no se elige: así no se repite
     el extracto de Pago24 importado en Brubank), qué archivo va (Mercado Pago: los dos juntos) y hasta cuándo llega el
     último; al importar se concilia solo. "Cómo bajarlo" (a pedido, `comoBajar`) dice dónde se saca: Pago24 en Reportes >
     Financiero > Cta. Cte. Disponible, con el rango de fechas y la cuenta (210973 de CORTAFUEGO).
     **Huecos entre extractos** (Fer, 21/12/2026: faltó el reporte del 18/12 de MERCADO PAGO SORELLE y el paso 3 decía "al día" porque
     el último llegaba al 20/12): `huecosExtracto` en `tesoreria.js` da los días que ningún extracto cubre entre el primero y el último, y
     dos extractos seguidos cuyo saldo no cierra. Van en el resumen del procesador (`extracto.huecos`): la cuenta no está al día en el
     paso 3 ni en Inicio, y al importar un extracto se avisan.
  4. **Conciliación manual** (el 3 ya concilia solo al importar: "Importar y conciliar"): cuenta por cuenta, sólo lo que falta resolver, lo más nuevo arriba (Fer, 29/11/2026); cada grupo muestra 8
     líneas y el resto con "Ver N más".
  5. **Resultado**: lo que falta por paso, ventas de los últimos 30 días por punto de venta y, por procesador, lo que falta
     acreditar, lo que espera el depósito, el saldo contra el extracto y el costo real por tipo.
  **Más simple para el uso diario** (pedido de Fer, 29/11/2026: mucho texto, títulos y avisos): la explicación de cada paso y de cada grupo
  va detrás de un "?" (`ayuda` en `conciliar.js`); cada línea muestra una acción (la más probable) y las demás en "Más opciones" ("Otra
  cosa…" si tiene sugerencia); la sugerencia va en una línea (la venta o el lote y Confirmar) y lo que hace confirmar, en su "?". En el
  paso 4, arriba sólo "N para resolver", "Conciliar de nuevo" y el saldo contra el extracto en un "?".
  La importación y el "Para resolver" son **`conciliar.js` + `conciliar.css`** (`Conc.importador`, `Conc.resolver`,
  `Conc.automatica`, `Conc.frenteExtracto`), compartidos con `conciliacion.html`. **El servidor rechaza un extracto en
  una cuenta que no es la de su procesador** (`exigirCuentaDelFormato`: Pago24 por sus conceptos, Mercado Pago por el
  formato que reconoce la pantalla). **Con dos cuentas de Mercado Pago** (25/11/2026: el de SORELLE se importó en MERCADO PAGO CF y la
  automática asentó 230 cargos ajenos; se deshicieron y se descartó) la marca no alcanza: `exigirCuentaMercadoPago` mira el número de
  usuario del nombre del archivo (`reserve-release-<nro>-…`: si ya se importó uno con ese número en otra cuenta, va ahí) y, si no, el
  saldo (el inicial del archivo tiene que ser el final del último extracto de la cuenta; si coincide con el de la otra, la rechaza).
  En el Panel, para finanzas, "Proceso de ingresos" con lo que hay para resolver.
  **Con la columna de saldo, el servidor controla los signos** (`controlarSaldos`, 27/10/2026): cada fila tiene que cerrar con
  la anterior (saldo anterior + importe = saldo, en orden ascendente o descendente); si casi todas cierran restando, débitos y
  créditos quedaron cruzados al mapear y la importación se rechaza (pasó con el de Pago24 de Fer: los cobros entraron como
  egresos y los cargos como ingresos, 396 ingresos sin conciliar). **Cobro cargado con otro procesador** (sugerencia
  `otro_procesador`): si la venta tiene anulado un pago del procesador del extracto por el mismo importe y el válido es de
  otro (la #1276 de CORTAFUEGO entró por Mercado Pago y en Fudo quedó como Pago24), se propone acreditarlo ahí, saliendo del
  "a acreditar" del otro (`/fin/conciliacion/acreditar` con `otro_procesador`, sólo por el mismo importe).
- **Ingresos y egresos, procesos separados** (decisión de Fer, 03/11/2026: que la conciliación de ingresos sea casi automática).
  Cada línea pendiente tiene su **lado** (`ladoDe` en `tesoreria.js`): los cobros, lo que entra y los **costos de la venta** (cargos,
  IVA, impuestos y retenciones: los que reconoce `clasificar`, que se registran en el proceso de ingresos) son de **ingresos**; lo
  demás que sale (transferencias a banco, pagos desde la cuenta, débitos, apartados) es de **egresos**. `/fin/conciliacion` acepta
  `?lado=` y el resumen del procesador trae `lineas_ingresos` y `lineas_egresos`. El paso 4 de Ingresos cuenta y muestra sólo los
  ingresos; **`egresos.html`** (Tesorería, "Proceso de egresos") muestra, cuenta por cuenta (bancos con extracto), los egresos sin
  resolver, con "Aplicar las reglas"; ahí van a ir las órdenes de pago a proveedores. Conciliación sigue mostrando todo.
  **"Conciliar de nuevo"** (Fer, 12/12/2026; antes "Aplicar las reglas", sólo en Otras acciones): también arriba de la grilla; corre la automática de la cuenta elegida o de todas las que tienen egresos pendientes, así un pago cargado por otro lado (pago rápido, orden de pago) se parea con su línea.
  **Se llama "Conciliación de egresos"** (Fer, 29/11/2026; antes "Proceso de egresos"): arriba sólo las cuentas y las dos vistas, **Para
  registrar** (la grilla) y **Otras acciones** (el "Por cuenta" de antes); toda la explicación va en el "?" del título.
  **Marcar, revisar y registrar** (pedido de Fer, 29/11/2026: registró una línea por error con un toque): cada fila tiene "Marcar" en vez de
  "Registrar"; "Revisar y registrar (N)" abre un diálogo con cada línea marcada (cuenta, concepto, importe, proveedor · rubro · local, o la
  transferencia) y el total, y recién "Registrar N" las registra. Sin rubro no se confirma. Dividir sigue con su "Registrar las partes".
  **Clasificar en grilla** (pedido de Fer, 15/11/2026; vista por defecto de `egresos.html`, "Por cuenta" queda al lado): todas las líneas de
  egreso sin movimiento de todas las cuentas juntas, cada una con proveedor (sugerido del destinatario o del concepto), rubro y local (los rubros
  del centro fijan CF CENTRAL). "Registrar" (o "Registrar las completas") crea el egreso conciliado (`POST /fin/conciliacion` con `crear`, que
  ahora devuelve `movimiento_id`) y, con proveedor, el proveedor si es nuevo y su comprobante X pagado (`/fin/pagos-sin-factura/armar`).
  El proveedor va en un **combo** (pedido de Fer, 15/11/2026): elegido el sugerido si existe (por el CBU o por el nombre); si no, primero
  "Nuevo: <nombre>", que se crea al registrar; al final "+ Agregar proveedor nuevo…" abre el alta rápida (`nuevoProveedor(nombre)`) con el
  nombre sugerido. El creado (por el alta o al registrar un "Nuevo: …") pasa a los combos de las otras filas en orden alfabético, y las que lo proponían como "Nuevo: <nombre>" lo toman ya elegido (`sumarProveedor`). Proveedor y rubro son **listas con búsqueda** (`comboBuscable` en `comun.js`, pedido de Fer, 15/11/2026): se escribe una parte del nombre y filtra por lo que contiene, en cualquier lugar, sin acentos; los rubros van en orden alfabético y terminan en "+ Agregar rubro nuevo…" (nombre y línea del estado; pasa a las otras filas). El alta abre con lo que se escribió en la búsqueda. Lo registrado se ve un momento con su resultado y sale de la grilla; el selector y los encabezados de cada cuenta se actualizan sin rearmarla.
  **Dividir** (pedido de Fer, 18/11/2026: una "Recaudacion" de Pago24 de $4.816.700 pagó varios gastos): una línea se registra en partes,
  cada una con importe, proveedor, rubro y local (`POST /fin/conciliacion/partes`: un egreso clasificado por parte, todos conciliados con
  la línea; en pesos enteros, los centavos de la línea van a la última). Con proveedor, cada parte lleva su comprobante X pagado. Una parte
  puede ser una **transferencia a otra cuenta propia** (banco, caja o préstamos de socios: "Transferencia a …" al principio de la lista del
  rubro; `cuenta_id` en la parte): se asientan las dos patas con la fecha de la línea y la de la otra cuenta espera su extracto. **La línea entera** también puede ser una transferencia
  (Fer, 19/11/2026: lo que no se identifica va contra PRÉSTAMOS DE SOCIOS): las mismas opciones "Transferencia a …" encabezan el rubro de
  cada fila, que deshabilita proveedor y local, y se registra por `/fin/conciliacion/partes` con una sola parte.
  **Deshacer lo registrado** (pedido de Fer, 25/11/2026: asignó un pago al proveedor equivocado, desvinculó y anuló la factura, y la línea
  no volvía porque el egreso seguía conciliado): debajo de la grilla, plegado, "Registrado en los últimos 30 días" (`GET /fin/egresos/registrados`,
  sólo líneas de egreso cuyos movimientos son egresos, ingresos o transferencias manuales: sin cobros, cargos de venta, órdenes de pago ni
  cheques) con "Deshacer" (`POST /fin/egresos/deshacer`, una transacción): desvincula los pagos (anulación en la cuenta corriente), anula el
  comprobante X que queda sin pagos (uno fiscal sólo queda desvinculado y pendiente), saca la conciliación y anula el egreso o las dos patas
  de la transferencia (si la otra pata ya está conciliada con su extracto, pide deshacerla allá primero). La línea vuelve a la grilla.
  **Por cuenta** (pedido de Fer, 15/11/2026): un selector con cada cuenta (se recuerda, `localStorage['egresos-cuenta']`) y, con "Todas",
  un encabezado por cuenta con cantidad y total. Cada línea muestra el destinatario, la **hora** y el **número de operación** (con eso se
  encuentra un "Pago desde Mercado Pago" en la actividad de Mercado Pago: el reporte de liberaciones no trae a quién) y el CBU de destino.
  Para eso el reporte de liberaciones guarda también la hora de aprobación de los egresos (`extracto_linea.aprobada_en`, antes sólo de
  los cobros); se completa al volver a importar.
- **Pago24 por el portal** (pedido de Fer, 03/11/2026; migraciones 20261117 y 20261118, `app/pago24.js`). Pago24 (Traxion) no tiene API
  (lo confirmó Fer): el portal (`https://traxion.telerecargas.com.ar/`) lo arma el servidor con un framework propio ("Ajaxifier"). Todo pasa
  por `/tr4?_s=<sesión>&_k=<clave>` (`_k` nueva en cada respuesta), con las cookies SERVERID y SSESSIONID; los campos son números que
  cambian en cada carga y se ubican por etiqueta o tipo. Sin navegador en el servidor (sin swap, riesgo de OOM): un cliente HTTP que
  repite lo que hace la página. Recorrido, relevado desde el servidor con el usuario de CORTAFUEGO: login (usuario, un campo trampa sin
  nombre, clave, botón; desde el servidor no muestra el captcha) → "Financiero" (link del menú; formulario con pestañas y Buscar) →
  pestaña "Cta.Cte. Disponible" (fragmento con Desde, Hasta, Dist/PV, Producto = 1) → la cuenta se elige con un buscador (select2) en un
  pedido aparte que la deja en la sesión: la del grupo "Punto de venta" (el usuario ve también una de distribuidor, 207658) → Buscar (POST)
  → **"Exportar a Excel" baja en realidad un CSV** de todo el rango (`;`, coma decimal, ISO-8859-1, con saldo inicial y final), sin
  paginar. Columnas como en la importación manual: Descripción = concepto, Objs. = referencia (ahí va el "#1580009466" que ata cargos e
  impuestos). Ojo: en la Cta. Cte. Virtual los signos van al revés.
  En la ficha del procesador (Medios de pago): dirección, usuario y clave (cifrados), "Traer el extracto solo" (`portal_auto`), la última
  corrida y "Probar conexión" (`POST /fin/procesadores/probar-portal`: detecta clave mala, captcha y código de verificación). **Traer**
  (`traerPortal` en `tesoreria.js`, `POST /fin/procesadores/:id/traer`): baja el CSV, lo pasa por `importarExtracto` (la misma función que
  el archivo subido) en la cuenta donde deposita y corre `conciliarAutomatica`; sin rango, desde el día siguiente al último extracto (sin
  extractos, el primer día de ventas traídas) **hasta el último día de ventas traídas** de todos los puntos de venta que cobran con el
  procesador (`ventasDelProcesador`; pedido de Fer, 03/11/2026: se trabaja mes por mes y pedirlo hasta ayer no tenía sentido), nunca hoy,
  hasta 62 días atrás. El paso 3 muestra por procesador las ventas traídas, hasta dónde llega el extracto y lo que falta conciliar
  (líneas de ingresos y cobros sin acreditar), y está al día cuando el extracto llega hasta las ventas. **Todos los días**, el programador lo corre
  después de la sincronización de las ventas (así sus cobros ya están procesados), firmado por `sistema`; cada corrida queda en
  `fin.portal_corrida`, una automática por procesador y día. En el paso 3 de Ingresos, con portal: "Traer del portal y conciliar" (con
  "Elegir el rango") y el archivo como alternativa. Si el portal cambia, el error lo dice y el extracto sigue por archivo.
  **No se trae sin las ventas**: cada punto de venta que cobra con el procesador tiene que tener traído hasta el último día del rango;
  a mano lo rechaza diciendo hasta dónde llega cada uno, la automática no corre. **Tramos de 31 días**: con un rango más largo
  el portal devuelve el CSV vacío sin error, así que se trae en tramos (un extracto cada uno) y se concilia al final. **Esperas**: cada pedido al portal corta a los 30 s (`ESPERA_MS`), salvo la búsqueda por fechas (extracto y operaciones) y la descarga del CSV, que esperan 2 minutos (`ESPERA_BUSQUEDA_MS`; 17/12/2026: el 16/12 la 210973 tuvo 424 líneas, la búsqueda pasó los 30 s y la automática y la manual fallaron con "no respondió a tiempo"). Pasó el 03/11/2026: la automática trajo
  noviembre con las ventas sólo hasta octubre, asentó una apertura al 31/10 y pareó cobros con ventas de otros días (se deshizo y se
  volvió a traer del 01/10). La apertura de un extracto no cuenta lo anulado: una cuenta a la que se le deshizo todo vuelve a empezar.
- **Pago24 por un túnel desde una PC en Argentina** (31/12/2026: desde el 30/12 a las 10:00 el portal corta las conexiones de fuera de
  Argentina, también las del servidor; desde el navegador de Fer anda). Fer no puede pedirle a Pago24 que habilite la IP, así que el servidor
  sale al portal por su PC: `scripts/pc/tunel-claulogic.cmd` (doble clic en Windows; `ssh -N -R 8443:traxion.telerecargas.com.ar:443
  root@72.60.166.136`, se reconecta solo) deja el túnel en 127.0.0.1:8443 del servidor; el relé `scripts/tunel_rele.js` (servicio systemd
  **claulogic-tunel**, `scripts/claulogic-tunel.service`) lo expone en 172.18.0.1:8443, la puerta del puente de Docker, que sólo alcanzan los
  contenedores (sin tocar sshd ni abrir puertos a internet). `pago24.js` pide ese host por ahí con un `Agent` de undici (dependencia
  `undici` 6.29.2, la versión que trae Node 22; SNI y certificado del portal, así el túnel sólo lleva bytes cifrados); `PAGO24_TUNEL=host:puerto`
  lo cambia y `no` va directo. Con el túnel cerrado el error dice que hay que abrirlo. **Por ahora Fer lo abre a mano antes de traer el
  extracto** (las corridas automáticas de las 6:00 fallan si no está abierto). **Interfaces en un doble clic** (Fer, 31/12/2026: no coordinar
  el túnel con el botón del portal): `scripts/pc/interfaces-claulogic.cmd` abre el túnel y en la misma conexión SSH corre
  `scripts/interfaces.sh` → `app/interfaces.js` en el contenedor (firmado por `sistema`): las ventas pendientes de los puntos de venta por
  API (`pos.correr`), el extracto de cada procesador con portal hasta el último día de ventas (`traerPortal`, concilia) y lo acreditado hoy
  (parcial); muestra el resultado, la conexión termina y el túnel se cierra solo. `tunel-claulogic.cmd` queda para usar los botones de la app.
  **PedidosYa desde la PC** (Fer, 31/12/2026: reemplaza al marcador): PerimeterX sólo le responde a un navegador real, así que el túnel no
  alcanza. `scripts/pc/peya.js <cuenta>` (Node + `playwright-core`, `npm install` en la carpeta de la PC; usa el Chrome instalado) abre Chrome
  con un perfil propio por cuenta del portal (`%USERPROFILE%\.claulogic\chrome-peya-<cuenta>`, la sesión queda guardada; la primera vez o si
  vence, se entra a mano en esa ventana), pide por SSH `interfaces.sh peya-rango <tiendas>` (del primer día sin importar de los locales de esa
  sociedad, hasta 62 días atrás, a ayer), baja el orderDetails con el mismo `DownloadReport` del marcador desde la página del portal y lo
  manda a `interfaces.sh peya-importar <archivo>` por la entrada: `app/interfaces.js` lo parsea como el navegador y llama a
  `importarPedidosYa` (exportada en `pos.js`) en el local de PedidosYa con esas tiendas, como `sistema` con rol de operador en los locales
  sólo para esto. `interfaces-claulogic.cmd` lo corre después de las ventas y Pago24, por ahora sólo con la cuenta `cortafuego`. Pendiente (Fer): decidir dónde va lo definitivo (la PC con una
  llave sólo para el túnel y una tarea programada, o un VPS chico en Argentina: la app y el relé no cambian) y usar el mismo camino para
  automatizar lo que hoy se corre a mano, como PedidosYa.
- **Nombres de las cuentas de Pago24** (Fer, 02/12/2026): la del portal 210973 es **PAGO 24 BLUE** (antes "PAGO 24 - 210973"), con
  **PAGO 24 BLUE a acreditar**; la de Acepto, **PAGO 24 ACEPTO** y **PAGO 24 ACEPTO a acreditar**. Los conceptos ya asentados conservan el nombre viejo.
- **Pago24 con varias cuentas** (pedido de Fer, 29/11/2026; migración 20261183): CORTAFUEGO abrió "Pago24 Acepto" y lo que se cobra por
  ahí queda cargado en Fudo como Pago24. `fin.procesador.portal_cuenta` es el número de cuenta del portal que trae el extracto (si el usuario
  ve más de una de punto de venta; PAGO 24 quedó con 210973) y `fin.procesador.cobros_de` dice con qué procesador se cargan los cobros que
  también llegan a la cuenta de éste ("Recibe también los cobros cargados como", en Medios de pago). `PROCS_CUENTA` en `tesoreria.js` (los que
  depositan en la cuenta y sus `cobros_de`) arma el pareo uno a uno de la automática, la lista de cobros de la conciliación (para revisar,
  sólo los propios), las sugerencias, los perdidos y la acreditación a mano; el cobro sale del "a acreditar" de su procesador. El rango del
  portal toma las ventas de los puntos que cobran con cualquiera de los dos. El pareo a mano (`/fin/conciliacion/acreditar` con `manual`) acepta un cobro de cualquier procesador
  de la cuenta (Fer, 10/12/2026: un crédito de Acepto de $98.000 estaba cargado en Fudo como Pago24 Transferencia, venta 3087).
  **Evento del 16/12/2026, carga manual única** (decisión de Fer, 17/12/2026): 124 transferencias a PAGO 24 BLUE cobradas sin comandar se cargaron como tickets `EVT1612-<operación de Pago24>` (importaciones "Evento 16/12 – carga manual", origen archivo) en CORTAFUEGO PARRILLA (44) y SORELLE BODEGON Y SUSHI (82; artículos `CL-*` con rubro BODEGÓN/WERA, los primeros con renglones en ese Maxirest), con cobros del día y conciliación por operación hechos por SQL. **Cruce aprobado por Fer**: SORELLE tiene un medio "Pago24 Transferencia" que deposita en PAGO 24 BLUE (de CORTAFUEGO), algo que la ficha de la sede rechaza a propósito; la deuda entre sociedades no queda registrada. Las dos de $13.000 son una línea con dos movimientos (uno por local). El mismo día: "Mini sándwich de vacío" (`CL-MINI-VACIO`) en CORTAFUEGO recibió los renglones históricos del "Producto Genérico" (Fudo 109) a $10.000 (PedidosYa sin producto vinculado en Fudo); hasta que se vincule en Fudo, los nuevos siguen entrando como genérico.
  La **venta 3535 de Fudo** (17/12 00:54, 170 MINI COMBO por $1.700.000 en efectivo) se cargó como del 16/12 con su número de Fudo (la sincronización del 17/12 la saltea por la clave): en CORTAFUEGO 85 mini sándwich ($850.000); en SORELLE el ticket `EVT1612-FUDO3535` con 86 conos y 35 sushi 12.000 ($850.000), cobrado en su efectivo y pasado a la caja de CORTAFUEGO con una transferencia entre cajas (el efectivo quedó ahí; Fer, 17/12/2026). Fudo la sigue mostrando el 17/12.
  **Evento del 20/12/2026**, igual (Fer, 22/12/2026): 14 transferencias a PAGO 24 BLUE ($264.000) cargadas como `EVT2012-<operación>` (importaciones "Evento 20/12 – carga manual"): $234.000 en CORTAFUEGO PARRILLA a los precios del 16/12 (choripán $8.000, mini $10.000, sándwich $20.000, Coca $4.000) y $30.000 de conos de papas ($5.000) en SORELLE BODEGON Y SUSHI; las mixtas, una venta en cada local y la línea con dos movimientos. La de $48.000 (op. 1598685760) resultó ser la venta 3738 de Fudo ($47.000, con $1.000 de más): esa venta del evento quedó anulada y la línea se concilió con la 3738 (quedan 13 transferencias, $216.000).
  **Tarjetas de Acepto del evento del 16/12** (Fer, 22/12/2026): 10 cobros ($218.000) liquidados el 18/12 en PAGO 24 ACEPTO, cargados como `EVT1612-<operación>` (importaciones "Evento 16/12 – tarjetas Acepto"): $198.000 en CORTAFUEGO con "Pago 24 Débito" y 4 conos ($20.000) en SORELLE; antes estaban atados por error a transferencias del evento (`vincularOperaciones` ya no ata una operación a un cobro acreditado con otra línea).
- **Operaciones del portal de Pago24** (pedido de Fer, 29/11/2026; migración 20261184, `operaciones` en `pago24.js`): en Acepto se cobra con
  crédito y débito y en Fudo todo queda como "Pago 24 Débito". Reportes > Ventas > "Por Filtros" lista cada cobro (de a 7 días: con más de 8
  el portal devuelve el resumen por estado) y la lupa abre su consulta: pestaña Detalles (Pago Cliente, gasto, IVA, AR_DCB, neto) y
  Liquidacion (forma de pago, tarjeta, cuotas, "5,90% - 2 días hábiles", fecha de acreditación); "Cancelar" vuelve a la lista. Ojo: las
  pestañas Datos y Transaccion son anclas (`#Datos`): pedirlas como dirección rompe la sesión. Unos 4,5 s por operación nueva; sólo se
  baja el detalle de las que no se tenían. `fin.operacion_portal` (una por cobro, `pago_cliente` = la operación con que la trae el
  extracto) se cruza con el cobro de la venta (`vincularOperaciones`: mismo importe, hecha con la venta abierta o hasta 3 h fuera; primero
  los procesadores de la cuenta, si no cualquier medio de la sociedad pero sólo dentro de la venta). Con eso: lo por acreditar sale
  **informado** (fecha y neto del portal) y en la cuenta del procesador del portal (los "Pago 24 Débito" de Acepto van a PAGO 24 ACEPTO);
  "para revisar" cuenta desde la fecha de liquidación informada y en esa cuenta; la conciliación automática parea la línea con su venta
  por el número de operación (y ninguna otra venta con esa línea); y `aprobada_en` de la línea toma la hora de la operación. La plata sigue en el "a acreditar" del procesador con que se cargó (BLUE), pero `porCobrar` y `/fin/tesoreria/por-acreditar` lo atribuyen al del portal (`procesador_carga` = el de la carga), y el tablero de tesorería lo muestra con ése en la dona de por acreditar y en cuándo entra; en la lista de cuentas, la de BLUE dice cuánto deposita Acepto (30/11/2026). Un cobro con operación de un procesador que deposita en otra cuenta no entra en el pareo uno a uno ni en las sugerencias de ésta (`SIN_OP_AJENA`; 30/11/2026: una transferencia del 29/11 de la 210973 tomó el crédito de Acepto #2625 del mismo importe). **Cobrar un día concilia** (30/11/2026: la corrida del portal de las 05:02 trajo el extracto del 29/11 antes de que ese día se cobrara a mano, y $1.228.000 quedaron sin acreditar): `conciliarTrasCobrar` en `tesoreria.js`, llamada desde `procesarListos` y desde la ruta de cobrar un día, corre la conciliación automática de cada cuenta donde depositan los cobros recién procesados que ya tenga ingresos del extracto sin conciliar desde ese día. El orden entre traer el extracto y cobrar no importa; si falla, el cobro queda y se concilia con "Conciliar de nuevo". Se trae sola
  con "Traer del portal" (la última semana del rango; si falla, el extracto igual se concilia) o a mano en el paso 3 de Ingresos,
  botón **Operaciones** de la tarjeta de la cuenta (`GET|POST /fin/procesadores/:id/operaciones`): cada operación con su forma de pago,
  cargos, neto, cuándo acredita y la venta, marcando las cargadas con otro medio o tipo (QR y transferencia cuentan igual) y las que no
  tienen venta. No mueve plata ni cambia el medio del cobro. Al 29/11: 21 operaciones de Acepto desde el 20/11, 19 cruzadas (las dos
  sin venta son pruebas de $2 y $1.000); 8 de crédito ($621.000) y 9 de débito ($684.500), y en Fudo todas como "Pago 24 Débito".
  La cuenta 210973 (PAGO 24 BLUE) también: su plazo dice "Crédito BiPOS 2 días hábiles" (sin tasa: sale del gasto sobre el importe; crédito
  7,90%, débito 4,90% sin IVA) y el débito no dice días (acredita en el día). Los días hábiles saltean los feriados de `FERIADOS` en
  `pago24.js` (el 23/11/2026 corrió al 25/11 un crédito del 21/11; los trasladables de 2027 faltan hasta que salga el decreto). En noviembre,
  18 operaciones de tarjeta y QR en la 210973, todas cargadas en Fudo como "Pago 24 Débito" (los 5 créditos también).
- **Corridas automáticas apagadas** (decisión de Fer, 03/11/2026, migración 20261119: "prefiero ir corriendo a mano" hasta tener todo
  probado): ventas (`sincroniza_auto`) y portales (`portal_auto`) en falso, y nacen en falso. Se prenden en la ficha de la sede o del
  procesador. El mismo día se vaciaron los datos de prueba del proceso de ingresos (migración 20261120, respaldo previo en
  `/root/claulogic_respaldos/`) para correr octubre entero a mano desde la app; noviembre, recién con octubre cerrado.
- **PedidosYa** (pedido de Fer, 05/11/2026; migración 20261122). Los tres locales venden por PedidosYa y esos pedidos no pasan por
  Fudo ni por Maxirest (no hay doble conteo). El Partner Portal no tiene API para el local y tiene protección contra bots: va **por
  archivo** (`orderDetails.csv` del portal). **Adentro del local** (decisión de Fer): es un segundo sistema de la misma sede
  (`sistema = 'pedidosya'`, sólo modo archivo, "PedidosYa · <sede>"; `integracion_sede_ux` es ahora uno por sede sin contar PedidosYa,
  más `integracion_pedidosya_ux`), con la ubicación y la **cuenta de efectivo del sistema principal** (por eso el efectivo a rendir se
  muestra sólo en la principal). Se tilda en la ficha de la sede una vez guardado el sistema principal. Importar (`importarPedidosYa`
  en `pos.js`, columnas por nombre): Entregado = cerrado, Cancelado/Rechazado = anulado, en curso y de hoy quedan afuera; tipo de venta **PedidosYa** (`pedidosya`), aparte del delivery propio, también si el cliente retira
  (pedido de Fer, 07/11/2026; migración 20261125 pasó los ya importados).
  **Venta = Total parcial** (opción B de Fer, 05/11/2026): el descuento y el vale financiados por el local son un costo, rubro
  "Descuentos y promociones"; lo que financia PedidosYa no se registra. Lo que se liquida con PedidosYa va a "PEDIDOSYA <empresa> a
  acreditar" por la venta menos el efectivo que cobró el local, con `neto` = Ingreso estimado menos ese efectivo (negativo en un pedido
  en efectivo: el local le debe la comisión) y **sus costos** (`pos.ticket_pago.costos`, migración 20261123: descuento del local,
  comisión, comisión por pago en línea, IVA de las comisiones, marketing y "Otros cargos" por lo que no se explica, así importe −
  costos = neto exacto). **Al procesar el cobro del día se asientan como egresos de "a acreditar"**, sumados por concepto y atados al
  cobro (anularlo los revierte): la cuenta queda con el neto a depositar y el costo, devengado en el día y el local de la venta. Al
  conciliar el depósito sólo se pasa el neto a la cuenta del banco: no asentar el costo otra vez (ni por la rama de lotes de
  `fin.resultado`). Medios asignados solos al importar. Marca `pedidosya`, tipo de operación `online` ("Pago online"). El tablero de
  ventas filtra por local (`sede=`) y con un local de varios sistemas muestra "Por canal". **Pendiente con la primera liquidación**:
  "Deposita en" (CORTAFUEGO: Brubank, que ya es de Fudo Pagos: hace falta que la conciliación automática admita varios procesadores
  por cuenta) y el pareo del depósito contra la suma de netos de varios días; hasta entonces el paso 1 avisa cobros sin acreditar.
  **Varias tiendas en un archivo** (SORELLE, 05/11/2026; migración 20261124): la cuenta del portal de SORELLE tiene tres tiendas
  (bodegón, sushi y cafetería) y el `orderDetails` las junta. Cada pedido va al local de su "ID de tienda" (`pos.integracion.tiendas`):
  en Procesar ventas, las tiendas sin local se eligen una vez y quedan guardadas (un archivo de una sola tienda en un local sin tiendas
  se la queda solo); se importa desde cualquier local de PedidosYa. Cuenta de cobro **PEDIDOSYA SORELLE** (su "a acreditar" en la sede
  del bodegón); la cafetería la toma por ser del mismo archivo (si un local no tiene cuenta PedidosYa en su sede, usa la de los otros
  locales del archivo). CORTAFUEGO: tienda 643855.
  **El archivo viene en el idioma de la cuenta del portal** (07/11/2026): el de SORELLE baja en inglés ("Order ID", "Subtotal",
  "Estimated earnings", "Delivered", importes "20,000.00"); el de CORTAFUEGO en castellano ("20.000,00"). `COLUMNAS_PEYA` tiene los
  dos nombres de cada columna y el separador decimal se deduce de los importes. Tiendas de SORELLE: Wera Sushi 528403 y Lo De Titi
  Bodegón 547527 (SORELLE BODEGON Y SUSHI), Di Ciucio Pasticceria E Caffe 542301 (SORELLE CAFETERIA). Los reembolsos por reclamo
  ("Operational charges", hasta el pedido entero) entran en "Otros cargos".
- **PedidosYa con un clic desde el portal** (pedido de Fer, 18/11/2026). Relevado con Claude in Chrome: el portal usa un GraphQL
  (`vm-supergraph.us.prd.portal.restaurant/graphql`; `ListOrders`, `OrdersCount`, `DownloadReport` con `DownloadOrdersExportReq`: tiendas,
  `timeFrom`/`timeTo` en UTC con el día de Buenos Aires de 03:00 a 02:59:59.999 del siguiente, `format: CSV`, `locale`, `withBillingFields`;
  devuelve una `downloadURL` de `vos-streaming-proxy`), con Bearer = cookie `accessToken` (JWT de 4 h; `platforms` del token = las tiendas).
  **Desde el servidor no se puede**: PerimeterX protege también la API y responde 403 con captcha aun con un token válido (probado una vez;
  no se disfraza el cliente). Por eso un **marcador** ("Mandar a ClauLogic", en "Cómo bajarlo" del bloque PedidosYa del paso 1 de Ingresos;
  `marcadorPeya` en `ingresos.html`): en el portal abre `ingresos.html#peya`, recibe el rango (`rangoPeya`: el primer día que falta importar
  de la sociedad de esas tiendas, hasta 62 días atrás, hasta ayer), pide `DownloadReport` de todas las tiendas de la sesión, baja el CSV y lo
  pasa con `postMessage` (cada lado controla el origen del otro); Ingresos lo carga en el bloque de su sociedad y lo importa con la sesión de
  ClauLogic, como el archivo elegido a mano (si hay tiendas sin local, las pide). Sin rutas ni tokens nuevos.
- **Cancelaciones de PedidosYa** (pedido de Fer, 13/11/2026; migración 20261146). Un cancelado que el local no confirmó ("Unreachable")
  viene sin "Order received at": toma la fecha de la cancelación. PedidosYa le cobra al local un cargo ("Operational charges") más IVA
  por esos pedidos, o lo compensa si canceló el cliente con el pedido hecho. Va como un **pago en $0 del ticket anulado** con medio
  "Cancelaciones · liquidación PedidosYa", `neto` = Estimated earnings y sus `costos` (IVA, comisión si hay, "Cargo por pedidos
  cancelados" o "Compensación…"): no es venta ni cobro, pero se asientan al procesar el día y la liquidación semanal los cuenta como
  asentados por pedido (si no, iban a parar a publicidad). Por eso **un pago de un ticket anulado vale si trae costos**
  (`(t.estado = 'cerrado' OR p.costos IS NOT NULL)` en `pos.jornada`, el procesamiento de cobros y `liquidaciones.js`; lo que mira importes
  sigue sólo con los cerrados). `pos.ticket.aceptado_en`, `cancelado_motivo` y `cancelado_por` (local, cliente, pedidosya, otro); volver a
  importar un archivo los completa y le pone el cargo a un cancelado viejo si su semana no está liquidada. En el Tablero de ventas,
  "PedidosYa: pedidos y cancelaciones": recibidos, aceptados (%), cancelados (cantidad y % de lo recibido), importe cancelado y cargo,
  contra el período anterior, con cancelados por día, quién canceló y motivo (`pedidosya` en `/pos/ventas/resumen`).
  **La sección PedidosYa del tablero, con foco en las ventas** (pedido de Fer, 16/11/2026): cifras de recibidos, aceptados (%), vendido
  (entregados), ticket promedio y **costo PedidosYa** (% de lo vendido: la suma de `ticket_pago.costos` de los entregados, comisiones, pago
  en línea, IVA y descuentos del local; la publicidad y las percepciones de la liquidación semanal no están), vendido por día y **lo más pedido**: unidades y en cuántos pedidos aparece cada
  producto (con su store, por la tienda de cada pedido, si hay más de uno), por el nombre sin el agregado entre corchetes, de a 10 hasta
  50. Sin dona por store (Fer: distorsionaba la pantalla y el store ya se filtra arriba, para todo el tablero). Las cancelaciones quedan plegadas debajo, con su resumen en
  el título. El archivo trae los artículos de cada pedido ("Artículos del pedido") pero sin precio; desde el 16/11/2026 no se cortan
  dentro de los corchetes (antes quedaban renglones como "Pure]", que lo más pedido descarta).
- **PedidosYa integrado con Fudo** (CORTAFUEGO desde el 17/11/2026 a la noche; decisión de Fer, 20/11/2026: opción B y emparejamiento
  automático; migración 20261171). Los pedidos entran a Fudo como delivery con el medio "Online Pedidos Ya" (Fudo no guarda el número
  de pedido y trae el total con el descuento del local ya restado). **La venta la da Fudo** (artículos con precio); desde
  `pos.integracion.en_principal_desde` del PedidosYa del local (en la ficha de la sede, "Los pedidos entran por el sistema de venta
  desde") el archivo de PedidosYa **no crea ventas**: cada pedido entregado se empareja con su venta (`vincularPedidos` en `pos.js`:
  delivery cerrado del mismo local, a menos de 20 min, total de Fudo = total parcial menos descuento y vale del local, o = total
  parcial; un solo pago de PedidosYa, o ninguno si el pedido es en efectivo; del par más cercano al más lejano) y, en un **segundo intento**
  (Fer, 03/12/2026: Fudo aplicó otro descuento que PedidosYa en tres pedidos del 02/12), un total de Fudo entre el total parcial menos el
  descuento y el total parcial, si es el único par posible de los dos lados en la ventana, **por descarte** (Fer, 21/12/2026: un pedido con una sola venta posible, o una venta con un solo pedido, se empareja y se vuelve a mirar lo que queda), y la completa: número
  (`pos.ticket.pedido_peya`), tienda, aceptación, canal PedidosYa, **total = total parcial** (opción B, el descuento es costo; lo de
  Fudo queda en `total_pos`) y el pago de PedidosYa con importe, neto y costos del pedido (lo de Fudo en `importe_pos`); en efectivo
  se suma el renglón "Pedidos en efectivo · liquidación PedidosYa". Si el día ya estaba cobrado, la diferencia y los costos se asientan
  **en el mismo cobro** (anularlo revierte todo). Un pedido ya importado como venta de PedidosYa se saca (con lo que movió su cobro) al
  emparejarse; sin pareja, queda como estaba (los de la tarde del 17/11). Los cancelados entran como siempre. Una venta cobrada "sin pedido" (`peya_omitido`) sigue siendo candidata si el pedido aparece después. Un pedido que vino **sin forma de pago ni ingreso estimado** (PedidosYa todavía no lo liquidó: todo el total sería costo) no se empareja ni crea venta; queda pendiente hasta volver a importar el archivo (`sinLiquidarPeya`). Lo que no encuentra venta
  queda en `pos.peya_pendiente`, se vuelve a buscar al traer las ventas del sistema y se resuelve en el paso 1 de Ingresos (emparejar con
  una venta, o "Es una venta sólo de PedidosYa"). **Un día del sistema con cobros de PedidosYa sin su pedido no se cobra**
  (`PEYA_SIN_PEDIDO_SQL`: estado pendientes, tarea `peya` del cierre) hasta importar el archivo; si el pedido no está, "No está en el
  archivo: cobrar así" (`pos.ticket.peya_omitido`). Liquidación semanal, por acreditar y tablero siguen andando: van por procesador y
  por `tipo = 'pedidosya'`. Al 20/11 el 18 y el 19 estaban cobrados por el total de Fudo: se corrigen al importar su archivo.
  **Pedido cancelado en PedidosYa y cobrado en el sistema** (pedido de Fer, 21/11/2026: "no podemos depender del punto de venta";
  migración 20261172): la venta #2408 de CORTAFUEGO del 20/11 quedó cerrada con "Online Pedidos Ya" en Fudo y el pedido se canceló
  (por el cliente). Volver a traer el día no lo arregla aunque se anule en Fudo: **una venta ya importada no se actualiza**
  (`ON CONFLICT DO NOTHING`). En la tarea `peya` del paso 1 de Ingresos, cada venta muestra el pedido cancelado que puede ser (misma
  hora con 20 min de margen y mismo total) y **"Se canceló: anular la venta"** (o "Anular la venta…" sin pedido a la vista):
  `POST /pos/ventas/:id/anular` (finanzas, motivo obligatorio) la pasa a `anulado` con `anulada_por`, `anulada_en` y
  `anulada_motivo`, sólo si ni su cobro ni su consumo están procesados, y cobra el día. Se deshace con `DELETE` (todavía sin botón).
  Si el pedido salió y el cliente pagó de otra forma, **"Se pagó de otra forma…"** cambia el medio del pago **antes de cobrar**
  (migración 20261173; `GET /pos/ventas/pagos/:id/medios`, `POST|DELETE /pos/ventas/pagos/:id/medio`, finanzas, motivo obligatorio):
  sin plata que mover, el original queda en `medio_original_id` con `medio_cambio_motivo`, `_por` y `_en`, y el día se cobra con el
  nuevo. Ya cobrado, el cambio es el de Conciliación (con transferencia, `medio_cambio_mov_id`). Volver a traer las ventas no lo pisa.
- **Transferencia directa** (pedido de Fer, 09/11/2026; migración 20261135): una transferencia del cliente a un banco de la empresa
  (en Fudo, "Transferencia Brubank") es un **procesador sin comisión**, marca `transferencia` ("Transferencia directa"), con su
  cuenta "a acreditar" y "Deposita en" el banco: lo cobrado queda pendiente hasta que el extracto del banco lo confirma, venta por
  venta, como cualquier procesador. **Un banco recibe de varios procesadores** (BRUBANK: Fudo Pagos y TRANSFERENCIA BRUBANK
  CORTAFUEGO): el pareo uno a uno de la conciliación automática, las sugerencias y `/fin/conciliacion/acreditar` toman los cobros de
  todos los que depositan en la cuenta; los lotes, el costo real y el resumen, del **principal** (el que no es transferencia
  directa). En `porCobrar` la transferencia directa tiene costo 0. Los pedidos de **PedidosYa no entran en el pareo uno a uno** ni en las
  sugerencias (deposita varios días juntos); PEDIDOSYA CORTAFUEGO deposita en BRUBANK (09/11/2026). **Cuándo paga PedidosYa** (portal de CORTAFUEGO, 08/11/2026): liquida por semana de lunes a domingo y procesa el pago el
  viernes 12 días después del domingo (26/10 al 01/11 → 13/11, $868.629,61 = la suma exacta de nuestros netos de esa semana), con hasta
  72 h hábiles del banco. `porCobrar` lo usa como fecha (fuente `calendario`) y lo da para revisar recién 5 días después de esa fecha.
  Pendiente: confirmar el depósito contra la suma de netos de la semana cuando llegue el primero.
  **QR de Mercado Pago pagado con tarjeta** (pedido de Fer, 18/11/2026): en el QR el cliente puede pagar con una tarjeta de crédito cargada
  en la app, y Mercado Pago lo libera a plazo (en SORELLE, hasta 10 días después; el reporte de liberaciones lo trae como "QR · venta del …"
  y la conciliación lo parea contra ese día). Por eso en Mercado Pago un cobro **QR, online, crédito u "otro" (el SIN NOMBRE de Maxirest, casi siempre QR; 29/11/2026) espera 12 días** antes de pasar a
  "para revisar" (`A_PLAZO_MP`/`MARGEN_MP` en `tesoreria.js`; también la lista de cobros que no aparecen en el extracto y la alerta del
  cierre en `pos.js`); mientras tanto el tablero de tesorería lo muestra como **"Puede ser con tarjeta"** (`a_plazo`). Se habían dado
  por perdidos cobros que llegaron después: la conciliación propone un **cobro dado por perdido** ("No va a llegar") cuando entra una
  línea del mismo importe y día de venta (sugerencia `perdido`, `PERDIDO_SQL`); confirmar anula la pérdida y lo acredita en una
  transacción (`/fin/conciliacion/acreditar` con `perdido`). Los perdidos se listan plegados en Conciliación con "Volver a pendiente"
  (`deshacerResuelto`). El 18/11 se corrigieron así 6 de SORELLE ($585.600, firmados por `sistema`), del 30 y 31/10, liberados
  el 09 y 10/11. **Desde el 02/12/2026** (pedido de Fer: a los 12 días ya no se puede rastrear si se pagó con tarjeta) sólo el **crédito**
  espera 12 días solo; un QR, online u "otro" de Mercado Pago se revisa al día siguiente como cualquier cobro en el momento, y en "Cobros
  que no aparecen en el extracto" tiene **"Se pagó con tarjeta"** (`POST /fin/conciliacion/a-plazo`, `pos.ticket_pago.a_plazo_en` y
  `_por`, migración 20261189; se deshace con `DELETE …/a-plazo/:pago`): confirmado, espera hasta 12 días después de la venta.
  **Cobros por importe y fecha** (pedido de Fer, 13/11/2026: con Pago24 caído, en CORTAFUEGO se cobró por transferencia a BRUBANK lo que
  en Fudo quedó como Pago24, y algunas llegaron al banco días después). Sugerencia `otro_por_fecha` en la cuenta donde deposita: un ingreso
  sin identificar con un cobro pendiente del mismo importe exacto, de la venta hasta 7 días antes (el más cercano; cada cobro una vez), de
  los puntos de venta que cobran con algo que deposita ahí. Toma cobros de otro procesador si su cuenta ya tiene extracto pasado el día de
  la venta, y de un procesador de la cuenta (también uno ya pasado a "Transferencia Brubank") que quedó fuera de la ventana normal. Grupo
  "Cobros que coinciden por importe y fecha" con "Confirmar los N"; `/fin/conciliacion/acreditar` con `otro_procesador: 'fecha'`. Es la
  excepción: nunca automático. Si la línea dice el día de la venta ("venta del": Mercado Pago libera días después), la venta tiene que ser
  de ese día o del anterior, no medida contra la fecha de la línea (`distanciaPorFecha`; 15/11/2026: un cobro aprobado el 27/10 y liberado
  el 14/11 se proponía con una venta del 13/11). El servidor lo vuelve a controlar al confirmar.
- **Transferencias entre cuentas propias** (pedido de Fer, 10/11/2026; `transferenciasPropias` en `tesoreria.js`): en "Para resolver", una línea
  sin conciliar se propone como transferencia con una línea de otra cuenta de la **misma sociedad** (o del grupo) por el importe opuesto,
  hasta 2 días de distancia ("De una cuenta tuya - MercadoPago" en BRUBANK con "Transferencia a banco" en MERCADO PAGO CF), o, si el
  concepto dice "apartado", con la cuenta del apartado de la sociedad (sin extracto). Se confirman juntas (`POST
  /fin/conciliacion/transferencias`): `fin.transferir` con la fecha de la salida y las dos líneas conciliadas. **Préstamos de socios**
  (migración 20261139): los ingresos de BRUBANK de Fernando Mayorano, ABUNDEMIO CASH, DESARROLLOS VILARA, VILLATECNO, SEMILLAS DEL
  CAMPO y JONATHAN LEDESMA de octubre y noviembre, como ingreso en "Aportes, retiros y préstamos" (no es resultado). La deuda con cada
  socio no se lleva todavía. El de VILLATECNO del 02/11 ($2.000.000) no era un préstamo: era la parte de la Recaudación de PAGO 24 de ese día
  transferida a BRUBANK (Fer, 29/11/2026); se anuló el ingreso y la línea se concilió con la transferencia.
- **Compensación con diferencia** (pedido de Fer, 25/11/2026; migración 20261175): líneas del extracto de operaciones ajenas al negocio
  (sólo se usó la cuenta) se compensan entre sí sin movimientos; la diferencia, que sí quedó en la cuenta, es un movimiento. Las líneas del
  grupo apuntan con `compensa_a` a una **cabecera**, que se concilia con el movimiento de la diferencia (`fin.conciliacion_suma` suma la
  cabecera más las líneas que la compensan). Deshacer la cabecera libera el grupo y anula la diferencia. Todavía sin pantalla. Primer caso:
  MERCADO PAGO SORELLE, 22/11, retiro del apartado de $1.620.000 contra 5 salidas por $1.606.000; $14.000 a Otros ingresos.
- **Préstamos de socios** (decisión de Fer, 11/11/2026; migración 20261145): cuenta `PRÉSTAMOS DE SOCIOS`, de tipo nuevo `socios`, que
  no suma al disponible (los cálculos toman `tipo IN ('banco','caja')`). **Los socios le prestan a la sociedad y es ella la que paga**
  (criterio de Fer, 23/12/2026; migración 20261200): un gasto pagado con plata de los socios es una transferencia de esta cuenta a la caja
  (si no pasó por un banco, efectivo de la caja mayor; `fin.prestamo_socios_a_caja`) y el egreso de la caja, el mismo día. La base rechaza
  un ingreso o egreso suelto en esta cuenta (`movimiento_tes_socios`) y **ningún gasto se paga desde ella** (Fer): el pago a un colaborador
  y el egreso manual no la ofrecen y el servidor la rechaza; primero el préstamo (Operaciones de tesorería > Transferir) y el pago desde la
  caja. Se rehicieron así los 16 gastos que salían directo de acá desde el 01/10 ($28.131.231). La devolución es siempre a los socios,
  nunca a una sociedad de ellos: DESARROLLOS VILARA es la dueña del local y lo que se le paga es alquiler, aunque también haya prestado
  (Fer, 23/12/2026: los socios están en las dos sociedades y hay cruces). El saldo negativo es lo que se les debe; devolverles es una transferencia a esta cuenta. Por ahora es
  global, no una por socio. No se edita ni se crea desde Cuentas. Su saldo se ve en el Tablero de tesorería, vista Disponible, en
  "Todo el grupo" y en "Grupo" (grupo "Préstamos de socios", lo que se les debe); tocarla abre los movimientos. Arrancó con los saldos "a pagar" de los gastos de Fudo de CORTAFUEGO
  desde el 01/10 (13 gastos, $27.581.231, concepto `Fudo gasto #N`): en Fudo quedaron como deuda para acordarse, pero los pagaron los
  socios. Quedaron afuera los honorarios de Adrián Sandoval (Fer, 19/11/2026: eran $5.000.000 de octubre y estaban pagados, con PAGO 24 el 13/10 y el efectivo de CAJA MAYOR del 05/10; van en el rubro "Sueldos · Honorarios socios", línea Personal) y $1.287.797 de
  Pilotti que pagó BRUBANK el 04/11. Los préstamos depositados en BRUBANK son transferencias desde esta cuenta (octubre, migración
  20261167; noviembre, 20261199, Fer 23/12/2026: SEMILLAS DEL CAMPO, DESARROLLOS VILARA y dos chicos de Fernando Mayorano, $5.811.000): un
  préstamo no va como ingreso en "Aportes, retiros y préstamos", porque no sumaría a la deuda.
- **Cuentas de inversión** (Fer, 26/12/2026; migración 20261205): tipo `inversion`, al nivel de PRÉSTAMOS DE SOCIOS: no suma al
  disponible y sólo se mueve con transferencias (`fin.socios_solo_transferencias` también la cubre; el egreso manual y el pago a un
  colaborador la rechazan). Su saldo es lo invertido. **INVERSIÓN FONDO COMERCIO SORELLE** (SORELLE): el fondo de comercio; el primer pago,
  $3.500.000 a USPALLATA 3100 SRL desde PEYA WALLET el 21/12, es una transferencia a esta cuenta ("Transferencia a …" en la grilla de
  Conciliación de egresos). Se ve en Cuentas (pestaña Inversiones), en el tablero de tesorería (grupo Inversiones) y en el flujo de efectivo
  del estado de resultados, sección "De inversión" (−Δ de la cuenta).
- **Liquidación semanal de PedidosYa** (decisión de Fer, 09/11/2026, opción 2; migración 20261138, `app/liquidaciones.js`). PedidosYa
  paga lo vendido menos **dos facturas A** a la sociedad: Delivery Hero E-Commerce (CUIT 30711985766: comisión + publicidad + descuentos
  del local, menos una bonificación, y reclamos) y Pagos Ya (Delivery Hero Financial Services, 30715221159: el pago en línea), con IVA,
  percepción de IVA RG 5319 y de IIBB. El `orderDetails` trae por pedido comisión, pago en línea, descuentos y reclamos (asentados al
  cobrar), pero **no la publicidad ni las percepciones**: por eso SORELLE cobraba ~$500.000 por semana menos que lo calculado (CORTAFUEGO
  no tiene publicidad). En el paso 1 de Ingresos, dentro del bloque de PedidosYa de cada sociedad, "Liquidaciones semanales": cada semana
  terminada y cobrada se liquida subiendo los PDF de las dos facturas (pdf.js en el navegador, `/vendor/pdfjs`; el servidor lee el texto
  con `factura_pdf.js`, formato oficial de ARCA, sólo las páginas ORIGINAL) y el Total del portal. Cálculo: publicidad = lo facturado
  antes de la bonificación − lo asentado por pedido sin IVA (exacto por tienda: la tienda de cada renglón se reconoce por el pago en línea
  de la factura de Pagos Ya, que coincide al centavo); IVA = IVA de las facturas − IVA asentado + IVA de la bonificación; esperado = neto
  por pedido − publicidad − IVA − percepciones (la bonificación tiene efecto cero en lo pagado: el portal la resta de "Ventas" con su IVA
  y la devuelve). Verificado con la semana del 26/10 de SORELLE: 2.699.471,50, al centavo. **Descuentos del local no facturados** (14/11/2026): en CORTAFUEGO la factura de Delivery Hero trae sólo comisión y pago
  en línea; los descuentos financiados por el local los retiene PedidosYa sin facturarlos y salían como publicidad negativa (el
  esperado daba $117.750 de más y el depósito de $868.629,67 quedó sin conciliar). Si lo facturado no cubre lo asentado y queda más cerca de lo asentado sin los
  descuentos que con ellos, se toman como no facturados (aviso en la vista previa). Lo que va a favor del local (la compensación por
  pedidos cancelados, un costo negativo) PedidosYa lo paga sin facturarlo y no se compara con las facturas (Fer, 05/12/2026: la semana del
  16/11 de CORTAFUEGO esperó $118.100 de más, por $13.300 de compensación, y la del 23/11 $132.600; se deshicieron para liquidarlas de
  nuevo). El total del portal **no se precompleta** con lo esperado: se tipea y se compara. Si el depósito ya está en el extracto, liquidar
  corre la conciliación automática de la cuenta y lo confirma en el acto. Al confirmar: las facturas quedan
  **registradas y compensadas** (`fin.liquidacion_comprobante` + un movimiento `pago` en la cuenta corriente: sin deuda, en el libro IVA
  de la sociedad; `comprobante_pendiente` las descuenta), los costos se asientan como egresos de "a acreditar" el domingo de la semana, por
  tienda (Publicidad y marketing, IVA de comisiones, Otras retenciones, Ingresos Brutos; la diferencia con el portal, en Diferencias de
  acreditación, con motivo si pasa de $100), y los cobros forman un `fin.lote` por el total, **esperado**. Lo confirma la conciliación
  automática del banco (busca lotes de todos los procesadores que depositan en la cuenta) o, sin extracto (SANTANDER de SORELLE, sin
  acceso), "Confirmar con el portal" con la fecha de pago y lo que llegó al banco (propone lo liquidado; Fer, 08/12/2026: la semana del 16/11
  de SORELLE se liquidó por $1.606.236,45, el total del portal todavía se precompletaba con lo esperado, y llegaron $1.590.519): si difiere,
  pide el motivo, pasa al banco lo que llegó y la diferencia sale de "a acreditar" a Diferencias de acreditación (`asentarLote` con `recibido`). `asentarLote` no asienta costo para PedidosYa. "Cobrada fuera de la gestión"
  (la semana del 28/09 de SORELLE) saca lo de "a acreditar" como "No es resultado". Se deshace mientras el pago no esté conciliado. Cada semana muestra sólo cuánto paga y cuándo; el neto por pedido, la explicación y las facturas van en "Detalle" (Fer, 08/12/2026).
  **Por acreditar con la liquidación** (pedido de Fer, 10/11/2026: "esperando el banco" daba $12.671.202 en SORELLE sumando el neto
  por pedido; lo que paga es $10.602.950): un cobro en una semana liquidada vale su parte de lo que va a llegar, que es el neto por
  pedido de su sede menos los costos de la liquidación asentados en esa sede (`liquidacionesEsperadas` en `tesoreria.js`, exacto y
  prorrateado sin perder centavos), en `porCobrar` y `/por-acreditar`. El panel de Por acreditar muestra cada semana con el neto
  de los pedidos, los costos por rubro, lo que se cobra y el día de pago, y sus ventas a pedido.
  **Tocar una columna de "Cuándo entra"** (pedido de Fer, 10/11/2026) abre el panel con lo que compone ese día (o lo atrasado): por
  procesador, punto de venta y estado, lo cobrado, el costo, el neto, si es informado o estimado, y sus ventas o semanas liquidadas
  (`panelCuando` en `tesoreria.html`; cada venta del detalle de `porCobrar` trae su `neto` y su `fuente`).
  De a un nivel (pedido de Fer, 10/11/2026: todo junto era demasiado): primero cada cuenta donde deposita con su importe; al abrirla,
  procesador y punto de venta; al abrir uno, cobrado, costo y neto, y las ventas o semanas liquidadas a pedido.
  **PEYA WALLET** (Fer, 26/12/2026; migración 20261203): desde el pago del 18/12/2026, PedidosYa de SORELLE deposita en su billetera y no
  en SANTANDER. Cuenta banco PEYA WALLET (SORELLE, sede del bodegón), "Deposita en" de PEDIDOSYA SORELLE. El lote toma la cuenta del
  procesador al confirmarse. Con el primer archivo se vio que la billetera arrancó en cero el **11/12** (migración 20261204): el pago del
  11/12 y la transferencia de $150.000 a BRUBANK del 15/12 se pasaron de SANTANDER a PEYA WALLET. Funciona como un banco (paga y transfiere).
  Su archivo de movimientos (`transacciones.csv`: id, descripción, balance, Monto, fecha operación "12/21/2026, 3:14:55 PM" con el mes
  primero, nombre de contacto, source) se reconoce solo (`peyawallet` en `FORMATOS` de `conciliar.js`, con `fila` para pasar la fecha): el
  contacto va al concepto, el id de la fila es la referencia y la hora queda en `aprobada_en`.
  **Marcador "Billetera a ClauLogic"** (Fer, 26/12/2026; `marcadorWallet` en `ingresos.html`, en "Cómo traerlo" de la tarjeta de PEYA
  WALLET del paso 3): la billetera arma su CSV en el navegador con la API de Wibond (`connect-api.wibond.co/public/wibond-connect/treasury/
  account/movements?filter=Último año&page=&page_size=500`, `Authorization: Bearer <accessToken>` y `Wibond-Id: <idToken>` de Cognito en el
  localStorage; relevado con Claude in Chrome). El marcador lee los tokens en el momento, trae los movimientos, arma el CSV con las columnas
  de transacciones.csv (signo por `type`, hora de Buenos Aires; los últimos 60 días hasta ayer, con el período en el nombre para que los días
  sin movimientos queden cubiertos) y lo pasa por postMessage a `ingresos.html#peyawallet`, que lo importa y
  concilia en PEYA WALLET con el importador de siempre (`Conc.importador(...).cargar(archivos)`).
  Pendiente: el CUIT de las sociedades (vacío; las facturas dicen SORELLE 30718639820).
- **Mercado Pago por API — PENDIENTE** (03/11/2026: Fer todavía no tiene acceso a Mercado Pago Developers; por ahora CORTAFUEGO y
  SORELLE siguen con el reporte de liberaciones a mano). Cuando se retome, se prueba primero en CORTAFUEGO. API de
  reportes de liberaciones, con el Access Token de producción de una aplicación propia de la cuenta (no es de solo lectura: también
  cobra y devuelve; cifrado y nunca de vuelta al navegador): `POST|GET|PUT /v1/account/release_report/config` (columnas, una vez),
  `POST /v1/account/release_report` {begin_date, end_date} (202, asíncrono), `GET /v1/account/release_report/list`,
  `GET /v1/account/release_report/{file_name}`; también `POST|DELETE …/schedule` para que lo genere solo.
- Pendiente: modificadores de Fudo (subitems), propinas. **Importe por artículo de PedidosYa** (en CORTAFUEGO, desde el 17/11/2026, lo da Fudo): el `orderDetails.csv` trae los artículos de cada pedido con cantidad pero sin precio, así que PedidosYa entra en "lo más pedido" de su sección por unidades, no en "lo más vendido" por importe ni en el reparto por artículos; falta ver de dónde sacar el precio (otro reporte del portal o algún acceso por API).

### Colaboradores (pedido de Fer, 28/11/2026; migración 20261177)
- Primero la **visión financiera**: qué se le pagó a cada uno, para cerrar tesorería y saber el disponible. Asistencia, liquidación y lo
  demás vienen después. Esquema `rrhh`; `app/colaboradores.js` (todo bajo `/fin/colaboradores`, sólo finanzas). Área **Colaboradores** del
  menú (Fer, 28/11/2026): primero el **Tablero de colaboradores** (`colaboradores.html`, también en Tableros: cifras de pagado, fijos y
  eventuales contra el período anterior, **falta pagar a fijos** en el mes del "hasta" (salario base menos lo pagado en el mes, sólo lo positivo; Fer, 04/12/2026), activos con y sin recibo y pagos sin asignar; pagado por mes apilado fijos/eventuales, donas por
  concepto y por local del costo, ranking por colaborador (tocar uno filtra sus pagos); abajo los pagos del período y "Sin asignar"; filtros de período, local
  (Fer: con el local alcanza, sin empresa) y tipo (fijos, eventuales o los dos; Fer, 04/12/2026: `tipo=` en `/tablero` y `/pagos`), **colaborador y concepto** (Fer, 27/12/2026: ver lo pagado a cada persona; `colaborador=` y `concepto=`, con "Ver su ficha"), sin "7 días" y siempre abriendo en Este mes; orden: período arriba, cifras, donas por concepto y por local, pagado por mes, los filtros de local, tipo, colaborador y concepto, y el detalle por colaborador y los pagos; `GET /fin/colaboradores/tablero`; "Registrar pago" acá, `#pagar/<id>` lo abre con el colaborador) y después **Colaboradores**
  (`legajos.html`, los datos maestros: arriba cifras que filtran (las del tipo elegido quedan marcadas, se vuelve a tocar para quitarlo y
  hay un chip "Sólo fijos ×" junto a los filtros; Fer, 04/12/2026), colaboradores, fijos, eventuales, **masa salarial** (la suma del salario base de
  los fijos, avisando cuántos no lo tienen) y lo **pagado a fijos** y **a eventuales** en el mes elegido (por fecha de pago); filtros por local, rol, con o sin recibo, "ficha incompleta" e inactivos; columnas nombre, rol, tipo,
  local, salario base, **lo pagado en el mes** que se elige y **lo que falta pagar** (Fer, 04/12/2026: salario base de un fijo menos lo pagado
  en el mes en **sueldo, adelantos y presentismo** (Fer, 22/12/2026 y 27/12/2026: SAC, horas extra y lo demás se ven pero no bajan el saldo; `CONTRA_SUELDO`); sin columnas de local ni de rol (el rol sigue en los filtros) y lo pagado abierto en "Sueldo, adelanto y presentismo" y "Extras, SAC y otros" (Fer, 27/12/2026); se ordena por cualquier columna tocando el encabezado (se recuerda, `legajos-orden`); tocar el nombre abre la ficha y tocar lo pagado o lo que falta abre un panel lateral con los pagos del mes elegido (cifras contra el salario base y cada pago; Fer, 27/12/2026); "de más" si se pasó; los eventuales no tienen; el total, en la cifra de pagado a fijos) ("Pagado en"; `GET /fin/colaboradores?desde=&hasta=`, por la fecha de pago), con "Pagar" en cada fila; y la **ficha** `#c/<id>`, `#nuevo`). La ficha (migración
  20261180): rol (`puesto`, de una lista fija controlada en la base, migración 20261181: Supervisor, Cajero, Camarero, Jefe de Cocina, Cocinero,
  Ayudante de Cocina, Ayudante de Salón y, desde la 20261182, Bachero), tipo y modalidad, **con recibo de sueldo** (`con_recibo`), salario base (`importe_ref`), categoría del convenio,
  empresa (`sociedad_id`, para fijos y eventuales; sin elegir, la del local) y local, ingreso y egreso; DNI, CUIL, nacimiento, teléfono,
  domicilio, localidad, email y contacto de emergencia; banco, titular, CBU y alias; notas y activo; y la pestaña Pagos. La **empresa** de un
  colaborador es la de su ficha o la de su local (los del centro: "Grupo").
- `rrhh.colaborador`: nombre (único entre los activos), CUIL validado, **tipo fijo** (con recibo de sueldo; la sociedad que lo emplea) o
  **eventual** (cobra por semana o por jornal), local donde trabaja (`sede_id`, CF CENTRAL si es del centro), puesto, ingreso y egreso,
  importe de referencia (sueldo mensual, o lo de una semana o un jornal), CBU y alias. No se borra: se desactiva.
- `rrhh.pago` (clave = el movimiento): de quién y de qué es un **egreso de tesorería** (caja, banco o préstamos de socios): concepto (fijo:
  sueldo, presentismo, adelanto, horas extra, SAC, vacaciones, liquidación final, otro; eventual: semana, jornal, presentismo, horas extra, adelanto, otro), período
  (mes, semana o día), jornadas y detalle. La plata y el rubro siguen en `fin.movimiento_tes` y `fin.clasificacion`: atar un pago pone el
  **rubro del concepto** (por clave: `sueldos`, `eventuales`, `sac_vacaciones`, `indemnizaciones`; un eventual va siempre a eventuales) y
  el **local del colaborador** (se puede cambiar en el pago). Decisiones de Fer: el **adelanto es costo el día que se paga**, en el rubro
  del sueldo (descontarlo del sueldo es de la liquidación); el costo va al local del colaborador.
- **Registrar pago** (Fer, 28/11/2026; el diálogo es `pago-colaborador.js`, `PagoColab`, compartido por el tablero, la lista y la ficha; desde la
  lista arranca en el mes elegido): primero el colaborador y una tarjeta con lo que cobra (salario base por mes, semana o jornal), lo
  pagado en el período (cada pago y su concepto) y, si es fijo, lo que resta contra el salario base (sólo sueldo, adelantos y presentismo), que se propone como importe del sueldo;
  después concepto, importe y "Cómo se pagó" (efectivo de una caja, transferencia de un banco o lo pagaron los socios; sin el efectivo de los locales, Fer, 04/12/2026). A un fijo todo se le
  imputa a un mes (también adelantos y horas extra), salvo la liquidación final; a un eventual, la semana o el día. **Lo pagado se cuenta por la fecha de pago**
  (decisión de Fer, 28/11/2026: por ahora el criterio del gasto es la fecha de pago; el período que paga se guarda en cada pago por si cambia):
  la tarjeta muestra lo pagado en el mes de la fecha de pago, la lista "Pagado en" igual, y el tablero ya iba por fecha.
- Tres entradas: **Registrar pago** (crea el egreso en la cuenta elegida, casi siempre efectivo; `POST /fin/colaboradores/pagos`),
  **Sin asignar** (lo clasificado en esos rubros **desde el 01/11/2026** sin colaborador, octubre está cerrado: se propone el colaborador por
  el nombre del concepto, en Fudo sacando las palabras de relleno de la descripción, y "Nuevo: …" lo crea al asignar;
  `GET /fin/colaboradores/sin-asignar`, `POST /fin/colaboradores/asignar`, una transacción por pago) y `POST /fin/colaboradores/vincular`
  para un egreso cualquiera. Un pago se **desasigna** (el egreso queda) o se **anula** si no está conciliado con el extracto
  (`DELETE /fin/colaboradores/pagos/:mov` con `anular`). Pestañas: Colaboradores (con su ficha y sus pagos), Pagos del mes por concepto y
  Sin asignar. Al 28/11 había 33 pagos sin asignar desde el 01/11 ($12,7 M; una primera asignación equivocada se deshizo con la migración 20261178, que volvió cada egreso a su rubro y local) y siguen sin cargar los 23 pagos de personal de Fudo
  del 10 al 24/11 ($5.197.000; ver la memoria del módulo).
- Pendiente: que la grilla de Proceso de egresos ofrezca el colaborador al registrar una línea de sueldo (hoy se registra con el rubro y se
  asigna en Sin asignar); asistencia, liquidación (descontar adelantos), recibos.

### Estado de resultados por filial (pedido de Fer, 28/10/2026; migración 20261113)
- `resultados.html` (Inicio, sólo finanzas) y `app/resultados.js`. **No se guarda: se deriva** de la vista `fin.resultado` (una
  fila por hecho: sede, día devengado, rubro, importe con signo). A futuro se consolida en la central; **por ahora todo es de la
  filial** (decisión de Fer). Líneas: Ventas, Costo de mercadería vendida, Margen bruto, Costos de cobro, Impuestos, Gastos
  bancarios, Gastos operativos, Diferencias, Otros, Resultado. Comparado con el mismo tramo del mes anterior. Períodos (Fer, 26/12/2026): **este mes** (por defecto; sólo el mes en curso), **mes anterior** (el anterior y el en curso, con el total de los dos), **este trimestre**, este año y **Meses** (de un mes a otro, sin días; el mes en curso llega hasta hoy). Lo que arranca el 1 de enero y dura más de un mes se compara con el mismo tramo del año anterior; varios meses, con los mismos meses inmediatamente antes (un trimestre contra el anterior). Las columnas van de lo más viejo a lo más nuevo, cada importe con su % de las ventas de esa columna: con más de un mes, **una columna por mes y el total** (este año, **por trimestre**, desde el primero con datos) (un pedido a `/fin/resultados` por mes); con uno, sólo ese mes. Ventas se abre
  **por tipo de venta** con la cantidad (pedido de Fer, 28/10/2026; `ventas_por_tipo`), con los nombres de Fudo: Salón,
  Mostrador (lo que se guarda "para llevar") y Delivery.
- Decisiones de Fer: **devengado** (la venta y sus costos de cobro, en el día de la venta; lo demás, en el día del movimiento);
  **ventas por el total, con IVA** (el IVA se ve después, en la central); el IVA de las comisiones, el impuesto a los débitos y
  créditos y las retenciones **restan como gasto**; **Ingresos Brutos = lo retenido (SIRCREB) + lo pagado por VEP**, que sale
  del extracto y se clasifica al aparecer.
- De dónde sale cada cosa: ventas = lo vendido de cada día (como la jornada); costo de mercadería = el consumo teórico del kardex
  (en 0 hasta vincular artículos con platos); cargos de la conciliación por su tipo de gasto (`fin.rubro_de`: SIRCREB/IIBB a
  Ingresos Brutos); costo de un lote, exacto por cobro (bruto − neto) en el día y la filial de cada venta; acreditación con
  diferencia, diferencia de cobro de un día, faltante o sobrante de efectivo y arqueo, a Diferencias. El saldo de apertura de un
  extracto no es resultado.
- **Filial** de un hecho: la de la venta a la que está atado; si no, la clasificada, o la de la **cuenta** (`fin.cuenta.sede_id`,
  ahora para cualquier cuenta, "Filial" en Cajas y bancos). La migración asignó a CORTAFUEGO las cuentas de sus procesadores.
- **Rubros** (`fin.rubro`, cada uno en una línea; los del sistema tienen `clave` y no cambian de línea; "No es resultado" para
  aportes, retiros y préstamos). **Clasificación** aparte del libro mayor (`fin.clasificacion`: rubro y filial de un movimiento):
  clasificar no mueve plata y se corrige sin anular. Lo que no tiene rubro no suma y se muestra "sin clasificar" para resolverlo
  desde el estado (el detalle de cada rubro permite reclasificar).
- **Reglas** (`fin.regla`: cuenta o cualquiera, ingreso o egreso, "el concepto contiene", rubro y filial opcional; sin acentos ni
  mayúsculas, gana la más larga). La conciliación automática las aplica al final, **en cualquier cuenta** (un banco que no es de un
  procesador sólo pasa por las reglas; importar siempre concilia): asienta el movimiento, lo clasifica y lo concilia. En la
  conciliación manual, "Registrar movimiento" pide rubro y ofrece "Aplicar a las próximas que digan…" (crea la regla y la aplica a
  lo pendiente). Deshacer una línea anula también lo que asentó una regla. Pantalla `rubros.html` (Configuración, "Rubros y reglas"). **Rendimientos de Mercado Pago** (09/11/2026, migración 20261136): "Rendimiento dinero en cuenta" (intereses por el saldo)
  va al rubro del sistema **Otros ingresos financieros** (línea Otros) por una regla para cualquier cuenta.
- **Rubros de egresos** (decisiones de Fer, 10/11/2026; migración 20261141), con la práctica de gastronomía (separar el prime cost
  de la locación y la estructura). Líneas del estado: Ventas, Costo de mercadería (el consumo del sistema y **Compras de mercadería**,
  que se clasifica a mano y es sólo para reconstruir la historia: sin facturas ni consumo, el costo se aproxima por lo pagado), Margen
  bruto, **Personal** (sueldos, cargas sociales F.931, sindicato y obra social, ART, SAC y vacaciones, eventuales, indemnizaciones,
  comida y uniformes), Costos de cobro, **Locación** (alquiler, expensas, luz, gas, agua, tasas municipales), Gastos operativos
  (descartables, limpieza, vajilla, lavandería, mantenimiento, plagas, combustible, fletes), **Comercialización** (publicidad, música),
  **Administración** (honorarios, sistemas, internet y telefonía, seguros, seguridad, librería), Impuestos, Gastos bancarios →
  **Resultado operativo**; después **Inversiones** (equipamiento, obras, mobiliario: imputadas al mes, sin amortizar), Diferencias y
  Otros → Resultado. Arriba, el **prime cost** (mercadería + personal, lo usual es 55 a 65% de las ventas). No es resultado suma Pagos a
  proveedores, Transferencias propias y Anticipos al personal. Los rubros se agregan y renombran en Rubros y reglas. Rubros y reglas los lista **agrupados por línea**, en el orden del estado, con "Del centro" y cuántas veces se usó. Un rubro nuevo de mercadería (desde ahí, egresos o conciliación) se llama "Mercadería · <qué>" (lo agrega el servidor; no se admite un nombre repetido sin contar acentos ni mayúsculas) y nace **del centro**, con un tilde para destildarlo; marcar un rubro como del centro lleva lo ya clasificado a la central y les saca la filial a sus reglas (al revés no se deshace solo). Las categorías de productos (Catálogo) son otra cosa: ordenan el stock.
  **Subcategorías de mercadería** (migración 20261142): rubros "Mercadería · Carnes / Aves / Pescados y mariscos / Fiambres y embutidos /
  Lácteos, quesos y huevos / Frutas y verduras / Almacén / Aceites y grasas / Panadería y pastelería / Congelados / Café e infusiones /
  Bebidas sin alcohol / Bebidas con alcohol / Helados" (Helados y "Envíos de delivery" en Comercialización, migración 20261144) y "Mercadería varios" (ex Compras de mercadería, para mayoristas); las mismas categorías
  en Productos, así el costo del consumo se abre igual que la historia.
- **Catálogo y estado de resultados unificados** (decisión de Fer, 17/11/2026, migración 20261155: "no podemos reclasificar a mano para
  siempre"). **Cada categoría de productos ES un rubro** (`logic.categoria.rubro_id`, único): "Carnes" ↔ "Mercadería · Carnes". Crear,
  renombrar o desactivar una hace lo mismo con la otra (triggers `categoria_rubro_alta`, `categoria_rubro_sync`, `rubro_categoria_sync`):
  una categoría nueva toma o crea su "Mercadería · <nombre>" (del centro) y un rubro "Mercadería · X" nuevo crea la categoría X. Los
  insumos del centro que no son mercadería (Descartables y packaging, Limpieza, Vajilla y utensilios) también son categorías y su rubro
  sigue en Gastos operativos. **Elaborados** (ex SANDWICHS) es la única categoría sin rubro (`elaborados`): se producen, su costo sale de
  los ingredientes. "Mercadería varios" (compras sin detalle) no es categoría. En Categorías se ve y se cambia el rubro de cada una.
  El renglón de un comprobante sin producto lleva su **rubro** (`fin.comprobante_item.rubro_id`, columna "Rubro" en Facturas); con
  producto, el de su categoría. **El pago de un comprobante se reparte solo** (`fin.reparto_pago`, derivado): un movimiento de una orden
  de pago (`pago`, `debito_cheque`) o un egreso vinculado (`fin.pago_previo`) sin clasificación manual se abre en `fin.resultado` entre
  los rubros de los renglones que paga, en proporción a sus importes (notas de crédito en negativo), exacto al centavo; lo del centro va a
  la sede central. Clasificarlo a mano lo lleva entero a un rubro (ahora también los pagos). **Los pagos con orden de pago entran al
  estado de resultados** (antes no entraban; no había ninguno). Costo por lo pagado, en el día del pago, como los egresos. Cuando haya
  recetas, el costo de la mercadería debería salir del consumo (por la misma categoría → rubro) y no del pago: hay que decidirlo entonces
  para no contarlo dos veces.
  **Desde el 23/12/2026, el costo va por la fecha de la factura** (decisión de Fer: las deudas son genuinas y del período; migración
  20261202): cada comprobante registrado entra en `fin.resultado` con origen `comprobante` (y `comprobante_id`) en su fecha, por el total
  repartido entre los rubros de sus renglones (o el de uno sin detalle), en la central si el rubro es del centro y si no en su sociedad (se
  reparte entre sus stores). **Los pagos con orden de pago ya no entran** (lo pagado a cuenta es anticipo). Un egreso vinculado por
  `fin.pago_previo` sigue entrando por el egreso, con su rubro y su local, y la factura cuenta sólo lo que esos egresos no cubren. Las
  facturas de la liquidación de PedidosYa quedan afuera (sus costos van contra "a acreditar"). Cambia el resultado, no la caja: del 01/10 al
  23/12 pasó de −$5,3 M a −$41,4 M ($33,4 M de deuda pendiente y $2,7 M que estaban sin clasificar). El rubro de una factura se cambia en
  la factura (el detalle del estado la enlaza).
- **Comercios dentro de un local** (pedido de Fer, 07/11/2026; migración 20261126). SORELLE BODEGON Y SUSHI es un punto de venta (un
  Maxirest, una caja, una cuenta de Mercado Pago) con dos comercios que se miran por separado: **Wera Sushi** y **Lo de Titi Bodegón**
  (`org.comercio`: rubros propios del sistema de venta y tiendas de PedidosYa; se configuran en la ficha de la sede). Maxirest no dice de
  qué carta es cada comprobante (mismos mozos y mesas, y una mesa pide de las dos), así que **se reparte por día**: al traer las ventas
  se guarda el informe de artículos del día con su rubro (`pos.articulo_dia`, `maxirest.articulos`), y el peso de un comercio en un día
  es lo vendido de sus rubros propios sobre lo propio de todos (`pos.comercio_peso_dia`): los rubros compartidos (bebidas, postres,
  guarniciones) quedan en proporción (decisión de Fer). PedidosYa va pedido por pedido por su tienda (`pos.ticket.tienda`; los
  importados antes la reciben al volver a importar el archivo). `fin.resultado_comercio` reparte cada hecho de `fin.resultado`: el
  comercio elegido al clasificar (`fin.clasificacion.comercio_id`), la tienda de la venta atada, los costos de PedidosYa de un cobro
  por lo que costó cada pedido, el peso del día de su sistema de venta, y si no, **prorrateado por las ventas del mes** (decisión de
  Fer). Lo financiero (caja, cuentas, rendición, conciliación) sigue siendo del local. En el estado de resultados, con la filial elegida
  aparece el combo de comercio (y "Sin repartir"); en el tablero de ventas, "Por comercio" (estimado), y con todos los locales el ranking "Por local" muestra un local con comercios abierto en ellos. La cafetería es otra sede.
  **En la ficha de la sede** (07/11/2026: con casillas por comercio no se veía si un rubro quedaba en dos o en ninguno): cada rubro del
  sistema de venta es un renglón que va a un comercio o queda "Compartido", con sus artículos de 90 días a pedido, lo mismo cada tienda
  de PedidosYa, y arriba cuánto de lo vendido termina en cada comercio con lo elegido. Se guarda todo junto
  (`PUT /sedes/:id/comercios/asignacion`, en una transacción). Comercios, artículos y medios de cobro van en bloques plegables con su
  estado en el título (los medios se abren solos si falta asignar alguno).
  Pendiente (Fer, más adelante): que en Maxirest los rubros compartidos se separen por comercio, para no prorratear.
- **Del resultado a la caja = flujo de efectivo por el método indirecto, mes por mes** (Fer, 23/12/2026: que cualquier pérdida o
  ganancia quede atada a lo financiero): se carga sola con el período, una columna por mes y el total (`puente?por_mes=1`, una sola pasada
  agrupada por mes). Ordena los renglones en De las operaciones (resultado, lo que no mueve plata, facturas sin pagar, ventas sin cobro,
  cobros por acreditar = −Δ de las cuentas "a acreditar", devengado en otro período, sin clasificar), De financiamiento (préstamos de
  socios = −Δ de su cuenta, otros que no son resultado) y Otros (apertura, transferencias, anulaciones, sin explicar) hasta la **variación
  de los fondos** (bancos, cajas, efectivo de los locales, cartera). Arriba dice si cuadra en todos los meses (`cuadra` = la suma cierra y
  "sin explicar" da cero) o en cuáles no. Al 23/12 cuadra en octubre, noviembre y diciembre.
- **Del resultado a la caja** (pedido de Fer, 19/11/2026; `GET /fin/resultados/puente?desde=&hasta=`, sección al pie del estado de resultados,
  se pide con "Ver"): parte del resultado del período y llega a la variación de **todas** las cuentas (bancos, cajas, efectivo de los locales,
  por acreditar, préstamos de socios, cartera), del grupo consolidado (por sociedad aparecerían las transferencias entre sociedades). Cada
  movimiento del período cae en un solo renglón: cobro de ventas (contra lo vendido), atado a hechos de `fin.resultado` (por la fecha del
  movimiento: resultado, "no es resultado" o sin clasificar), transferencia (lo que no cierra en el período, descontadas las diferencias de
  acreditación), saldo de apertura u otro tipo; del lado del resultado, lo que no mueve plata (consumo, ajustes) y lo devengado en otra fecha
  (costos de cobro el día de la venta). "Sin explicar" = movimientos cuyo importe no coincide con lo que llevan al resultado (tiene que dar
  cero) y `cuadra` controla que resultado + renglones = variación. El stock no entra; desde el 23/12/2026 el renglón "proveedores" es lo
  pagado con órdenes de pago menos lo facturado en el período (las facturas van al resultado por su fecha). Octubre: resultado −$3.098.582, aportes $856.295, costos de cobro de octubre acreditados en noviembre
  $360.255, una venta del 30/10 cobrada en dos partes (la segunda el 01/11) −$34.500 → variación −$1.916.531.
- **Detalle de un rubro** (pedido de Fer, 15/11/2026): primero lo simple, fecha, proveedor (el de la factura que pagó el movimiento o el de su orden de pago; si no hay, el concepto) e importe. Tocar un renglón abre su detalle y la reclasificación; "Ver el detalle completo y reclasificar" los muestra todos así (se recuerda, `localStorage['resultados-detalle']`). "Sin clasificar" abre siempre el completo. El rubro, al reclasificar, es una lista con búsqueda (también al registrar una línea en Conciliación y en las reglas).
- **Ajustes de resultado sin plata** (pedido de Fer, 18/11/2026; migración 20261158): `fin.ajuste_resultado` (local, día, rubro, importe con
  signo, concepto; inmutable) entra en `fin.resultado` con origen `ajuste` y no mueve ninguna cuenta. Lo usa **septiembre**: las ventas de
  antes del 01/10 están cargadas y sus gastos no, así que el año mostraba septiembre como ganancia. Rubro del sistema "Gastos anteriores al
  sistema (sin detalle)" (`previo_sistema`, Gastos operativos). Al 30/09, repartido como pidió Fer (migración 20261159): lo vendido de cada
  local a "Mercadería varios" (costo de mercadería) y la pérdida de CORTAFUEGO, $16.866.602, que cubrió un aporte de los socios (gastado
  antes del 01/10, ya fuera de los saldos iniciales), a `previo_sistema`; SORELLE arranca el 01/10 en cero. Septiembre da −$16.866.602
  (con un costo de mercadería del 100% de lo vendido: para el food cost o el prime cost, mirar desde el 01/10). Se corrige asentando otro ajuste, sin pantalla por ahora. **Deuda con los socios al 01/10** (Fer, 19/11/2026; migración 20261160, por única vez): la pérdida de CORTAFUEGO dejó de ser un ajuste
  sin plata y es un egreso de PRÉSTAMOS DE SOCIOS del 30/09 (rubro `previo_sistema`, CORTAFUEGO PARRILLA), y los saldos de apertura de
  BRUBANK, MERCADO PAGO CF y PAGO 24 son transferencias desde PRÉSTAMOS DE SOCIOS (mismo concepto de apertura, fuera del flujo y de lo
  pendiente de conciliar). PRÉSTAMOS DE SOCIOS arranca el 01/10 en −$19.706.719,08. MERCADO PAGO SORELLE, igual (migraciones 20261161 a 20261163): su apertura
  ($2.396.438,25) es una transferencia desde PRÉSTAMOS DE SOCIOS, y también los 54 ingresos que estaban "no se tienen en cuenta" (cobros de
  ventas de septiembre, ingresos anteriores al 04/10: $4.570.000), la reserva al apartado del 13/10 y lo que volvió del apartado (el
  apartado quedó en cero) y los 11 egresos de octubre que no se identificaron. Con eso la cuenta cierra al centavo con Mercado Pago al
  18/11, salvo las líneas de noviembre sin registrar. PedidosYa SORELLE en SANTANDER (migración 20261164): la semana del 28/09
  ya no es "fuera de la gestión" (también se depositó) y los pagos del 16/10, 23/10 y 30/10 están confirmados; SANTANDER al 31/10 da
  $7.972.853,47 (sin extracto: no tiene salidas registradas). Noviembre, sin confirmar. Cierre de octubre (migraciones 20261165 a 20261168, Fer 19/11/2026): SANTANDER al 31/10, las cajas
  en negativo, los préstamos depositados en BRUBANK en octubre (antes "Aportes") y la parte de la recaudación de Pago24 del 05/10 que no
  llegó a BRUBANK, todo contra PRÉSTAMOS DE SOCIOS. Saldo real con los socios al 31/10: $27.013.155 (Fer); la diferencia salió del gasto sin detalle de
  septiembre, que bajó a $2.664.241,28 (migración 20261170): septiembre de CORTAFUEGO da −$2.664.241,28 y la deuda con los socios al
  30/09 $7.900.796,61 (ese gasto más los saldos de apertura de los bancos de CORTAFUEGO y de MERCADO PAGO SORELLE; el comentario de la
  migración dice $5.504.358,36 porque no cuenta los saldos de apertura). Al 31/10 las cuentas = resultado acumulado + $325.755 de diferencias de fecha (costos de cobro de octubre
  descontados en noviembre). Noviembre, sin tocar.
- Siguen: el costo de mercadería cuando estén los platos; consolidado y gastos de la central.

### Tablero (fase 5, 21/10/2026)
- **No guarda nada**: `logic.kardex` abre cada movimiento en una fila por punta (sede, signo, costo) y
  `logic.kardex_concepto` le pone para qué sirvió: teórico (ventas del POS), pérdida (merma, vencimiento),
  diferencia (ajustes de conteo y sobrantes de remito), consumo interno, venta manual, producción, compra,
  transferencia (remito entre sedes) e interno. Las anulaciones se cancelan solas al sumar.
- **Valorización**: al costo del lote; lo que no tiene lote, al costo vigente de hoy (aproximación, avisada
  en pantalla). Lo que no tiene costo no suma y se cuenta aparte.
- **Food cost** sobre ventas netas: las ventas del POS se toman con IVA incluido (21% por defecto, se
  cambia en la pantalla). Real = teórico + pérdida + diferencia + consumo interno + venta manual. Por
  producto, dónde está el desvío; por plato, costo de la porción con costo vigente, food cost y margen.
- **Flujo de caja** (sólo finanzas): entradas y salidas por semana desde `fin.movimiento_tes` (sin
  transferencias ni depósitos de cheques, que no son flujo) y saldo proyectado a 8 semanas: disponible
  (bancos + cajas) menos lo vencido, menos facturas por vencimiento y cheques propios por fecha de pago,
  más cheques de terceros en cartera, más lo que falta acreditar de los procesadores por el neto en la semana en que se espera
  (`porCobrar`). No proyecta ventas futuras.
- Lo ve el encargado (sus sedes), finanzas y el administrador (todas). `app/tablero.js`, `tablero.html`.
- **Mismo estilo que Ventas** (pedido de Fer, 25/10/2026), con `graficos.js`: período en botones (este mes, mes
  anterior, 7 días, fechas), sede e IVA arriba, y dos pestañas (**Food cost** y **Flujo de caja**, ésta sólo
  finanzas; se recuerda la última). Cifras con variación contra el período anterior de la misma duración (se
  pide `operativo` dos veces; en costos, subir es malo, y el food cost varía en puntos); food cost por local en
  barra con el teórico como marca (`Graf.referencia`; "alto" si el real pasa al teórico por más de 3 puntos;
  tocar un local abre sus productos); dona de la composición del consumo real (tocar una parte ordena los
  productos por ese concepto); productos con desvío y platos (food cost, "alto" sobre 35%) en barras, cada uno
  con su tabla en "Ver como tabla". Caja: entradas y salidas por semana (`Graf.columnasSeries`) y saldo
  proyectado en área (admite negativos y avisa la semana en que baja de cero). Sin cambios en la API.
- **Pendiente de definir con Fer cuando avancen las pruebas** (21/10/2026): verificar Fudo con una cuenta
  real; confirmar la valorización de los no perecederos a costo vigente; confirmar el IVA 21% incluido
  por defecto en las ventas del POS; probar usuarios y permisos por rol (después del circuito básico).

### Lo que hay y lo que falta
Hay: panel, stock y conteos, movimientos (histórico, egresos, traslados, anulación), compras con
recepción y decisión de costo, recetas, producción con FEFO, trazabilidad por lote, frío,
productos (SKU y GTIN), etiquetas A4 con QR Digital Link y EAN-13, almacenes, proveedores y unidades,
login con roles por sede, PIN en tablet de cocina, Mi cuenta y administración de usuarios,
sedes, notas de pedido, remitos internos y unidades productivas, comprobantes de proveedor,
cuenta corriente, libro IVA compras, órdenes de pago, tesorería, cheques, conciliación bancaria,
platos de carta, integración con POS (Fudo por API, archivo para cualquiera), consumo teórico y tablero
(food cost, teórico contra real, rentabilidad por plato, flujo de caja).
Lectura de códigos con lector USB/Bluetooth o cámara en productos, compras, conteos y egresos. API en `app/*.js` (helpers comunes en `app/util.js`); pantallas
en `app/public/` con estilos y helpers compartidos en `comun.css` y `comun.js`.

### Sistema de diseño (rediseño aprobado por Fer el 14/11/2026; en producción desde ese día, sigue en `main`)
Fer pidió una interfaz más profesional, con tableros donde manden los gráficos y procesos lo más gráficos posible. Eligió, sobre
maquetas (lienzo https://claude.ai/artifact/V5zvEX1kEEXfxGCw1LYXhw, página "Propuesta"): identidad oscura con un solo acento, menú
lateral, inicio por procesos, y **dona** como forma por defecto para repartir un total. **La referencia viva es `estilo.html`**
(cada componente con su clase y cuándo se usa): una pantalla nueva se arma con lo que hay ahí; si falta algo, se agrega primero a
la guía y a `comun.css`, no a la pantalla.
- **Colores por rol, nunca por valor** (`comun.css`): `--prim`/`--prim-fg` es el relleno de la acción principal (una por pantalla
  o tarjeta, `button.prim`) va **sin relleno**: borde y texto en el acento (amarillo suave `#E8C75A` en oscuro, ocre `#6F4E00` en claro) y, al pasar, un fondo suave del mismo tono (`--prim-bg`). Fer, 15/11/2026, opción B, después de probar gris claro (frío), petróleo y arena (Fer, 14/11/2026: los botones amarillos eran demasiado
  fuertes; quiere moderno y minimalista). El amarillo (`--marca`) queda sólo en marcas chicas: el logo, la pantalla actual del menú
  y el paso actual de un asistente. `--acento` es el color de enlaces, foco y bordes elegidos (amarillo suave en oscuro, ocre en
  claro). `--ok`, `--aviso`, `--mal`, `--info` (con su `-bg`) son estados y van siempre con texto o signo. No usar `--acento` ni
  `--marca` como relleno de botones ni para decir "bien" (para eso `--ok`). Lo elegido (período, pestaña) va con `--sel`.
- **Dos temas**: sigue al dispositivo; el usuario lo fija en Mi cuenta (`fijarTema`, `localStorage.tema`; `tema.js` en el `<head>`
  de cada pantalla pone `data-tema` antes de pintar). Todo estilo nuevo tiene que verse en los dos: sólo variables.
- **Tipografía** IBM Plex Sans variable servida desde el paquete (`/vendor/plex`): títulos y cifras angostos (`font-stretch` 78-80%,
  peso 600), texto normal, números tabulares. Radios: `--r` (8 px) en tarjetas, `--r-ctl` (6 px) en controles.
- **Menú** (`FIJOS` y `GRUPOS` en `comun.js`; por área desde el 23/11/2026, Fer): todas las áreas desplegables, de a una abierta; cada área arranca por su tablero, que también está en Tableros (Fer, 24/11/2026): **Tableros** (Inicio, Ventas,
  Tesorería, Food cost y caja, Estado de resultados), **Finanzas** (entre Tableros y Ventas desde el 29/11/2026), **Ventas** (Proceso de ingresos, Ventas importadas),
  **Abastecimiento** (Tablero de compras, Proceso de abastecimiento, Pagos sin factura, Comprobantes sin detalle), **Finanzas** (Tablero de tesorería, **Proveedores** (desde el 02/12/2026, Fer; con Facturas, Órdenes de pago y Cuenta corriente entre las ocultas), Cuentas por pagar, Conciliación de egresos, Operaciones de tesorería,
  Conciliación, Cheques, Exportaciones para el contador), **Producción**
  (stock, pedidos, remitos, recetas, producción, platos, frío, trazabilidad, etiquetas) y **Configuración** (el catálogo primero); abrir una cierra las otras. Cada
  área arranca por su proceso. Ya no hay "Procesos" ni "Registros"; la hoja "Procesos" del celular sale de `PROCESOS`. "Buscar o ir a…" (Ctrl+K, `buscarPantalla`)
  encuentra cualquier pantalla del menú. **En el celular** (Fer no encontraba los tableros): quien tiene finanzas o gestiona una
  sede ve en la barra inferior Inicio, Tableros, Escanear, Procesos y Más (Tableros y Procesos abren una hoja con sus pantallas);
  el resto conserva Inicio, Stock, Escanear, Productos y Más. "Más" muestra todo el menú sin nada plegado.
- **Inicio** (`index.html`, antes "Panel"; rehecho a pedido de Fer, 15/11/2026: es la primera pantalla de la jornada): al centro, la
  **jornada** (`ol.jornada`), lo que falta para quedar al día en orden: 1 **ventas de ayer**, una fila por punto de venta (PedidosYa
  incluido) con el sistema y cómo se trae (automática, a mano, por archivo), si se trajo sola y a qué hora, hasta qué día está y si sus
  cobros quedaron procesados; "Traer ahora" corre `POST /pos/integraciones/:id/correr` desde ahí (y "Traer las N que faltan"), "Importar"
  lleva al paso 1 de Ingresos; 2 efectivo a rendir; 3 extractos; 4 conciliación de cobros; 5 egresos para clasificar; 6 compras y almacén
  (las antiguas tarjetas de "Para resolver"). Mismo criterio que la barra de pasos de Ingresos (`/pos/cierre?dias=14` y
  `/fin/procesadores/resumen`). Todas las etapas van **cerradas** y se abren tocando la cabecera (se recuerda cuáles en el navegador,
  `localStorage['inicio-abiertas']`); la que sigue va resaltada ("Seguí por acá"). Cada etapa muestra **todos** sus elementos (puntos de
  venta, cuentas, temas) como **círculos conectados** en vertical, con check verde lo que está al día, y cerrada los mismos círculos en
  chico en la cabecera (`.et-mini`). Arriba, la barra de avance y los **accesos directos** (Necesito comprar, Llegó mercadería, Cargar
  factura, Proceso de ingresos, Clasificar egresos, Operaciones de tesorería, según permisos): Inicio es el panel operativo (Fer). Los **indicadores del mes hasta ayer** van en la
  columna del costado (debajo en el celular). Sin finanzas, sólo la etapa de compras y almacén.
- **Jerarquía y sin repetir** (Fer, 02/12/2026, sobre el panel de por acreditar: "todo con el mismo tono, datos duplicados, lo importante
  y el detalle al mismo nivel"): lo importante arriba y grande, títulos que se distinguen (tamaño, peso, color de estado), el detalle en
  gris y a pedido, las explicaciones detrás de un "?", y nunca el mismo dato dos veces. Se mira la captura antes de desplegar
  (`VER_JS` en `ver_pantallas.py` corre un JavaScript en la página para abrir un panel con datos de ejemplo).
- **Cuatro moldes de pantalla**: tablero (cifras, gráficos, detalle en panel lateral), proceso (etapas, lo que hay para resolver y
  su acción), registro (cifras, filtros por estado, lista y ficha) y configuración.
- **Componentes de proceso** (`comun.css`): `.proc` + `.vias` + `.est` (línea con estaciones, para Inicio), `ol.pasos`
  (pasos de un asistente en flecha, con su cifra; lo usan Ingresos y Abastecimiento), `.dias-fila` + `.dia` (estado de cada día de cada local), `.franja` + `.k` (cifras).
- **Lista con búsqueda** (`comboBuscable(select)`): el select queda oculto y sigue siendo el dato (`value` y "change"), las opciones especiales ("+ Agregar…") siempre al final; una opción con `data-buscar` también se encuentra por ese texto (en `opcionesProveedor`, la razón social y el CUIT, que se muestran en gris si la coincidencia fue por ahí; Fer, 09/12/2026). **Automática en toda la app** (pedido de Fer, 18/11/2026: "para todas las LOV"): `autoCombos` en `comun.js` la pone en todo select con 8 opciones o más o con "+ Agregar … nuevo…", también los que se crean o se llenan después; los cortos quedan nativos y `data-nativo` la evita. Asignar `value`/`selectedIndex` por código, el reset del formulario, `hidden` o `display:none` del select y `focus()` se reflejan en la caja; el ancho en línea del select pasa a la caja.
- **Columnas ordenables** (Fer, 27/12/2026): un `th` con `data-orden="<campo>"` se ordena tocándolo, otra vez invierte (los números arrancan de mayor a menor), lo vacío al final; `columnasOrdenables(tabla, estado, alCambiar)` y `ordenarPor(lista, valor, dir)` en `comun.js`, la flecha en `comun.css`. Lo usa Colaboradores. En el celular la tabla pasa a tarjetas y no tiene encabezados.
- **Imprimir o guardar en PDF** (pedido de Fer, 03/12/2026: pantallas con mucho detalle, como los cobros que no aparecen en el extracto):
  `botonImprimir(fuente, titulo)` en `comun.js` da el ícono de impresora; `imprimir(nodo, titulo)` arma en la misma página una copia sin
  botones ni campos (los `<details>` cerrados, sólo su título), con título y fecha, en tema claro, y abre el diálogo del navegador ("Guardar
  como PDF"; el nombre propuesto es el título). Los paneles laterales (`dialog.panel-lado`) lo traen solo, al lado de cerrar
  (`data-sin-imprimir` lo evita); cada grupo de "Para resolver" de la conciliación (Ingresos, Conciliación, Conciliación de egresos) imprime
  su lista entera, con la cuenta en el título. Con `VER_MEDIA=print` el simulador captura cómo se imprime.
- **Gráficos**: dona (`Graf.dona`) para cómo se reparte un total, hasta cinco partes y el resto en "Otros"; barras y líneas para
  comparar muchas cosas o ver una evolución.
- **Ver una pantalla sin la base**: `python3 -I scripts/ver_pantallas.py app/public app/node_modules <carpeta de salida>
  pagina.html:dark|light[:ancho[:botón de la barra del celular]] …` sirve `app/public` con la API simulada (sesión de
  administrador y datos de ejemplo para los indicadores de Inicio; lo demás responde vacío) y saca capturas con Playwright. Sirve
  para el marco y los componentes; una pantalla con datos reales sólo se ve en producción. Toda pantalla tocada se mira en oscuro,
  en claro y a 390 px antes de desplegar.
- **Hecho**: variables, tipografía, marco (menú, buscador, tema), componentes, guía, pasos en flecha de los asistentes e
  indicadores de Inicio. **Falta**: sumar a Inicio las líneas
  de proceso con el paso deducido de cada uno, Proceso de ingresos (ya tiene los pasos en flecha; faltan la grilla de días y el recorrido de la plata), Tablero de
  ventas y Facturas de proveedor; contadores de pendientes en el menú; barra de contexto común (sociedad, local, período); y
  migrar el resto de las pantallas, que hoy sólo tomaron colores y tipografía (sus `<style>` propios conservan radios y medidas viejas).

**Interfaz.** `comun.js` arma la navegación de todas las pantallas. **Fechas en dd/mm/aaaa** (pedido de Fer, 01/11/2026: el
`<input type="date">` muestra el formato del idioma del navegador, mm/dd en un Chrome en inglés): `comun.js` acompaña cada uno
(también los que se crean después) de un campo de texto dd/mm/aaaa con botón de calendario; el original queda oculto con el valor
AAAA-MM-DD, los eventos y min/max, así las pantallas no cambian. Acepta 1/10/26 y 01102026; una fecha inválida o fuera de rango
no se toma. **Panel** (`index.html`, pedido de Fer, 01/11/2026): atajos arriba y "Para resolver" con una tarjeta por tema
(abastecimiento por etapa, ventas, efectivo a rendir, cobros atrasados, vencimientos, frío, mínimos, compras por recibir) con su
acción; el detalle, a pedido ("Ver"); lo que está en orden, en una línea "Al día". **El menú va por proceso** (decisión de Fer,
27/10/2026; reordenado el 03/11/2026): Inicio con los tableros (Panel, Tablero de ventas, Tablero de tesorería, Tablero, Estado de
resultados), Operaciones con los asistentes (Proceso de ingresos, de abastecimiento y de egresos) y **Operaciones de tesorería**
(`operaciones-tesoreria.html`: transferir, ingreso o egreso y arqueo, lo que mueve plata; se abre cada una con `#transferir`,
`#movimiento` o `#arqueo`; el tablero sólo muestra; debajo, **las últimas operaciones** (Fer, 04/12/2026; `GET /fin/operaciones?clase=&limite=`): transferencias en una
fila con las dos cuentas, ingresos y egresos sueltos (también rendiciones y lo registrado desde la conciliación) y arqueos, por cuándo se
cargaron, con rubro, local, quién y si está conciliada o anulada; sin cobros de ventas, cargos de procesadores, lotes, liquidaciones de
PedidosYa, órdenes de pago ni cheques), Compras (Proveedores, Cuenta
corriente, Cheques), Stock, Producción (con Platos de carta), Control; las pantallas de detalle
de cada registro juntas en **Registros** (Compras, Facturas de proveedor, Órdenes de pago, Procesar ventas, Conciliación),
y Catálogo y Configuración (Sedes y puntos de venta, Medios de pago, Cuentas, Rubros y reglas, Almacenes, Unidades productivas, Usuarios)
al final. **Cuentas** (`cuentas.html`, decisión de Fer, 07/11/2026: crear o editar una cuenta es configuración, no operación): alta y
edición, en pestañas por tipo (Bancos, Cajas, Efectivo de puntos de venta, A acreditar), cada una con pocas columnas y sin saldos (los
saldos, en el Tablero de tesorería); los datos completos (número, CBU, alias) en un panel con "Ver", y desde ahí "Editar"; `#nueva` y
`#editar=<cuenta>` (los enlaces viejos a Operaciones de tesorería redirigen). En Medios de pago, "Deposita en" termina en "+ Nueva cuenta
bancaria…" (`nuevaCuentaBanco` en `comun.js`).
Barra lateral agrupada desde
900 px; en el celular, barra inferior (Panel, Stock, Escanear, Productos, Más). **Escanear** es
global: producto abre su ficha, lote su trazabilidad, código desconocido va al alta
(`productos.html#nuevo/<gtin>`). Productos usa rutas en el `#` (`#p/<id>`, `#nuevo`) para que en
el celular listado y ficha sean pantallas separadas con el botón atrás funcionando.
El menú va en **grupos desplegables**: abierto el de la pantalla actual y los que el usuario abrió
(`localStorage`). La descripción bajo el título (`h1 + p.sub` sin id) queda detrás de un botón "?".
**Celular primero** (gran parte de la operación es desde el teléfono): tablas con clase `movil` + `etiquetarTabla`
pasan a tarjetas; botones a todo el ancho en el asistente. **"Agregar nuevo…" como última opción** de una lista
de valores, nunca un botón al costado (decisión de Fer): `opcionesConAlta` / `opcionesProveedor` en `comun.js`
(proveedor en todas las pantallas, categoría en Productos) y "+ Crear producto nuevo" al final de la lista de
productos del asistente (`nuevoProducto`: nombre, categoría, unidad, perecedero, IVA; SKU automático).
**Trabajando** (08/11/2026): toda modificación por `api()` que tarda más de 300 ms muestra un aviso fijo arriba ("Procesando…",
o `opt.trabajando`; `trabajando(texto)` devuelve la función que lo cierra, para cubrir además lo que se repinta después), y un `msg()`
de resultado (ok, mal, aviso) cuyo lugar está fuera de la vista se muestra además flotando abajo 7 s (`avisoFlotante`).
**Guardar sólo con cambios**: `comun.js` apaga (clase `sin-cambios`, no `disabled`, que las pantallas
usan mientras esperan al servidor) todo botón submit que empieza con "Guardar" o "Crear" hasta que hay
un cambio, y lo vuelve a apagar cuando el guardado sale bien. Un cambio que no pasa por un campo
(foto, renglón agregado por código) se avisa con `marcarCambios(form)`; al abrir un registro, `sinCambios(form)`. Tipografía
IBM Plex Sans servida desde el paquete npm (`/vendor/plex`), nunca de Google Fonts. Campos a 16 px en
el celular: con menos, el iPhone hace zoom al tocarlos.

Falta: recepción en varias entregas de una misma compra (hoy lo que falta pasa a la lista de compras), anular una compra recibida desde
la pantalla (la base ya lo admite si cada entrada de stock tiene su anulación y no hay factura registrada; migración 20261157, que anuló las
compras de prueba de octubre) o una producción entera, mínimos por sede, lectura de sensores de temperatura, importación de ARCA,
extractos en Excel, cheques de terceros rechazados, y costeo histórico de los no perecederos (hoy van a costo vigente).

## Sobre Fer
- Fernando Mayorano. Lic. en Sistemas, especialista en bases de datos, Desarrollo de Negocios.
- **Siempre responder en español**, con tildes y ñ correctas. **Sin emojis bajo ninguna circunstancia.**
- Tono directo, sin vueltas. Respuestas concisas pero completas.

## Reglas de seguridad
- Pedir confirmación antes de **borrar** cualquier archivo o carpeta.
- Pedir confirmación antes de **sobrescribir** archivos existentes.
- Nada que salga a producción o a un tercero sin visto humano.

## Arquitectura

| Pieza | Dónde |
|---|---|
| Repo | `github.com/fmayoran/claulogic` (branch `main`) |
| App | EasyPanel → proyecto `claulogic`, servicio `app` (Node 22 + Express, puerto 3002) |
| Base | EasyPanel → proyecto `claulogic`, servicio `db` (PostgreSQL 17 + pgvector) |
| Dominio | `https://claulogic.clausina.ar` (A a 72.60.166.136, proxy de Cloudflare APAGADO) |
| Secretos | `claulogic.env` en la raíz — gitignored, permisos 600 |

- **Base `claulogic`, esquema `logic`** (no `public`). Misma idea que `contenido` en ClaUsina: hace
  que un dump, un GRANT o un DROP sean quirúrgicos en vez de "todo o nada".
- **Instancia de Postgres propia**, separada de la de ClaUsina. No es purismo: en el Postgres de
  ClaUsina todo entra como superusuario, así que compartirlo habría dejado a cada app con acceso
  total a los datos de la otra.

## Cómo se trabaja

**Migraciones** — SQL numerado en `scripts/db/migration_AAAAMMDD_loquesea.sql`.
```bash
scripts/migrar.sh --ver     # qué está pendiente, sin tocar nada
scripts/migrar.sh           # aplicar
```
Cada una se aplica UNA vez y queda asentada en `logic.migracion` con su sha256. **Nunca edites una
migración ya aplicada**: el corredor lo detecta y frena, porque la base y el repo pasarían a contar
historias distintas. Si hay que corregir algo, se escribe una migración nueva.

**Deploy** — `./deploy.sh`. EasyPanel construye **desde GitHub**, no desde el disco, así que el
script se niega a desplegar con cambios sin commitear o sin pushear, y al final verifica que el
contenedor corra de verdad tu código comparando los archivos adentro. Las dos comprobaciones
existen porque en ClaUsina las dos fallaron alguna vez diciendo "OK".

**Secretos** — lo de plataforma en `claulogic.env`. Lo que el usuario opera desde la app va
**cifrado en la base** (AES-256-GCM, formato `gcm$<iv>$<ct||tag>`, helper `app/crypto.js`), nunca
en claro y nunca de vuelta al navegador. `APP_ENC_KEY` es **propia de ClauLogic**: no se comparte
con ClaUsina, o la independencia entre las dos se termina ahí.

**Respaldo** — lo cubre `/root/clausina/core/scripts/db_backup.sh`, que respalda las dos bases.
Vive en ClaUsina porque el cron ya estaba armado ahí; es la única dependencia operativa entre las
dos y está anotada a propósito.

## Trampas conocidas
- **JIT de Postgres apagado en la conexión de la app** (`-c jit=off` en `db.js`, 23/11/2026): las vistas derivadas (`pos.jornada`,
  `fin.resultado`) hacen que el planificador estime costos enormes y compile con JIT consultas de 50 ms; el cierre (`/pos/cierre`)
  tardaba 5 s, casi todo compilación. Si una consulta anda lenta, mirar primero el bloque "JIT" de `EXPLAIN ANALYZE`.
- **Nunca responder 502 desde la app**: el proxy de EasyPanel (`bad-gateway-error-page` en
  `/etc/easypanel/traefik/config/main.yaml`) reemplaza todo 502 por su propia página HTML y el detalle se
  pierde (el navegador veía "respuesta inválida"). Para fallas de un servicio externo (Fudo, Open Food Facts)
  se usa **424** con el mensaje, y se registra en el log. Si al navegador le llega algo que no es JSON,
  `api()` muestra el código HTTP.
- El proxy de Cloudflare va **apagado** en el A record. Prendido, Traefik no puede resolver el
  desafío de Let's Encrypt y el certificado nunca sale.
- El VPS **no tiene swap** y son 7,8 GB de RAM compartidos con ClaUsina, n8n y Chatwoot. Un pico
  de memoria no se degrada: lo mata el OOM killer.
- El contenedor de la base cambia de nombre en cada deploy
  (`claulogic_db.1.<hash>`): descubrilo con `docker ps -q -f name=claulogic_db.1.`, nunca lo fijes.
