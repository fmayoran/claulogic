// Helpers comunes de las pantallas de ClauLogic.
//
// Los números llegan de la API como TEXTO (NUMERIC de la base) y se muestran formateando el
// texto, sin pasar por Number: así lo que se ve es exactamente lo que está guardado.

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const _apiEnCurso = new Set();
async function api(url, opt = {}) {
  // Toda modificación lleva cuerpo JSON, aunque sea vacío: el servidor exige JSON (es la defensa
  // contra CSRF), y un DELETE sin cuerpo no manda tipo de contenido.
  const modifica = opt.method && !['GET', 'HEAD'].includes(opt.method);
  // Lo que guarda o procesa y tarda muestra un aviso fijo arriba (pedido de Fer, 08/11/2026: importar un archivo parecía no
  // hacer nada); opt.trabajando cambia el texto.
  const fin = modifica ? trabajando(opt.trabajando) : () => {};
  // La misma modificación (misma ruta y mismo cuerpo) no sale dos veces mientras la primera está en curso (Fer, 31/12/2026: con la
  // conexión lenta se tocó cuatro veces "Rendir" y entraron cuatro rendiciones).
  const clave = modifica ? opt.method + ' ' + url + ' ' + JSON.stringify(opt.body || {}) : null;
  if (clave && _apiEnCurso.has(clave)) { fin(); throw new Error('Ya se está procesando: esperá la respuesta antes de volver a tocar.'); }
  if (clave) _apiEnCurso.add(clave);
  let r;
  try {
    r = await fetch('api/' + url, {
      ...opt, headers: { 'content-type': 'application/json' },
      body: opt.body ? JSON.stringify(opt.body) : modifica ? '{}' : undefined,
    });
  } finally { fin(); if (clave) _apiEnCurso.delete(clave); }
  // Lo que no es JSON no lo contestó la app: el proxy (502/504: la app no respondió o se reinició) u otra cosa.
  const d = await r.json().catch(() => ({ ok: false, error: [502, 503, 504].includes(r.status)
    ? `El servidor no respondió (HTTP ${r.status}): puede estar reiniciándose. Probá de nuevo en un minuto.`
    : `Respuesta inesperada del servidor (HTTP ${r.status} en ${url.split('?')[0]}).` }));
  // Sin sesión, al login; con clave temporal, a cambiarla. Vuelve a donde estaba después.
  // Con _irAPagina y no irA: una pantalla puede tener su propio irA (Ingresos lo tenía para los pasos y la sesión vencida
  // terminaba en "#login.html" con el mensaje, sin pedir la clave).
  if (r.status === 401 && d.sesion === false) _irAPagina('login.html');
  if (r.status === 403 && d.cambiar_clave) _irAPagina('cuenta.html');
  if (!d.ok) { _guardando = null; throw Object.assign(new Error(d.error || 'Error del servidor.'), { status: r.status, datos: d }); }
  if (modifica && _guardando) { sinCambios(_guardando); _guardando = null; }
  return d;
}
// Aviso fijo "Trabajando…" mientras haya algo en curso; aparece si tarda más de 300 ms. Devuelve la función que lo termina.
let _enCurso = 0, _avisoT = null;
function trabajando(texto = 'Procesando…') {
  let caja = document.getElementById('trabajando');
  if (!caja) { caja = el('div', { id: 'trabajando', role: 'status', hidden: true }, el('span', { className: 'giro' }), el('span', { className: 't' })); document.body.append(caja); }
  _enCurso++;
  const t = setTimeout(() => { caja.querySelector('.t').textContent = texto; caja.hidden = false; }, 300);
  let hecho = false;
  return () => { if (hecho) return; hecho = true; clearTimeout(t); if (--_enCurso <= 0) { _enCurso = 0; caja.hidden = true; } };
}
// Un resultado que queda fuera de la vista también se muestra flotando abajo unos segundos.
function avisoFlotante(t, tipo) {
  let caja = document.getElementById('aviso-flotante');
  if (!caja) { caja = el('div', { id: 'aviso-flotante', role: 'status' }); document.body.append(caja); }
  caja.textContent = t; caja.className = 'visible ' + (tipo || '');
  clearTimeout(_avisoT); _avisoT = setTimeout(() => { caja.className = ''; }, 7000);
}
function irA(pagina) { _irAPagina(pagina); }
function _irAPagina(pagina) {
  const aca = location.pathname.split('/').pop() || 'index.html';
  if (aca === pagina) return;
  location.href = pagina + '?volver=' + encodeURIComponent(aca + location.search + location.hash);
}

function el(tag, props = {}, ...hijos) {
  const e = Object.assign(document.createElement(tag), props);
  for (const h of hijos) if (h !== null && h !== undefined && h !== false) e.append(h);
  return e;
}

function msg(t, tipo = '', sel = '#msg') {
  const m = $(sel); if (!m) return; m.textContent = t; m.className = 'msg ' + tipo;
  if (t && ['ok', 'mal', 'aviso'].includes(tipo)) {
    const r = m.getBoundingClientRect();
    if (!r.height || r.bottom < 0 || r.top > innerHeight) avisoFlotante(t, tipo);
  }
}

function opciones(select, items, valor, vacio) {
  select.replaceChildren(...(vacio !== undefined ? [el('option', { value: '', textContent: vacio })] : []),
    ...items.map(([v, t]) => el('option', { value: v, textContent: t })));
  if (valor != null) select.value = valor;
}

// Para volver a poner un número en un input: coma decimal, como se escribe acá.
const coma = v => v == null ? '' : String(v).replace('.', ',');

// "1234567.5" -> "1.234.567,5", sin pasar por float.
function num(v, decimales) {
  if (v === null || v === undefined || v === '') return '';
  let [ent, dec = ''] = String(v).split('.');
  const neg = ent.startsWith('-'); if (neg) ent = ent.slice(1);
  if (decimales !== undefined) dec = (dec + '0'.repeat(decimales)).slice(0, decimales);
  ent = ent.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (neg ? '-' : '') + ent + (dec ? ',' + dec : '');
}
// Plata: en pesos enteros, sin coma (decisión de Fer). Lo calculado con centavos se redondea al peso
// para mostrarlo; en la base queda exacto.
const alPeso = v => { const c = centavos(v); return (c < 0n ? c - 50n : c + 50n) / 100n; };
const pesos = v => { if (v === null || v === undefined || v === '') return ''; const r = alPeso(v); return r < 0n ? '-$' + num(String(-r)) : '$' + num(String(r)); };
// Para precargar un campo de importe: "15.000".
const miles = v => v === null || v === undefined || v === '' ? '' : num(String(alPeso(v)));

// Plata en centavos enteros (BigInt) para sumar y comparar en el navegador sin float. Acepta
// "1234.5", "1.234,50" (tipeado) o "-20000.00" (de la API).
function centavos(v) {
  let s = String(v ?? '').trim();
  if (!s) return 0n;
  // Importe tipeado con puntos de miles y sin coma: "20.000" es veinte mil (los montos son enteros).
  if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const neg = s.startsWith('-'); if (neg) s = s.slice(1);
  if (!/^\d*(\.\d*)?$/.test(s)) return 0n;
  const [e, d = ''] = s.split('.');
  return (neg ? -1n : 1n) * (BigInt(e || '0') * 100n + BigInt((d + '00').slice(0, 2)));
}
const deCentavos = c => { const a = c < 0n ? -c : c; return (c < 0n ? '-' : '') + String(a / 100n) + '.' + String(a % 100n).padStart(2, '0'); };

// Corre la coma decimal n lugares a la izquierda, en texto: 49500 -> 49.5.
function correr(v, n) {
  let [ent, dec = ''] = String(v).split('.');
  const neg = ent.startsWith('-'); if (neg) ent = ent.slice(1);
  ent = ent.padStart(n + 1, '0');
  let r = ent.slice(0, -n) + '.' + ent.slice(-n) + dec;
  r = r.replace(/^0+(?=\d)/, '').replace(/\.?0+$/, '');
  return (neg ? '-' : '') + r;
}

// Cantidad legible: 49500 g se muestra 49,5 kg. Sólo para mostrar; lo guardado sigue en base.
function cant(v, unidad) {
  if (v === null || v === undefined || v === '') return '';
  const mayor = { g: 'kg', ml: 'l' }[unidad];
  const abs = String(v).replace('-', '').split('.')[0];
  if (mayor && abs.length >= 4) return num(correr(v, 3)) + ' ' + mayor;
  return num(v) + ' ' + unidad;
}

// 'AAAA-MM-DD' -> 'DD/MM/AAAA' sin crear un Date (que lo movería de día por la zona horaria).
const fecha = v => v ? v.slice(0, 10).split('-').reverse().join('/') : '';
const fechaHora = v => v ? new Date(v).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }) : '';
const hoy = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// Días hasta una fecha 'AAAA-MM-DD', contando en calendario local.
function diasHasta(v) {
  if (!v) return null;
  const [a, m, d] = v.slice(0, 10).split('-').map(Number);
  const [ha, hm, hd] = hoy().split('-').map(Number);
  return Math.round((Date.UTC(a, m - 1, d) - Date.UTC(ha, hm - 1, hd)) / 86400000);
}
function tagVence(v) {
  const d = diasHasta(v);
  if (d === null) return '';
  if (d < 0) return el('span', { className: 'tag mal', textContent: 'vencido' });
  if (d <= 3) return el('span', { className: 'tag mal', textContent: d === 0 ? 'vence hoy' : `vence en ${d} d` });
  if (d <= 7) return el('span', { className: 'tag aviso', textContent: `vence en ${d} d` });
  return '';
}

function filas(tbody, items, fila, vacio, columnas) {
  if (!items.length) return tbody.replaceChildren(el('tr', {}, el('td', { colSpan: columnas, className: 'vacio', textContent: vacio })));
  tbody.replaceChildren(...items.map(fila));
}
const td = (t, cls = '') => el('td', { className: cls }, t ?? '');

// El menú (rediseño del 14/11/2026; orden de Fer del mismo día). Dos partes fijas, siempre a la vista: Inicio con los tableros
// (lo más usado, para mirar) y los procesos (los asistentes, por donde se opera). El resto son áreas, en grupos desplegables: las pantallas de detalle de cada
// registro van juntas en "Registros", y lo que se arma una vez, en Configuración. Todo se encuentra también con "Buscar o ir
// a…" (Ctrl+K). En el celular, las de `abajo` van en la barra inferior; el resto, en "Más".
// Menú por área (Fer, 23/11/2026): Tableros y después cada área con su proceso primero y sus registros; uno abierto por vez.
// Tableros también se pliega, como las demás (Fer, 23/11/2026); FIJOS queda para algo que tenga que estar siempre a la vista.
const FIJOS = [];
const GRUPOS = [
  ['Tableros', [['index.html', 'Inicio'], ['ventas.html', 'Ventas'], ['tesoreria.html', 'Tesorería'], ['tablero.html', 'Food cost y caja'],
                ['tablero-compras.html', 'Compras'], ['colaboradores.html', 'Colaboradores'], ['resultados.html', 'Estado de resultados']]],
  // Cada área arranca por su tablero, que también está en Tableros (Fer, 24/11/2026).
  // Finanzas, entre Tableros y Ventas (Fer, 29/11/2026).
  // Proveedores pasó de Abastecimiento a Finanzas, segundo (Fer, 02/12/2026): facturas, pagos, cuenta corriente y
  // compras se ven y se operan desde su ficha.
  ['Finanzas', [['tesoreria.html', 'Tablero de tesorería'], ['proveedores.html', 'Proveedores'], ['cuentas-pagar.html', 'Cuentas por pagar'], ['egresos.html', 'Conciliación de egresos'],
                ['operaciones-tesoreria.html', 'Operaciones de tesorería'], ['conciliacion.html', 'Conciliación'],
                ['cheques.html', 'Cheques'], ['exportaciones.html', 'Exportaciones para el contador']]],
  ['Ventas', [['ventas.html', 'Tablero de ventas'], ['ingresos.html', 'Proceso de ingresos'], ['procesar-ventas.html', 'Ventas importadas']]],
  ['Abastecimiento', [['tablero-compras.html', 'Tablero de compras'], ['abastecimiento.html', 'Proceso de abastecimiento'],
                      ['pagos-sin-factura.html', 'Pagos sin factura'],
                      // Temporal (Fer, 30/11/2026): las facturas cargadas sólo por el total, para completarlas después.
                      ['comprobantes.html?sin_detalle=1', 'Comprobantes sin detalle']]],
  // Colaboradores (Fer, 28/11/2026): primero el padrón y los pagos; después asistencia y liquidación.
  ['Colaboradores', [['colaboradores.html', 'Tablero de colaboradores'], ['legajos.html', 'Colaboradores'], ['ordenes-colaboradores.html', 'Órdenes de pago']]],
  ['Producción', [['tablero.html', 'Tablero de food cost'], ['stock.html', 'Stock'], ['movimientos.html', 'Movimientos'], ['pedidos.html', 'Pedidos'], ['remitos.html', 'Remitos'],
                  ['recetas.html', 'Recetas'], ['produccion.html', 'Producción'], ['platos.html', 'Platos de carta'],
                  ['frio.html', 'Frío'], ['trazabilidad.html', 'Trazabilidad'], ['etiquetas.html', 'Etiquetas']]],
  ['Configuración', [['productos.html', 'Productos'], ['categorias.html', 'Categorías'], ['unidades.html', 'Unidades de medida'],
                     ['organizacion.html', 'Organización'], ['sedes.html', 'Locales y centro'], ['medios-pago.html', 'Medios de pago'], ['cuentas.html', 'Cuentas'],
                     ['rubros.html', 'Rubros y reglas'], ['almacenes.html', 'Almacenes'], ['unidades-productivas.html', 'Unidades productivas'], ['usuarios.html', 'Usuarios']]],
];
// Fuera del menú, pero las encuentra "Buscar o ir a…" (se llega desde la ficha del proveedor y Cuentas por pagar).
const OCULTAS = [['compras.html', 'Compras', 'Abastecimiento'], ['comprobantes.html', 'Facturas de proveedor', 'Finanzas'],
                 ['ordenes-pago.html', 'Órdenes de pago', 'Finanzas'], ['cuenta-corriente.html', 'Cuenta corriente', 'Finanzas']];
// Los procesos del día, para la hoja "Procesos" de la barra del celular: están repartidos en sus áreas.
const PROCESOS = ['ingresos.html', 'abastecimiento.html', 'egresos.html', 'operaciones-tesoreria.html'];
// Secciones que sólo tienen sentido con cierto permiso. El servidor lo exige igual; esto es para
// no mostrar puertas que no abren.
const PERMISO_SECCION = { 'ingresos.html': 'fin_ingresos', 'cuentas-pagar.html': 'fin_proveedores', 'abastecimiento.html': 'catalogo', 'medios-pago.html': 'finanzas', 'almacenes.html': 'gestionar', 'unidades.html': 'catalogo', 'categorias.html': 'catalogo', 'usuarios.html': 'admin',
  'sedes.html': 'admin', 'organizacion.html': 'admin', 'unidades-productivas.html': 'gestionar',
  'comprobantes.html': 'fin_proveedores', 'comprobantes.html?sin_detalle=1': 'fin_proveedores', 'pagos-sin-factura.html': 'finanzas', 'exportaciones.html': 'finanzas', 'tablero-compras.html': 'finanzas', 'cuenta-corriente.html': 'fin_proveedores', 'ordenes-pago.html': 'fin_proveedores',
  'tesoreria.html': 'fin_ingresos', 'operaciones-tesoreria.html': 'finanzas', 'cuentas.html': 'finanzas', 'egresos.html': 'finanzas', 'cheques.html': 'finanzas', 'conciliacion.html': 'finanzas', 'resultados.html': 'finanzas', 'rubros.html': 'finanzas', 'colaboradores.html': 'finanzas', 'legajos.html': 'fin_colab_efectivo', 'ordenes-colaboradores.html': 'finanzas' };
const ICONOS = {
  panel: '<path d="M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z"/>',
  stock: '<path d="M3 8l9-4 9 4-9 4-9-4z"/><path d="M3 12l9 4 9-4"/><path d="M3 16l9 4 9-4"/>',
  escanear: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 8v8M11 8v8M14 8v8M17 8v8"/>',
  productos: '<path d="M3 12V4h8l10 10-8 8L3 12z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  mas: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  tableros: '<path d="M5 20V10M12 20V4M19 20v-7"/>',
  procesos: '<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><path d="M7 12h3M14 12h3"/>',
  volver: '<path d="M15 5l-7 7 7 7"/>',
  flecha: '<path d="M6 9l6 6 6-6"/>',
  usuario: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  camara: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
};
function icono(nombre) {
  const s = el('span', { className: 'ico' });
  s.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONOS[nombre]}</svg>`;
  return s.firstChild;
}

const menuAbiertos = () => { try { return JSON.parse(localStorage.getItem('menu-abiertos')) || []; } catch { return []; } };
function navegacion() {
  const actual = location.pathname.split('/').pop() || 'index.html';
  const sec = ([href, t]) => el('a', { href, textContent: t, className: 'sec' + (href === actual ? ' act' : '') });
  // Las partes fijas, con su rótulo, y después las áreas en grupos desplegables: abierto el de la pantalla actual y los que
  // el usuario dejó abiertos.
  // En la hoja del celular (`todo`) no hay nada plegado: cada grupo con su rótulo y sus pantallas a la vista.
  const fijo = ([g, secs]) => {
    const d = el('div', { className: 'grupo fijo' }, el('div', { className: 'rot', textContent: g }), el('div', { className: 'items' }, ...secs.map(sec)));
    d.dataset.grupo = g; return d;
  };
  const grupos = todo => todo ? [...FIJOS, ...GRUPOS].map(fijo) : [
    ...FIJOS.map(fijo),
    ...GRUPOS.map(([g, secs]) => {
      // Uno abierto por vez (Fer, 23/11/2026): el de la pantalla actual, o el último que se abrió.
      // Un tablero está en Tableros y en su área: se abre el área (el primer grupo que no es Tableros), así queda uno solo abierto.
      const dueno = (GRUPOS.find(([gg, ss]) => gg !== 'Tableros' && ss.some(([href]) => href === actual)) || GRUPOS.find(([, ss]) => ss.some(([href]) => href === actual)) || [])[0];
      const abierto = dueno ? g === dueno : menuAbiertos().includes(g);
      const items = el('div', { className: 'items', hidden: !abierto }, ...secs.map(sec));
      const cab = el('button', { type: 'button', className: 'cab' }, el('span', { textContent: g }), icono('flecha'));
      cab.setAttribute('aria-expanded', abierto);
      cab.onclick = () => {
        const abrir = items.hidden;
        if (abrir) cab.closest('nav').querySelectorAll('.grupo.plegable').forEach(o => {
          if (o === grupo) return;
          o.querySelector('.items').hidden = true; o.querySelector('.cab').setAttribute('aria-expanded', false);
        });
        items.hidden = !abrir; cab.setAttribute('aria-expanded', abrir);
        try { localStorage.setItem('menu-abiertos', JSON.stringify(abrir ? [g] : [])); } catch {}
      };
      const grupo = el('div', { className: 'grupo plegable' }, cab, items);
      return grupo;
    })];
  const btnEsc = () => el('button', { type: 'button', className: 'btn-escanear', onclick: escanear,
    ariaLabel: 'Escanear un código' }, icono('escanear'), el('span', { textContent: 'Escanear' }));
  const btnBuscar = el('button', { type: 'button', className: 'btn-buscar', onclick: buscarPantalla },
    el('span', { textContent: 'Buscar o ir a…' }), el('kbd', { textContent: 'Ctrl K' }));

  const lateral = el('nav', { className: 'lateral', ariaLabel: 'Secciones' },
    el('a', { className: 'marca', href: './', textContent: 'ClauLogic' }), btnBuscar, btnEsc(), ...grupos());
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); buscarPantalla(); }
  });

  // Barra inferior del celular: lo de todos los días y Escanear al centro.
  const abajo = [['index.html', 'Inicio', 'panel'], ['stock.html', 'Stock', 'stock'], null,
                 ['productos.html', 'Productos', 'productos']];
  const enBarra = abajo.some(x => x && x[0] === actual);
  const hoja = el('dialog', { className: 'hoja', ariaLabel: 'Todas las secciones' }, ...grupos(true));
  hoja.addEventListener('click', e => { if (e.target === hoja) hoja.close(); });
  const esc = btnEsc(); esc.lastChild.hidden = true;
  const enlace = x => el('a', { href: x[0], className: x[0] === actual ? 'act' : '' }, icono(x[2]), el('span', { textContent: x[1] }));
  const mas = el('button', { type: 'button', className: enBarra ? '' : 'act', onclick: () => hoja.showModal() }, icono('mas'), el('span', { textContent: 'Más' }));
  const inferior = el('nav', { className: 'inferior', ariaLabel: 'Secciones' }, ...abajo.map(x => x ? enlace(x) : esc), mas);
  // Un grupo del menú en su propia hoja (Tableros, Procesos): sus pantallas, las que el usuario puede abrir.
  const hrefsDe = g => g === 'Procesos' ? PROCESOS : [...FIJOS, ...GRUPOS].find(f => f[0] === g)[1].map(s => s[0]);
  const hojaDe = g => {
    const hs = hrefsDe(g), as = [...hoja.querySelectorAll('a.sec')].filter(a => hs.includes(a.getAttribute('href')));
    as.sort((a, b) => hs.indexOf(a.getAttribute('href')) - hs.indexOf(b.getAttribute('href')));
    const d = el('dialog', { className: 'hoja', ariaLabel: g }, el('h2', { textContent: g }),
      el('div', { className: 'grupo' }, el('div', { className: 'items' }, ...as.map(a => a.cloneNode(true)))));
    d.addEventListener('click', e => { if (e.target === d) d.close(); });
    d.addEventListener('close', () => d.remove());
    document.body.append(d); d.showModal();
  };
  const deGrupo = (g, ic) => el('button', { type: 'button', className: hrefsDe(g).some(h => h === actual && h !== 'index.html') ? 'act' : '',
    onclick: () => hojaDe(g) }, icono(ic), el('span', { textContent: g }));
  document.body.prepend(lateral);
  document.body.append(inferior, hoja);
  cargarSesion().then(d => {
    if (!d.usuario) return irA('login.html');
    const u = sesion = d.usuario;
    for (const [href, permiso] of Object.entries(PERMISO_SECCION))
      if (!u.puede[permiso]) $$(`a[href="${href}"]`).forEach(a => a.remove());
    // Lo que el perfil no muestra en el menú (22/12/2026). Sólo el menú: el permiso es el mismo.
    for (const href of u.menu_oculto || []) $$(`a[href="${href}"]`).forEach(a => a.remove());
    // Con otra pantalla de entrada, Inicio no está en el menú (Inicio redirige a ella) y el botón Inicio del celular lleva ahí.
    if (u.inicio) { $$('a.sec[href="index.html"]').forEach(a => a.remove()); $$('a[href="index.html"]').forEach(a => { a.href = u.inicio; }); }
    // Puntos de venta: los configura el encargado y finanzas les asigna las cuentas de cobro.
    // El tablero: encargados (sus sedes) y finanzas (todas, con el flujo de caja).
    if (!u.puede.gestionar && !u.puede.finanzas) $$('a[href="tablero.html"]').forEach(a => a.remove());
    // Las compras son del centro: quien sólo tiene rol en locales no las ve.
    if (!u.es_admin && !u.puede.fin_proveedores && !u.roles.some(r => r.tipo === 'centro')) $$('a[href="compras.html"]').forEach(a => a.remove());
    $$('.grupo').forEach(g => { if (!g.querySelector('a')) g.remove(); });
    // Barra del celular según quién entra (Fer, 14/11/2026: no encontraba los tableros): quien mira tableros o lleva procesos
    // (finanzas, encargados) tiene Inicio, Tableros, Escanear, Procesos y Más; el resto, Stock y Productos como siempre.
    if (u.puede.finanzas || u.puede.gestionar) {
      const esTablero = hrefsDe('Tableros').includes(actual), esProceso = PROCESOS.includes(actual);
      mas.className = esTablero || esProceso ? '' : 'act';
      inferior.replaceChildren(enlace(abajo[0]), deGrupo('Tableros', 'tableros'), esc, deGrupo('Procesos', 'procesos'), mas);
    }
    // Quién está adentro, y las salidas: en la barra lateral abajo; en el celular, dentro de "Más".
    const acciones = () => [
      el('a', { href: 'cuenta.html', className: 'sec' + (actual === 'cuenta.html' ? ' act' : ''), textContent: 'Mi cuenta' }),
      d.dispositivo ? el('a', { href: 'login.html', className: 'sec', textContent: 'Cambiar de usuario' }) : null,
      u.ver_como ? el('a', { href: '#', className: 'sec', textContent: 'Volver a administrador', onclick: e => { e.preventDefault(); verComo(null); } })
        : u.admin_real && u.perfiles.length ? el('a', { href: '#', className: 'sec', textContent: 'Ver como…', onclick: e => { e.preventDefault(); elegirVerComo(u.perfiles); } }) : null,
      el('a', { href: '#', className: 'sec', textContent: 'Salir', onclick: e => { e.preventDefault(); salir(); } })];
    const quien = () => el('div', { className: 'quien' }, icono('usuario'),
      el('div', {}, el('strong', { textContent: u.nombre }), el('span', { textContent: describirRoles(u) })));
    lateral.append(el('div', { className: 'grupo cuenta' }, quien(), ...acciones()));
    hoja.append(el('div', { className: 'grupo cuenta' }, quien(), ...acciones()));
    if (u.es_admin && u.avisos > 0) avisosAdmin().catch(() => {});
    if (u.ver_como) {
      const m = $('main');
      if (m) m.prepend(el('section', { className: 'ver-como', role: 'status' },
        el('span', {}, 'Estás viendo la app como ', el('strong', { textContent: u.ver_como.nombre }), '. No se pueden hacer cambios.'),
        el('button', { type: 'button', className: 'chico', textContent: 'Volver a administrador', onclick: () => verComo(null) })));
    }
  }).catch(() => {});
}

// Ver como un perfil (22/12/2026): el administrador mira el menú y las pantallas con los permisos de un perfil, sin hacer cambios.
async function verComo(perfilId) {
  try { await api('cuenta/ver-como', { method: 'POST', body: { perfil_id: perfilId } }); location.href = 'index.html'; }
  catch (e) { avisoFlotante(e.message, 'mal'); }
}
function elegirVerComo(perfiles) {
  const sel = el('select', { 'data-nativo': '' }, ...perfiles.map(p => el('option', { value: p.id, textContent: p.nombre })));
  const dlg = el('dialog', {}, el('h2', { textContent: 'Ver como…' }),
    el('p', { className: 'ayuda', textContent: 'Ves el menú y las pantallas con los permisos del perfil, sin poder hacer cambios. Volvés a administrador desde el aviso de arriba.' }),
    el('label', {}, 'Perfil', sel),
    el('div', { className: 'acciones' }, el('button', { type: 'button', className: 'prim', textContent: 'Ver', onclick: () => verComo(sel.value) }),
      el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.remove() })));
  document.body.append(dlg); dlg.showModal();
}

// Avisos para el administrador (22/12/2026: una diferencia de caja cargada sin finanzas). Arriba de cualquier pantalla al entrar,
// hasta tocar "Visto".
async function avisosAdmin() {
  const { avisos } = await api('avisos');
  const main = $('main');
  if (!avisos.length || !main) return;
  const caja = el('section', { className: 'avisos-adm', role: 'status' });
  const pintar = xs => {
    if (!xs.length) return caja.remove();
    caja.replaceChildren(el('strong', { textContent: xs.length === 1 ? 'Un aviso para revisar' : `${xs.length} avisos para revisar` }),
      ...xs.map(a => el('div', { className: 'aviso-fila' },
        el('span', { textContent: a.texto }), el('small', { textContent: fechaHora(a.creado_en) }),
        a.enlace ? el('a', { href: a.enlace, textContent: 'Ver' }) : '',
        el('button', { type: 'button', className: 'chico', textContent: 'Visto', onclick: async () => {
          try { await api(`avisos/${a.id}/visto`, { method: 'POST', body: {} }); pintar(xs.filter(x => x !== a)); } catch (e) { avisoFlotante(e.message, 'mal'); }
        } }))));
  };
  pintar(avisos);
  main.prepend(caja);
}

// Buscar o ir a… (Ctrl+K): las pantallas del menú que el usuario puede abrir, sin acentos ni mayúsculas. Enter abre la primera.
function buscarPantalla() {
  if ($('dialog.buscador')) return;
  const vistos = new Set(), pantallas = [];
  for (const a of $$('.lateral a.sec')) {
    const href = a.getAttribute('href');
    if (!href || href === '#' || vistos.has(href)) continue;
    vistos.add(href);
    const g = a.closest('.grupo'), rot = g && (g.querySelector('.rot') || g.querySelector('.cab span'));
    pantallas.push([href, a.textContent, rot ? rot.textContent : '']);
  }
  for (const [href, t, g] of OCULTAS) {
    const per = PERMISO_SECCION[href];
    if (vistos.has(href) || !sesion || (per && !sesion.puede[per])) continue;
    vistos.add(href); pantallas.push([href, t, g]);
  }
  const plano = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const inp = el('input', { type: 'search', placeholder: 'Buscar una pantalla…', ariaLabel: 'Buscar una pantalla' });
  const lista = el('div', { className: 'buscador-lista' });
  const pintar = () => {
    const q = plano(inp.value.trim());
    const r = pantallas.filter(([, t, g]) => plano(t + ' ' + g).includes(q));
    lista.replaceChildren(...(r.length
      ? r.map(([href, t, g], i) => el('a', { href, className: i ? '' : 'act' }, el('b', { textContent: t }), el('span', { textContent: g })))
      : [el('p', { className: 'vacio', textContent: 'Ninguna pantalla con ese nombre.' })]));
  };
  inp.oninput = pintar;
  inp.onkeydown = e => { if (e.key === 'Enter') { const a = lista.querySelector('a'); if (a) location.href = a.href; } };
  const dlg = el('dialog', { className: 'buscador', ariaLabel: 'Buscar o ir a una pantalla' }, inp, lista);
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal(); pintar();
}

// Tema: 'auto' sigue al dispositivo; 'claro' y 'oscuro' lo fijan en este navegador (tema.js lo aplica al cargar).
const temaElegido = () => { try { return localStorage.getItem('tema') || 'auto'; } catch { return 'auto'; } };
function fijarTema(t) {
  try { t === 'auto' ? localStorage.removeItem('tema') : localStorage.setItem('tema', t); } catch {}
  if (t === 'auto') delete document.documentElement.dataset.tema; else document.documentElement.dataset.tema = t;
}

let sesion = null, _sesion;
const cargarSesion = () => _sesion ||= api('sesion');
function describirRoles(u) {
  if (u.es_admin) return 'Administrador';
  const R = { encargado: 'encargado', operador: 'operador', consulta: 'consulta' };
  return [u.finanzas ? 'Finanzas' : null, !u.finanzas && u.fin_ingresos_ver ? 'Ve ingresos' : null, !u.finanzas && u.fin_proveedores ? 'Proveedores y pagos' : null, !u.finanzas && u.fin_efectivo ? 'Rinde efectivo' : null, !u.finanzas && u.fin_colab_efectivo ? 'Órdenes de pago a colaboradores' : null, ...u.roles.map(r => `${r.sede}: ${R[r.rol]}`)].filter(Boolean).join(' · ') || 'Sin sedes asignadas';
}
async function salir() {
  await api('sesion/salir', { method: 'POST' }).catch(() => {});
  location.href = 'login.html';
}

// Escanear desde cualquier pantalla: un producto abre su ficha, un lote su trazabilidad, y un
// código que no está cargado lleva al alta con ese código. En el celular abre la cámara de una;
// en la computadora espera el lector (que tipea el código y un Enter).
function irALectura(d) {
  if (d.desconocido) return void (location.href = 'productos.html#nuevo/' + d.lectura.gtin);
  if (d.lote) return void (location.href = 'trazabilidad.html?lote_id=' + d.lote.id);
  if (d.lectura.lote) throw new Error(`${d.producto.nombre}: el lote ${d.lectura.lote} no está registrado.`);
  location.href = 'productos.html#p/' + d.producto.id;
}
function escanear() {
  const caja = escaner(async d => { irALectura(d); dlg.close(); }, { placeholder: 'Escaneá o escribí el código' });
  const dlg = el('dialog', {},
    el('h2', { textContent: 'Escanear' }),
    el('p', { className: 'ayuda', style: 'margin:0 0 14px',
      textContent: 'Un producto abre su ficha y un lote, su trazabilidad. Con lector, escaneá directamente; si escribís el código, tocá Enter.' }),
    caja,
    el('div', { className: 'acciones' }, el('button', { type: 'button', textContent: 'Cerrar', onclick: () => dlg.close() })));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg); dlg.showModal(); caja.input.focus();
  if (matchMedia('(pointer:coarse)').matches) caja.camara.click();
}
// El login no lleva navegación: no hay a dónde ir sin entrar.
if (!document.body.hasAttribute('data-sin-nav')) navegacion();

// Las sedes con las que el usuario trabaja: todas las activas si es administrador; si no, las de
// sus roles. `rol` dice qué puede hacer en cada una ('admin' para el administrador).
async function misSedes() {
  const { usuario: u } = await cargarSesion();
  if (u.es_admin) return (await api('sedes')).sedes.filter(s => s.activa).map(s => ({ ...s, rol: 'admin' }));
  return u.roles.map(r => ({ id: r.sede_id, nombre: r.sede, tipo: r.tipo, rol: r.rol }));
}
const operaEn = s => ['admin', 'encargado', 'operador'].includes(s.rol);

// Filtro de sede para pantallas de consulta: sólo aparece si el usuario ve más de una.
async function filtroSede(select, alCambiar) {
  const sedes = await misSedes();
  opciones(select, sedes.map(s => [s.id, s.nombre]), null, 'Todas las sedes');
  select.hidden = sedes.length < 2;
  select.onchange = alCambiar;
  return sedes;
}

// Cache de catálogos que usan varias pantallas.
const catalogo = {
  async productos() { return this._p ||= (await api('productos')).productos; },
  async almacenes() { return this._a ||= (await api('almacenes')).almacenes; },
  async unidades() { return this._u ||= (await api('unidades')).unidades; },
};
// Opciones de ubicación agrupadas por almacén ("Depósito central · Cámara 1").
// Con más de una sede a la vista, se antepone la sede: "Depósito · General" existe en cada local.
function opcionesUbicacion(select, almacenes, valor, vacio = 'Elegir…', filtro = () => true) {
  const items = [], multi = new Set(almacenes.map(a => a.sede_id)).size > 1;
  for (const a of almacenes.filter(a => a.activo))
    for (const u of a.ubicaciones.filter(u => u.activa && filtro(u, a)))
      items.push([u.id, `${multi ? a.sede + ' · ' : ''}${a.nombre} · ${u.nombre}`]);
  opciones(select, items, valor, vacio);
}
function unidadesCompatibles(unidades, base) {
  const mag = (unidades.find(u => u.codigo === base) || {}).magnitud;
  return unidades.filter(u => u.magnitud === mag);
}

// ── Lectura de códigos ───────────────────────────────────────────────────────────────────────
// Un campo que acepta lo que manda un lector USB o Bluetooth (tipea el código y un Enter) y un
// botón para leer con la cámara. Lo leído se interpreta en el servidor (/api/gs1/leer), que
// devuelve producto, presentación, lote y vencimiento según lo que traiga el código.
//
// El separador GS1 (GS) no es un carácter que se pueda tipear: los lectores en modo teclado lo
// mandan como Ctrl+]. Se lo captura y se lo inserta, porque sin él no se pueden separar dos
// campos de largo variable seguidos.
function escaner(onLeido, { placeholder = 'Escanear o tipear código (GTIN, SKU, lote)' } = {}) {
  const input = el('input', { type: 'text', placeholder, autocomplete: 'off', spellcheck: false });
  const aviso = el('span', { className: 'msg' });
  const camara = el('button', { type: 'button', className: 'icono', title: 'Leer con la cámara', ariaLabel: 'Leer con la cámara' }, icono('camara'));
  const caja = el('div', { className: 'escaner' }, el('div', { className: 'con-boton' }, input, camara), aviso);

  async function procesar(codigo) {
    if (!codigo.trim()) return;
    aviso.textContent = 'Leyendo…'; aviso.className = 'msg';
    try {
      const d = await api('gs1/leer?codigo=' + encodeURIComponent(codigo));
      aviso.textContent = ''; input.value = '';
      await onLeido(d);
    } catch (e) { aviso.textContent = e.message; aviso.className = 'msg mal'; input.select(); }
  }
  input.addEventListener('keydown', e => {
    if (e.ctrlKey && (e.key === ']' || e.code === 'BracketRight')) {
      e.preventDefault();
      const i = input.selectionStart;
      input.value = input.value.slice(0, i) + '\x1d' + input.value.slice(input.selectionEnd);
      input.selectionStart = input.selectionEnd = i + 1;
    } else if (e.key === 'Enter') { e.preventDefault(); procesar(input.value); }
  });
  camara.onclick = () => leerConCamara(procesar).catch(e => { aviso.textContent = e.message; aviso.className = 'msg mal'; });
  caja.input = input; caja.camara = camara; caja.procesar = procesar;
  return caja;
}

// Cámara: BarcodeDetector donde el navegador lo trae (Chrome en Android, macOS); si no, zxing,
// que se sirve desde la propia app. Se pide la cámara trasera.
let _zxing;
async function leerConCamara(onCodigo) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    throw new Error('Este navegador no da acceso a la cámara (hace falta https).');
  const video = el('video', { playsInline: true, muted: true, style: 'width:100%;border-radius:8px;background:#000' });
  const estado = el('p', { className: 'ayuda', textContent: 'Apuntá al código…' });
  const cerrar = el('button', { type: 'button', textContent: 'Cancelar' });
  const dlg = el('dialog', {}, el('h2', { textContent: 'Leer con la cámara' }), video, estado,
    el('div', { className: 'acciones' }, cerrar));
  document.body.append(dlg); dlg.showModal();
  let detener = () => {};
  const fin = () => { detener(); dlg.close(); dlg.remove(); };
  cerrar.onclick = fin; dlg.addEventListener('cancel', fin);
  const listo = texto => { fin(); onCodigo(texto); };

  try {
    const formatos = ['qr_code', 'data_matrix', 'ean_13', 'ean_8', 'upc_a', 'code_128', 'itf'];
    const nativo = 'BarcodeDetector' in window &&
      (await BarcodeDetector.getSupportedFormats()).some(f => formatos.includes(f));
    if (nativo) {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream; await video.play();
      const det = new BarcodeDetector({ formats: (await BarcodeDetector.getSupportedFormats()).filter(f => formatos.includes(f)) });
      let vivo = true;
      detener = () => { vivo = false; stream.getTracks().forEach(t => t.stop()); };
      (async function ciclo() {
        while (vivo) {
          try { const r = await det.detect(video); if (r.length) return listo(r[0].rawValue); } catch {}
          await new Promise(res => setTimeout(res, 200));
        }
      })();
    } else {
      if (!_zxing) _zxing = new Promise((res, rej) => {
        const sc = el('script', { src: 'vendor/zxing/index.min.js', onload: res, onerror: () => rej(new Error('No se pudo cargar el lector.')) });
        document.head.append(sc);
      });
      await _zxing;
      const lector = new ZXing.BrowserMultiFormatReader();
      detener = () => lector.reset();
      await lector.decodeFromConstraints({ video: { facingMode: 'environment' } }, video, r => { if (r) listo(r.getText()); });
    }
  } catch (e) {
    fin();
    throw new Error(e && e.name === 'NotAllowedError' ? 'No se dio permiso para usar la cámara.' : 'No se pudo abrir la cámara: ' + (e.message || e));
  }
}

// Describe una lectura en una línea, para avisar qué se reconoció.
function describirLectura(d) {
  if (d.desconocido) return `GTIN ${d.lectura.gtin} sin asignar a ningún producto.`;
  const partes = [d.producto.nombre];
  if (d.presentacion) partes.push(d.presentacion.nombre);
  const lote = d.lote ? d.lote.codigo : d.lectura.lote;
  if (lote) partes.push('lote ' + lote + (d.lote ? '' : ' (nuevo)'));
  const venc = d.lote ? d.lote.vencimiento : d.lectura.vencimiento;
  if (venc) partes.push('vence ' + fecha(venc));
  return partes.join(' · ');
}

// ── Archivos CSV ─────────────────────────────────────────────────────────────────────────────
// Los usan la conciliación bancaria y la importación de ventas de los POS.
// Separador detectado de la primera línea (; , o tabulación) y comillas respetadas.
function parsearCSV(texto) {
  texto = texto.replace(/^﻿/, '');
  const primera = texto.split(/\r?\n/)[0];
  const sep = ['\t', ';', ','].map(s => [s, primera.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const filas = []; let fila = [], campo = '', comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (comillas) {
      if (ch === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (ch === '"') comillas = false;
      else campo += ch;
    } else if (ch === '"') comillas = true;
    else if (ch === sep) { fila.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i++;
      fila.push(campo); campo = '';
      if (fila.some(x => x.trim())) filas.push(fila);
      fila = [];
    } else campo += ch;
  }
  fila.push(campo); if (fila.some(x => x.trim())) filas.push(fila);
  return filas;
}

// Texto de un archivo. Bancos y sistemas viejos exportan en Latin-1: si al leerlo como UTF-8
// aparecen caracteres de reemplazo, se relee con esa codificación.
async function leerTexto(archivo) {
  const texto = await archivo.text();
  return texto.includes('\ufffd') ? new TextDecoder('latin1').decode(await archivo.arrayBuffer()) : texto;
}

// ── Guardar, sólo con algo que guardar ──────────────────────────────────────────────────────
// El botón Guardar (o Crear) de un formulario se ve apagado mientras no haya cambios, y vuelve a
// apagarse cuando el guardado sale bien. No usa `disabled`: las pantallas lo apagan mientras
// esperan al servidor y lo prenden al terminar, y se pisarían.
const ES_GUARDAR = /^\s*(Guardar|Crear)/;
let _guardando = null;
function estadoCambios(form, hay) {
  const bs = [...form.querySelectorAll('button[type=submit]')].filter(b => ES_GUARDAR.test(b.textContent));
  if (!bs.length) return;
  form.classList.toggle('sin-cambios', !hay);
  for (const b of bs) { b.classList.add('es-guardar'); b.setAttribute('aria-disabled', !hay); b.title = hay ? '' : 'No hay cambios para guardar'; }
}
const marcarCambios = form => estadoCambios(form, true);
const sinCambios = form => estadoCambios(form, false);
const formDe = t => t && t.closest ? t.closest('form') : null;
for (const ev of ['input', 'change']) document.addEventListener(ev, e => { const f = formDe(e.target); if (f) marcarCambios(f); }, true);
document.addEventListener('reset', e => { if (e.target.tagName === 'FORM') sinCambios(e.target); }, true);
document.addEventListener('click', e => {
  // Elegir otro registro de la lista: lo que se abre todavía no tiene cambios.
  if (e.target.closest && e.target.closest('.lista .item')) return $$('form').forEach(sinCambios);
  const b = e.target.closest && e.target.closest('button'), f = formDe(b);
  if (!f) return;
  if (b.classList.contains('es-guardar')) {
    if (f.classList.contains('sin-cambios')) { e.preventDefault(); e.stopImmediatePropagation(); }
    else _guardando = f;
  // Agregar o quitar un renglón también es un cambio; cerrar o volver, no.
  } else if (b.type === 'button' && !/^\s*(Cancelar|Volver|Cerrar|Descartar)/.test(b.textContent)) marcarCambios(f);
}, true);
document.addEventListener('submit', e => {
  const f = e.target;
  if (!f.classList.contains('sin-cambios')) { _guardando = f; return; }
  if (!e.submitter || e.submitter.classList.contains('es-guardar')) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);
$$('form').forEach(sinCambios);
// Los formularios que se arman después (diálogos) arrancan igual.
new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes)
  if (n.nodeType === 1) (n.tagName === 'FORM' ? [n] : [...n.querySelectorAll('form')]).forEach(f => f.dataset.vista || (f.dataset.vista = 1, sinCambios(f))); })
  .observe(document.body, { childList: true, subtree: true });

// ── Ayuda de cada pantalla ──────────────────────────────────────────────────────────────────
// La descripción bajo el título ocupa lugar todo el tiempo y se lee una vez: queda detrás de un "?".
for (const p of $$('h1 + p.sub:not([id])')) {
  const h = p.previousElementSibling;
  const b = el('button', { type: 'button', className: 'ayuda-btn', textContent: '?', title: 'Qué es esta pantalla' });
  b.setAttribute('aria-expanded', false); b.setAttribute('aria-label', 'Qué es esta pantalla');
  b.onclick = () => { p.hidden = !p.hidden; b.setAttribute('aria-expanded', !p.hidden); };
  p.hidden = true; p.classList.add('desc'); h.classList.add('con-ayuda'); h.after(b);
}

// ── Pago rápido ─────────────────────────────────────────────────────────────────────────────
// Pagar un comprobante en un paso: importe, fecha y la cuenta de la que sale. Por detrás arma la
// orden de pago y la registra (queda igual en Órdenes de pago, con su número). Para cheques o
// retenciones, la orden de pago completa.
// Registra el pago de un comprobante desde una caja (efectivo) o un banco (transferencia): arma la
// orden de pago y la registra; si no se puede registrar, no deja el borrador suelto. Devuelve su id.
async function pagarComprobante({ proveedor_id, comprobante_id, cuenta, importe, fecha, referencia, aplicaciones }) {
  let id = null;
  try {
    ({ id } = await api('fin/ordenes-pago', { method: 'POST', body: { proveedor_id, fecha,
      aplicaciones: aplicaciones || [{ comprobante_id, importe }],
      valores: [{ medio: cuenta.tipo === 'caja' ? 'efectivo' : 'transferencia', cuenta_id: cuenta.id, importe, referencia }] } }));
    await api(`fin/ordenes-pago/${id}/registrar`, { method: 'POST' });
    return id;
  } catch (err) {
    if (id) await api('fin/ordenes-pago/' + id, { method: 'DELETE' }).catch(() => {});
    throw err;
  }
}
// Se paga desde una cuenta de la sociedad del comprobante o del grupo (la caja mayor): lo controla también la base.
// Con "Proveedores y pagos" sin finanzas completo (30/11/2026), sólo las cajas: la base rechaza pagar desde un banco.
// Desde el 30/11/2026 (Fer): todas las cuentas con saldo, de cualquier sociedad; primero las de la sociedad del comprobante y las del
// grupo. Sin el efectivo de los locales, que no es disponible (lo que se paga con él va en la rendición).
const cuentasParaPagar = (cuentas, sociedad) => cuentas
  // Una caja se ofrece aunque esté en cero o en negativo (Fer, 12/12/2026: la caja mayor quedó en −$41.250 hasta el arqueo y no se podía
  // pagar en efectivo). Un banco también, aunque esté en negativo (Fer, 28/12/2026: BRUBANK quedó negativo porque una acreditación todavía
  // no está en el extracto y había que pagar desde ahí).
  .filter(c => c.activa && !c.punto_venta && (c.tipo === 'caja' || (c.tipo === 'banco' && (!sesion || sesion.puede.finanzas))))
  .sort((a, b) => ((a.sociedad_id && a.sociedad_id !== sociedad) - (b.sociedad_id && b.sociedad_id !== sociedad)) || a.nombre.localeCompare(b.nombre));
const etiquetaCuentaPago = c => `${c.nombre}${c.sociedad ? ' (' + c.sociedad + ')' : ' (grupo)'} · ${c.tipo === 'caja' ? 'efectivo' : 'transferencia'} · saldo ${pesos(c.saldo)}`;
// Varias facturas juntas (Fer, 30/11/2026: sacar el pago completo de un proveedor): `comprobantes` = [{ id, pendiente, nro }], del
// mismo proveedor y la misma sociedad, en una sola orden de pago. Si se paga menos que el total, se aplica de la más vieja a la más nueva.
async function pagoRapido({ proveedor_id, comprobante_id, pendiente, nro, alPagar, comprobantes }) {
  const varias = Array.isArray(comprobantes) && comprobantes.length > 1;
  if (Array.isArray(comprobantes) && comprobantes.length) {
    comprobante_id = comprobantes[0].id;
    pendiente = deCentavos(comprobantes.reduce((t, c) => t + centavos(c.pendiente), 0n));
    if (varias) nro = `${comprobantes.length} facturas`; else nro = comprobantes[0].nro;
  }
  const [{ cuentas }, { comprobante: cp }, { proveedores: provs }] = await Promise.all([api('fin/cuentas'), api('fin/comprobantes/' + comprobante_id),
    api('proveedores?inactivos=1').catch(() => ({ proveedores: [] }))]);
  const prov = provs.find(x => x.id === proveedor_id);
  const usables = cuentasParaPagar(cuentas, cp.sociedad_id);
  const completa = `ordenes-pago.html?proveedor=${proveedor_id}&comprobante=${comprobante_id}`;
  if (!usables.length) {
    if (confirm('No hay bancos ni cajas cargados en Tesorería para pagar. ¿Ir a cargar uno?')) location.href = 'cuentas.html#nueva';
    return;
  }
  const f = el('form', { novalidate: true });
  const cuenta = el('select', { name: 'cuenta' }), importe = el('input', { name: 'importe', inputMode: 'decimal', value: miles(pendiente) });
  const fechaI = el('input', { name: 'fecha', type: 'date', value: hoy() }), ref = el('input', { name: 'ref', placeholder: 'nº de transferencia (opcional)' });
  opciones(cuenta, usables.map(c => [c.id, etiquetaCuentaPago(c)]));
  const m = el('span', { className: 'msg' });
  const btn = el('button', { type: 'submit', className: 'prim', textContent: 'Registrar pago' });
  const dlg = el('dialog', {}, el('h2', { textContent: 'Pagar ' + nro }),
    el('p', { className: 'ayuda', style: 'margin:0 0 12px', textContent: `Pendiente: ${pesos(pendiente)}. Se registra como orden de pago, con transferencia o efectivo.` }),
    f);
  // Los datos del proveedor para copiar al home banking, siempre a la vista (Fer, 12/12/2026: con una caja elegida por defecto no
  // aparecían); si faltan, dónde cargarlos, sólo al pagar desde un banco.
  const tr = el('div', {});
  const pintarTr = () => {
    const c = usables.find(x => x.id === cuenta.value);
    const d = datosTransferencia(prov);
    tr.replaceChildren(...(d ? [d] : !c || c.tipo === 'caja' ? [] : [el('p', { className: 'ayuda', style: 'margin:0 0 12px' },
      'El proveedor no tiene CBU ni alias cargados. ', el('a', { href: 'proveedores.html', textContent: 'Cargalos en Proveedores' }), '.')]));
  };
  cuenta.addEventListener('change', pintarTr);
  f.append(el('div', { className: 'fila' }, el('label', {}, 'Sale de *', cuenta)), tr,
    el('div', { className: 'fila' }, el('label', {}, 'Importe *', importe), el('label', {}, 'Fecha', fechaI)),
    el('div', { className: 'fila' }, el('label', {}, 'Referencia', ref)),
    el('div', { className: 'acciones' }, btn, el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.close() }), m),
    el('p', { className: 'ayuda' }, 'Con cheque o retenciones: ', el('a', { href: completa, textContent: 'orden de pago completa' }), '.'));
  f.onsubmit = async e => {
    e.preventDefault(); btn.disabled = true; m.textContent = 'Registrando…'; m.className = 'msg';
    try {
      // Varias: lo pagado (en pesos enteros) se reparte de la más vieja a la más nueva, cada una hasta su pendiente (sin pasarlo:
      // al peso, para abajo). Lo que sobre queda a cuenta en la orden de pago.
      let aplicaciones = null;
      if (varias) {
        const t = importe.value.trim().replace(/\./g, '');
        if (!/^\d+$/.test(t)) { m.textContent = 'El importe va en pesos enteros (por ejemplo 20.000).'; m.className = 'msg mal'; btn.disabled = false; return; }
        let resto = BigInt(t);
        aplicaciones = [];
        for (const c of comprobantes) {
          if (resto <= 0n) break;
          const tope = centavos(c.pendiente) / 100n, a = resto < tope ? resto : tope;
          if (a > 0n) aplicaciones.push({ comprobante_id: c.id, importe: String(a) });
          resto -= a;
        }
      }
      const id = await pagarComprobante({ proveedor_id, comprobante_id, cuenta: usables.find(x => x.id === cuenta.value),
        importe: importe.value, fecha: fechaI.value, referencia: ref.value, aplicaciones });
      dlg.close(); if (alPagar) alPagar(id);
    } catch (err) { m.textContent = err.message; m.className = 'msg mal'; }
    finally { btn.disabled = false; }
  };
  dlg.addEventListener('close', () => dlg.remove());
  pintarTr();
  document.body.append(dlg); dlg.showModal(); importe.focus();
}

// Datos para transferir a un proveedor (banco, titular, CBU o CVU, alias), cada uno con "Copiar". Devuelve null si no tiene
// CBU ni alias cargados.
function cbuFmt(c) { return c && c.length === 22 ? c.slice(0, 8) + ' ' + c.slice(8) : c || ''; }
function datosTransferencia(p) {
  if (!p || (!p.cbu && !p.alias)) return null;
  const copiar = (valor, b) => {
    const listo = () => { b.textContent = 'Copiado'; setTimeout(() => { b.textContent = 'Copiar'; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(valor).then(listo, () => prompt('Copialo de acá:', valor));
    else prompt('Copialo de acá:', valor);
  };
  const fila = (t, v, valorCopia) => {
    const b = valorCopia ? el('button', { type: 'button', className: 'chico', textContent: 'Copiar' }) : null;
    if (b) b.onclick = () => copiar(valorCopia, b);
    return [el('dt', { textContent: t }), el('dd', { className: b ? '' : 'solo', textContent: v }), ...(b ? [b] : [])];
  };
  return el('dl', { className: 'datos-tr' },
    ...(p.banco ? fila('Banco', p.banco) : []),
    ...(p.titular ? fila('Titular', p.titular) : []),
    ...(p.cbu ? fila(p.cbu.startsWith('000') ? 'CVU' : 'CBU', cbuFmt(p.cbu), p.cbu) : []),
    ...(p.alias ? fila('Alias', p.alias, p.alias) : []));
}

// ── Proveedor nuevo sin salir de la pantalla ────────────────────────────────────────────────
// Desde la factura o la compra: lo mínimo para cargarlo (el resto, en Proveedores). Devuelve el
// proveedor creado, o null si se canceló.
function nuevoProveedor(nombreInicial = '') {
  return new Promise(resolve => {
    const f = el('form', { novalidate: true });
    const nombre = el('input', { name: 'nombre', maxLength: 120, value: nombreInicial, placeholder: 'como se lo conoce' }), cuit = el('input', { name: 'cuit', placeholder: '30-12345678-9' });
    const rs = el('input', { name: 'razon_social', maxLength: 160, placeholder: 'la que figura en la factura' }), rsEt = el('span', { textContent: 'Razón social' });
    cuit.addEventListener('input', () => { rsEt.textContent = cuit.value.trim() ? 'Razón social *' : 'Razón social'; });
    const cond = el('select', { name: 'condicion_iva' }), plazo = el('input', { name: 'plazo', inputMode: 'numeric', placeholder: 'sin plazo' });
    opciones(cond, [['responsable_inscripto', 'Responsable inscripto'], ['monotributo', 'Monotributo'], ['exento', 'Exento'], ['no_categorizado', 'No categorizado']], null, 'Sin indicar');
    const m = el('span', { className: 'msg' }), btn = el('button', { type: 'submit', className: 'prim', textContent: 'Crear proveedor' });
    let creado = null;
    const dlg = el('dialog', {}, el('h2', { textContent: 'Nuevo proveedor' }), f);
    f.append(el('div', { className: 'fila' }, el('label', {}, 'Nombre comercial *', nombre)),
      el('div', { className: 'fila' }, el('label', {}, 'CUIT', cuit), el('label', {}, 'Condición frente al IVA', cond)),
      el('div', { className: 'fila' }, el('label', {}, rsEt, rs)),
      el('div', { className: 'fila' }, el('label', {}, 'Plazo de pago (días)', plazo)),
      el('div', { className: 'acciones' }, btn, el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.close() }), m),
      el('p', { className: 'ayuda', textContent: 'Contacto, teléfono y notas se completan después en Proveedores.' }));
    f.onsubmit = async e => {
      e.preventDefault();
      if (cuit.value.trim() && !rs.value.trim()) { m.textContent = 'Con CUIT, cargá también la razón social.'; m.className = 'msg mal'; return rs.focus(); }
      btn.disabled = true;
      try {
        const body = { nombre: nombre.value, razon_social: rs.value, cuit: cuit.value, condicion_iva: cond.value, plazo_pago_dias: plazo.value };
        const { id } = await api('proveedores', { method: 'POST', body });
        creado = { id, ...body, cuit: cuit.value.replace(/\D/g, '') || null, plazo_pago_dias: plazo.value || null, activo: true };
        dlg.close();
      } catch (err) { m.textContent = err.message; m.className = 'msg mal'; }
      finally { btn.disabled = false; }
    };
    dlg.addEventListener('close', () => { dlg.remove(); resolve(creado); });
    document.body.append(dlg); dlg.showModal(); nombre.focus();
  });
}

// Cuenta bancaria nueva sin salir de la pantalla (Medios de pago, "Deposita en"): lo mínimo; el resto se edita en Cuentas.
// Devuelve la cuenta creada ({ id, nombre, tipo, sede_id, activa }) o null.
function nuevaCuentaBanco() {
  return new Promise(async resolve => {
    let sociedades = [];
    try { ({ sociedades } = await api('sociedades')); } catch { /* sin sociedades, la cuenta queda en el grupo */ }
    const f = el('form', { novalidate: true });
    const nombre = el('input', { name: 'nombre', placeholder: 'Santander SORELLE' }), soc = el('select', { name: 'sociedad_id' });
    const banco = el('input', { name: 'banco' }), numero = el('input', { name: 'numero' });
    const cbu = el('input', { name: 'cbu', inputMode: 'numeric', maxLength: 22 }), alias = el('input', { name: 'alias' });
    opciones(soc, sociedades.filter(x => x.activa).map(x => [x.id, x.nombre]), null, 'Grupo (sin sociedad)');
    const m = el('span', { className: 'msg' }), btn = el('button', { type: 'submit', className: 'prim', textContent: 'Crear cuenta' });
    let creada = null;
    const dlg = el('dialog', {}, el('h2', { textContent: 'Nueva cuenta bancaria' }), f);
    f.append(el('div', { className: 'fila' }, el('label', {}, 'Nombre *', nombre), el('label', {}, 'Sociedad', soc)),
      el('div', { className: 'fila' }, el('label', {}, 'Banco', banco), el('label', {}, 'Número de cuenta', numero)),
      el('div', { className: 'fila' }, el('label', {}, 'CBU', cbu), el('label', {}, 'Alias', alias)),
      el('div', { className: 'acciones' }, btn, el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.close() }), m),
      el('p', { className: 'ayuda', textContent: 'Se edita después en Configuración, Cuentas.' }));
    f.onsubmit = async e => {
      e.preventDefault(); btn.disabled = true;
      try {
        const body = { nombre: nombre.value, tipo: 'banco', sociedad_id: soc.value, banco: banco.value, numero: numero.value, cbu: cbu.value, alias: alias.value, activa: true };
        const { id } = await api('fin/cuentas', { method: 'POST', body });
        creada = { id, nombre: body.nombre.trim(), tipo: 'banco', sociedad_id: soc.value || null, activa: true };
        dlg.close();
      } catch (err) { m.textContent = err.message; m.className = 'msg mal'; }
      finally { btn.disabled = false; }
    };
    dlg.addEventListener('close', () => { dlg.remove(); resolve(creada); });
    document.body.append(dlg); dlg.showModal(); nombre.focus();
  });
}

// ── Período de los tableros ─────────────────────────────────────────────────────────────────
// Todos los tableros eligen las fechas igual (pedido de Fer, 16/11/2026): Ayer, 7 días, Este mes, Mes anterior, Este año, Año anterior
// y Fechas. `tope` es el último día que se muestra: hoy, o ayer donde el día en curso no está (las ventas no se traen hasta que
// termina). Devuelve [desde, hasta] en AAAA-MM-DD, o null para "Fechas".
const PERIODOS = ['ayer', '7', 'mes', 'mesant', 'anio', 'anioant'];
function rangoPeriodo(p, tope = hoy()) {
  const corrido = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const h = hoy(), ay = corrido(h, -1), max = (a, b) => a > b ? a : b;
  if (p === 'ayer') return [ay, ay];
  if (p === '7') return [corrido(tope, -6), tope];
  if (p === 'mes') { const d = h.slice(0, 8) + '01'; return [d, max(d, tope)]; }
  if (p === 'mesant') { const fin = corrido(h.slice(0, 8) + '01', -1); return [fin.slice(0, 8) + '01', fin]; }
  if (p === 'anio') { const d = h.slice(0, 4) + '-01-01'; return [d, max(d, tope)]; }
  if (p === 'anioant') { const a = Number(h.slice(0, 4)) - 1; return [`${a}-01-01`, `${a}-12-31`]; }
  return null;
}
// Lo que arranca el 1 de enero y dura más de un mes se compara con el mismo tramo del año anterior; lo demás, con el período anterior
// de la misma duración. (Ventas compara en semanas enteras, en el servidor; el estado de resultados, mes contra mes.)
function anteriorPeriodo(desde, hasta) {
  const corrido = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const dias = Math.round((Date.parse(hasta) - Date.parse(desde)) / 864e5) + 1;
  if (desde.endsWith('-01-01') && dias > 31) {
    const menos = f => { const a = String(Number(f.slice(0, 4)) - 1); return f.slice(5) === '02-29' ? a + '-02-28' : a + f.slice(4); };
    return [menos(desde), menos(hasta)];
  }
  return [corrido(desde, -dias), corrido(desde, -1)];
}

// ── Lista de valores con búsqueda ───────────────────────────────────────────────────────────
// El <select> nativo sólo salta por la primera letra; con listas largas (rubros, proveedores) se escribe una parte del nombre y se
// filtra por lo que contiene, en cualquier lugar, sin acentos ni mayúsculas (pedido de Fer, 15/11/2026). El select queda oculto
// adentro y sigue siendo el dato: la pantalla lee `select.value` y escucha su "change" como siempre. Las opciones especiales
// (valor que empieza con "__": "Nuevo: …", "+ Agregar … nuevo…") se muestran siempre. Devuelve el contenedor para ponerlo en la
// pantalla. Si la pantalla cambia el valor por código (`select.value = …`, `selectedIndex`, reset del formulario), el texto se
// actualiza solo; si oculta el select (hidden o display:none), se oculta la caja.
// Todas las listas de valores largas lo toman solas (pedido de Fer, 18/11/2026: "esto tendría que funcionar así para todas las LOV"):
// ver `autoCombos` abajo.
const _descValor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const _descIndice = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
function comboBuscable(select) {
  if (select._caja) return select._caja;
  const sinAc = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const vacio = () => [...select.options].find(o => o.value === '');
  const inp = el('input', { type: 'text', autocomplete: 'off', spellcheck: false, className: 'cb-texto' });
  inp.setAttribute('role', 'combobox'); inp.setAttribute('aria-expanded', 'false'); inp.setAttribute('aria-autocomplete', 'list');
  // El nombre del campo: el aria-label del select o el texto de su etiqueta (sin las opciones).
  const lbl = select.labels && select.labels[0];
  const nombreCampo = select.getAttribute('aria-label') || (lbl ? [...lbl.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ').replace(/\s+/g, ' ').replace(/\*/g, '').trim() : '');
  if (nombreCampo) inp.setAttribute('aria-label', nombreCampo);
  const lista = el('ul', { className: 'cb-lista', role: 'listbox', hidden: true });
  // Si el select ya está en la pantalla, el contenedor toma su lugar.
  const lugar = select.parentNode ? document.createComment('cb') : null;
  if (lugar) select.replaceWith(lugar);
  const caja = el('span', { className: 'cb' }, select, inp, lista);
  // El ancho que la pantalla le dio al select pasa a la caja.
  for (const k of ['width', 'minWidth', 'maxWidth', 'flex']) if (select.style[k]) { caja.style[k] = select.style[k]; select.style[k] = ''; }
  if (lugar) lugar.replaceWith(caja);
  // Visible o no según lo que la pantalla haga con el select (el select en sí queda siempre oculto, por clase).
  const visible = () => { caja.hidden = select.hidden || select.style.display === 'none'; };
  visible();
  select.classList.add('cb-sel'); select.tabIndex = -1;
  let items = [], act = -1, escrito = '';
  const sync = () => {
    const o = select.selectedOptions[0];
    inp.value = o && o.value ? o.textContent : '';
    inp.placeholder = (vacio() || {}).textContent || '';
    inp.disabled = select.disabled;
  };
  const ubicar = () => {
    const r = inp.getBoundingClientRect(), abajo = innerHeight - r.bottom;
    Object.assign(lista.style, { left: r.left + 'px', minWidth: r.width + 'px', maxWidth: Math.max(r.width, 360) + 'px' });
    if (abajo < 220 && r.top > abajo) { lista.style.top = ''; lista.style.bottom = (innerHeight - r.top + 2) + 'px'; lista.style.maxHeight = Math.min(300, r.top - 8) + 'px'; }
    else { lista.style.bottom = ''; lista.style.top = (r.bottom + 2) + 'px'; lista.style.maxHeight = Math.min(300, abajo - 8) + 'px'; }
  };
  const marcar = i => {
    act = i; items.forEach((li, j) => li.classList.toggle('act', j === i));
    if (items[i]) { items[i].scrollIntoView({ block: 'nearest' }); inp.setAttribute('aria-activedescendant', items[i].id); }
  };
  const abrir = filtro => {
    const q = sinAc(filtro);
    // Una opción puede traer más texto donde buscar (data-buscar: la razón social y el CUIT de un proveedor; Fer, 09/12/2026).
    const ops = [...select.options].filter(o => o.value && !o.disabled && (o.value.startsWith('__') || !q || sinAc(o.textContent).includes(q) || sinAc(o.dataset.buscar).includes(q)));
    items = ops.map((o, i) => {
      const li = el('li', { role: 'option', id: `cb-${Math.random().toString(36).slice(2)}`, className: o.value.startsWith('__') ? 'esp' : '' });
      const t = o.textContent, k = q ? sinAc(t).indexOf(q) : -1;
      if (k >= 0 && !o.value.startsWith('__')) li.append(t.slice(0, k), el('mark', { textContent: t.slice(k, k + q.length) }), t.slice(k + q.length));
      else li.textContent = t;
      // Encontrada por lo otro: se muestra qué coincidió, en gris.
      if (q && k < 0 && o.dataset.buscar) li.append(' ', el('small', { className: 'cb-extra', textContent: o.dataset.buscar }));
      if (o.value === select.value) li.setAttribute('aria-selected', 'true');
      li.dataset.v = o.value;
      li.onmousedown = e => { e.preventDefault(); elegir(o.value); };
      return li;
    });
    const reales = ops.filter(o => !o.value.startsWith('__')).length;
    lista.replaceChildren(...(q && !reales ? [el('li', { className: 'nada', textContent: 'No hay coincidencias' })] : []), ...items);
    lista.hidden = false; inp.setAttribute('aria-expanded', 'true'); ubicar();
    const i = items.findIndex(li => q ? !li.classList.contains('esp') : li.dataset.v === select.value);
    marcar(i >= 0 ? i : q ? -1 : 0);
  };
  const cerrar = () => { lista.hidden = true; inp.setAttribute('aria-expanded', 'false'); act = -1; };
  const elegir = v => {
    // Lo que se escribió queda para el alta ("+ Agregar … nuevo…" abre con ese nombre).
    select.dataset.buscado = escrito.trim();
    cerrar();
    if (v !== select.value) {
      select.value = v;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sync();
  };
  inp.addEventListener('focus', () => { escrito = ''; inp.select(); abrir(''); });
  inp.addEventListener('click', () => { if (lista.hidden) abrir(''); });
  inp.addEventListener('input', () => { escrito = inp.value; abrir(inp.value); });
  inp.addEventListener('blur', () => {
    if (lista.hidden) return;
    cerrar();
    if (!inp.value.trim() && vacio() && select.value) elegir(''); else sync();
  });
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (lista.hidden) return abrir('');
      marcar(Math.max(0, Math.min(items.length - 1, act + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if (e.key === 'Enter') {
      if (lista.hidden) return;
      e.preventDefault();
      if (items[act]) elegir(items[act].dataset.v);
    } else if (e.key === 'Escape' && !lista.hidden) { e.preventDefault(); e.stopPropagation(); cerrar(); sync(); }
    else if (e.key === 'Tab' && !lista.hidden && items[act] && inp.value !== (select.selectedOptions[0] || {}).textContent && !items[act].classList.contains('esp')) elegir(items[act].dataset.v);
  });
  addEventListener('scroll', e => { if (!lista.hidden && !lista.contains(e.target)) ubicar(); }, true);
  addEventListener('resize', () => { if (!lista.hidden) ubicar(); });
  select.addEventListener('change', sync);
  new MutationObserver(() => { visible(); sync(); }).observe(select, { attributes: true, attributeFilter: ['disabled', 'hidden', 'style'], childList: true, subtree: true });
  Object.defineProperty(select, 'value', { configurable: true, get() { return _descValor.get.call(this); }, set(v) { _descValor.set.call(this, v); sync(); } });
  Object.defineProperty(select, 'selectedIndex', { configurable: true, get() { return _descIndice.get.call(this); }, set(v) { _descIndice.set.call(this, v); sync(); } });
  if (select.form) select.form.addEventListener('reset', () => setTimeout(sync));
  select.focus = () => inp.focus();
  select._sync = sync; select._caja = caja;
  sync();
  return caja;
}

// Toda lista de valores con muchas opciones (8 o más) o con "+ Agregar … nuevo…" pasa a ser una lista con búsqueda, también las
// que se arman o se llenan después. Las cortas (sí/no, letra, condición de IVA) quedan nativas: en el celular se eligen más rápido.
// Una pantalla que necesite el select nativo le pone data-nativo.
const COMBO_DESDE = 8;
function autoCombo(s) {
  if (s._caja || s.multiple || s.size > 1 || s.dataset.nativo !== undefined || !s.isConnected) return;
  const ops = [...s.options];
  if (ops.some(o => o.value === '__alta') || ops.filter(o => o.value && !o.value.startsWith('__')).length >= COMBO_DESDE) comboBuscable(s);
}
(function autoCombos() {
  document.querySelectorAll('select').forEach(autoCombo);
  new MutationObserver(ms => {
    for (const m of ms) {
      if (m.target.tagName === 'SELECT') autoCombo(m.target);
      else if (m.target.parentElement && m.target.parentElement.tagName === 'SELECT') autoCombo(m.target.parentElement);
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'SELECT') autoCombo(n);
        else if (n.firstElementChild && n.tagName !== 'LI' && n.tagName !== 'OPTION') n.querySelectorAll('select').forEach(autoCombo);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();

// ── Imprimir o guardar en PDF (pedido de Fer, 03/12/2026: las pantallas con mucho detalle, como los cobros que no aparecen en
// el extracto) ───────────────────────────────────────────────────────────────────────────────────
// `imprimir(nodo, titulo)` abre una ventana con una copia de lo que se ve, sin botones ni campos, en tema claro, y abre el diálogo
// de impresión del navegador (ahí se elige "Guardar como PDF"). `botonImprimir(fuente, titulo)` da el ícono; `fuente` es el nodo o
// una función que lo arma (así se imprime la lista entera aunque en pantalla se vean las primeras). Los paneles laterales
// (`dialog.panel-lado`) lo traen solo; `data-sin-imprimir` en el panel lo evita.
const ICONO_IMPRIMIR = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/></svg>';
function imprimir(nodo, titulo) {
  if (!nodo) return;
  // Se imprime en la misma página (una ventana aparte la bloquean los navegadores y tiene que volver a cargar estilos y
  // fuentes): una copia limpia en #imp-area y, mientras se imprime, sólo eso se ve (`body.imprimiendo`, en comun.css).
  const copia = el('div', { className: 'imp-cuerpo' });
  copia.append(...[...(nodo.tagName === 'DIALOG' ? nodo.childNodes : [nodo])].map(n => n.cloneNode(true)));
  copia.querySelectorAll('button, input, select, textarea, [hidden], .cb-lista, .no-imprimir, script').forEach(x => x.remove());
  copia.querySelectorAll('details').forEach(x => { if (!x.open) [...x.children].forEach(h => { if (h.tagName !== 'SUMMARY') h.remove(); }); });
  // Un título que ya está en lo copiado no se repite.
  const h = copia.querySelector('h2, h3');
  const tit = titulo || (h ? h.textContent.trim() : document.title);
  if (h && h.textContent.trim() === tit) h.remove();
  const ahora = new Date().toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' });
  document.getElementById('imp-area')?.remove();
  const area = el('div', { id: 'imp-area' },
    el('header', { className: 'imp-cab' }, el('h1', { textContent: tit }), el('small', { textContent: 'ClauLogic · ' + ahora })), copia);
  document.body.append(area);
  const tituloAntes = document.title, temaAntes = document.documentElement.dataset.tema;
  document.title = tit;   // el nombre que propone "Guardar como PDF"
  document.documentElement.dataset.tema = 'claro';
  document.body.classList.add('imprimiendo');
  const fin = () => {
    window.removeEventListener('afterprint', fin);
    area.remove(); document.body.classList.remove('imprimiendo'); 
    document.title = tituloAntes;
    if (temaAntes) document.documentElement.dataset.tema = temaAntes; else delete document.documentElement.dataset.tema;
  };
  window.addEventListener('afterprint', fin);
  setTimeout(() => { window.print(); if (!('onafterprint' in window)) fin(); }, 50);
}
function botonImprimir(fuente, titulo) {
  const b = el('button', { type: 'button', className: 'imprimir-btn', title: 'Imprimir o guardar en PDF' });
  b.innerHTML = ICONO_IMPRIMIR; b.setAttribute('aria-label', 'Imprimir o guardar en PDF');
  b.onclick = ev => { ev.stopPropagation(); imprimir(typeof fuente === 'function' ? fuente() : fuente, typeof titulo === 'function' ? titulo() : titulo); };
  return b;
}
(function imprimirEnPaneles() {
  const poner = () => document.querySelectorAll('dialog.panel-lado:not([data-sin-imprimir])').forEach(d => {
    if (d._imprimir) return;
    d._imprimir = true;
    const b = botonImprimir(d);
    const cerrar = d.querySelector('.cerrar-x');
    if (cerrar) { b.classList.add('flota'); cerrar.after(b); return; }   // después de cerrar: el foco al abrir sigue yendo a cerrar
    const otro = [...d.querySelectorAll('button')].find(x => /^cerrar$/i.test(x.textContent.trim()));
    if (otro) otro.before(b); else { b.classList.add('flota'); d.prepend(b); }
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', poner); else poner();
})();

// ── "Agregar nuevo…" al final de una lista de valores ───────────────────────────────────────
// Si el dato que falta no está en la lista (un proveedor, una categoría), la última opción lo da de
// alta sin salir de la pantalla. `alta` devuelve [id, texto] del nuevo, o null si se canceló (vuelve a
// lo que estaba elegido). La pantalla recibe el "change" ya con el nuevo elegido.
const ALTA = '__alta';
function opcionesConAlta(select, items, valor, vacio, { texto, alta }) {
  opciones(select, items, valor, vacio);
  select.append(el('option', { value: ALTA, textContent: texto }));
  select.dataset.previo = select.value;
  if (select.dataset.conAlta) return;
  select.dataset.conAlta = '1';
  select.addEventListener('change', async e => {
    if (select.value !== ALTA) { select.dataset.previo = select.value; return; }
    e.stopImmediatePropagation();
    select.value = select.dataset.previo || '';
    const nuevo = await select._alta();
    if (!nuevo) return;
    // Si ya estaba (el alta encontró uno existente), no se repite.
    if (![...select.options].some(o => o.value === String(nuevo[0])))
      select.insertBefore(el('option', { value: nuevo[0], textContent: nuevo[1] }), select.querySelector(`option[value="${ALTA}"]`));
    select.value = select.dataset.previo = nuevo[0];
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, true);
  select._alta = alta;
}
// Lo de siempre para proveedores: la lista y, al final, "Agregar proveedor nuevo…". `alAgregar` recibe el
// proveedor creado (para sumarlo a la lista de la pantalla).
function opcionesProveedor(select, proveedores, valor, vacio, alAgregar) {
  opcionesConAlta(select, proveedores.map(p => [p.id, p.nombre]), valor, vacio, { texto: '+ Agregar proveedor nuevo…',
    alta: async () => { const p = await nuevoProveedor(); if (!p) return null; if (alAgregar) alAgregar(p); return [p.id, p.nombre]; } });
  // La búsqueda encuentra al proveedor también por su razón social o su CUIT (Fer, 09/12/2026).
  const extra = new Map(proveedores.map(p => [String(p.id), buscarProveedor(p)]));
  for (const o of select.options) { const x = extra.get(o.value); if (x) o.dataset.buscar = x; }
}
const buscarProveedor = p => [p.razon_social && p.razon_social.trim().toLowerCase() !== String(p.nombre || '').trim().toLowerCase() ? p.razon_social : '',
  p.cuit ? 'CUIT ' + p.cuit : ''].filter(Boolean).join(' · ');

// ── Producto nuevo sin salir de la pantalla ─────────────────────────────────────────────────
// Lo mínimo para empezar a comprarlo: nombre, categoría, unidad, perecedero e IVA. El SKU lo genera la
// base con el prefijo de la categoría; presentaciones, foto y el resto, después en Productos.
// Devuelve el producto (como lo da el listado) o null.
const NUEVO_PRODUCTO = '+ Crear producto nuevo';
function nuevoProducto(nombreInicial = '') {
  return new Promise(async resolve => {
    const f = el('form', { novalidate: true });
    const nombre = el('input', { name: 'nombre', maxLength: 120, value: nombreInicial === NUEVO_PRODUCTO ? '' : nombreInicial });
    const cat = el('select', { name: 'categoria_id' }), unidad = el('select', { name: 'unidad_base' }), iva = el('select', { name: 'alicuota_iva' });
    const perec = el('input', { type: 'checkbox', name: 'perecedero', checked: true });
    let { categorias } = await api('categorias');
    opcionesConAlta(cat, categorias.filter(c => c.activa).map(c => [c.id, c.nombre]), null, 'Elegir…', { texto: '+ Agregar categoría nueva…',
      alta: async () => { const n = prompt('Nombre de la categoría nueva'); if (!n || !n.trim()) return null;
        try { const { categoria } = await api('categorias', { method: 'POST', body: { nombre: n } }); return [categoria.id, categoria.nombre]; }
        catch (e) { alert(e.message); return null; } } });
    opciones(unidad, [['g', 'Peso (se lleva en gramos)'], ['ml', 'Volumen (se lleva en mililitros)'], ['u', 'Unidades']], 'g');
    opciones(iva, [['21', 'IVA 21%'], ['10.5', 'IVA 10,5%'], ['', 'Exento o no gravado']], '21');
    const m = el('span', { className: 'msg' }), btn = el('button', { type: 'submit', className: 'prim', textContent: 'Crear producto' });
    let creado = null;
    const dlg = el('dialog', {}, el('h2', { textContent: 'Producto nuevo' }), f);
    f.append(el('div', { className: 'fila' }, el('label', {}, 'Nombre *', nombre)),
      el('div', { className: 'fila' }, el('label', {}, 'Categoría *', cat), el('label', {}, 'Se mide en *', unidad)),
      el('div', { className: 'fila' }, el('label', {}, 'IVA habitual', iva)),
      el('label', { className: 'check' }, perec, 'Perecedero (se maneja por lote con vencimiento)'),
      el('div', { className: 'acciones' }, btn, el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.close() }), m),
      el('p', { className: 'ayuda', textContent: 'El SKU se genera solo. Presentaciones, código de barras y foto se completan después en Productos.' }));
    f.onsubmit = async e => {
      e.preventDefault(); btn.disabled = true;
      try {
        const { id } = await api('productos', { method: 'POST', body: { codigo: '', nombre: nombre.value, categoria_id: cat.value,
          unidad_base: unidad.value, perecedero: perec.checked, alicuota_iva: iva.value, presentaciones: [] } });
        catalogo._p = null;
        creado = (await catalogo.productos()).find(p => p.id === id) || null;
        dlg.close();
      } catch (err) { m.textContent = err.message; m.className = 'msg mal'; }
      finally { btn.disabled = false; }
    };
    dlg.addEventListener('close', () => { dlg.remove(); resolve(creado); });
    document.body.append(dlg); dlg.showModal(); nombre.focus();
  });
}

// ── Tablas que en el celular se leen como tarjetas ──────────────────────────────────────────
// Con la clase `movil`, cada fila pasa a ser una tarjeta y cada celda lleva el título de su columna
// (data-label, lo pone esta función a partir del encabezado). Se llama después de llenar la tabla.
// Columnas ordenables (Fer, 27/12/2026): un th con data-orden="<campo>" se toca (o Enter) para ordenar por ese campo, y otra vez para
// invertir; los números arrancan de mayor a menor. `estado` ({ campo, dir }) es de la pantalla, que ordena con ordenarPor y repinta en
// alCambiar. Lo vacío va siempre al final.
function columnasOrdenables(tabla, estado, alCambiar) {
  const ths = [...tabla.querySelectorAll('thead th[data-orden]')];
  const marcar = () => ths.forEach(th => th.setAttribute('aria-sort', th.dataset.orden !== estado.campo ? 'none' : estado.dir > 0 ? 'ascending' : 'descending'));
  for (const th of ths) {
    th.tabIndex = 0; th.title = 'Ordenar';
    const ir = () => { const c = th.dataset.orden; estado.dir = estado.campo === c ? -estado.dir : th.classList.contains('num') ? -1 : 1; estado.campo = c; marcar(); alCambiar(); };
    th.onclick = ir; th.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ir(); } };
  }
  marcar();
}
function ordenarPor(lista, valor, dir) {
  const vacio = v => v === null || v === undefined || v === '';
  return [...lista].sort((a, b) => {
    const x = valor(a), y = valor(b);
    if (vacio(x) || vacio(y)) return vacio(x) - vacio(y);
    return (typeof x === 'string' ? x.localeCompare(y, 'es', { sensitivity: 'base' }) : x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}
function etiquetarTabla(tabla) {
  const titulos = [...tabla.querySelectorAll('thead th')].map(th => th.textContent.trim());
  tabla.querySelectorAll('tbody tr').forEach(tr => [...tr.children].forEach((td, i) => { if (titulos[i]) td.dataset.label = titulos[i]; }));
}

// ── Medios de pago del grupo ────────────────────────────────────────────────────────────────
const TIPO_OP = { efectivo: 'Efectivo', transferencia: 'Transferencia', qr: 'Pago QR', debito: 'Tarjeta de débito', credito: 'Tarjeta de crédito', online: 'Pago online', otro: 'Otro' };
// La marca del procesador (lista fija): "Mercado Pago · QR" no depende del nombre de la cuenta de cobro de cada empresa. Donde hay
// que distinguir la cuenta (al asignar un medio en la ficha de una sede), conCuenta la agrega entre paréntesis.
const MARCA = { mercadopago: 'Mercado Pago', pago24: 'Pago24', fudo: 'Fudo Pagos', getnet: 'Getnet', pedidosya: 'PedidosYa', transferencia: 'Transferencia directa', otro: 'Otro' };
const etiquetaMedio = (m, conCuenta) => {
  const base = m.marca ? `${MARCA[m.marca]} · ${TIPO_OP[m.tipo_operacion]}` : m.procesador ? `${m.procesador} · ${TIPO_OP[m.tipo_operacion]}` : TIPO_OP[m.tipo_operacion];
  return conCuenta && m.procesador ? `${base} (${m.procesador})` : base;
};
// Alta rápida de un medio de pago: un procesador existente con un tipo nuevo, o un procesador nuevo
// (su cuenta a acreditar se crea sola). Devuelve [id, etiqueta] del medio.
// Con `sociedad` (la del local), sólo ofrece sus cuentas de cobro y la nueva nace en esa sociedad.
function nuevoMedioPago(sociedad = null) {
  return new Promise(async resolve => {
    const { procesadores: todos } = await api('fin/procesadores');
    const procesadores = sociedad ? todos.filter(p => !p.sociedad_id || p.sociedad_id === sociedad) : todos;
    const f2 = el('form', { novalidate: true }), proc = el('select'), nombre = el('input', { placeholder: 'Mercado Pago SORELLE' });
    const marca = el('select'); opciones(marca, Object.entries(MARCA), 'mercadopago');
    const tipo = el('select'); opciones(tipo, Object.entries(TIPO_OP).filter(([k]) => k !== 'efectivo'), 'qr');
    opciones(proc, procesadores.filter(p => p.activo).map(p => [p.id, p.nombre]), null, '— procesador nuevo —');
    const m = el('span', { className: 'msg' }); let hecho = null;
    const filaNombre = el('div', { className: 'fila' }, el('label', {}, 'Procesador *', marca), el('label', {}, 'Cuenta de cobro (nombre) *', nombre));
    proc.onchange = () => { filaNombre.hidden = !!proc.value; };
    const dlg = el('dialog', {}, el('h2', { textContent: 'Medio de pago nuevo' }), f2);
    f2.append(el('div', { className: 'fila' }, el('label', {}, 'Procesador', proc), el('label', {}, 'Tipo de operación *', tipo)), filaNombre,
      el('div', { className: 'acciones' }, el('button', { type: 'submit', className: 'prim', textContent: 'Agregar' }),
        el('button', { type: 'button', textContent: 'Cancelar', onclick: () => dlg.close() }), m),
      el('p', { className: 'ayuda', textContent: 'Un procesador nuevo acredita en su propia cuenta ("<nombre> a acreditar"), que se crea sola.' }));
    f2.onsubmit = async e => {
      e.preventDefault();
      try {
        const p = procesadores.find(x => x.id === proc.value);
        if (p) await api('fin/procesadores/' + p.id, { method: 'PUT', body: { nombre: p.nombre, marca: p.marca, cuenta_id: p.cuenta_id, cuenta_acredita_id: p.cuenta_acredita_id,
          activo: true, tipos: [...new Set([...p.tipos, tipo.value])] } });
        else await api('fin/procesadores', { method: 'POST', body: { nombre: nombre.value, marca: marca.value, tipos: [tipo.value], sociedad_id: sociedad } });
        const { medios: mediosPago } = await api('pos/medios-pago');
        const n = mediosPago.find(x => x.tipo_operacion === tipo.value && (p ? x.procesador_id === p.id : (x.procesador || '').toLowerCase() === nombre.value.trim().toLowerCase()));
        hecho = n ? [n.id, etiquetaMedio(n, true)] : null; dlg.close();
      } catch (err) { m.textContent = err.message; m.className = 'msg mal'; }
    };
    dlg.addEventListener('close', () => { dlg.remove(); resolve(hecho); });
    document.body.append(dlg); dlg.showModal();
  });
}


// ── Fechas en dd/mm/aaaa ─────────────────────────────────────────────────────────────────────
// El <input type="date"> muestra el formato del idioma del navegador (en un Chrome en inglés, mm/dd/aaaa: pedido de Fer,
// 01/11/2026). Cada uno se acompaña de un campo de texto dd/mm/aaaa y un botón que abre el calendario; el original queda
// oculto pero sigue teniendo el valor (AAAA-MM-DD), los eventos y los atributos, así las pantallas no cambian. También los
// que se crean después (MutationObserver).
(function () {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const aDMY = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : '';
  const aISO = t => {
    const m = String(t).trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/);
    if (!m) return null;
    const a = m[3].length === 2 ? '20' + m[3] : m[3], iso = `${a}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const d = new Date(iso + 'T12:00:00Z');
    return d.getUTCDate() === +m[1] && d.getUTCMonth() + 1 === +m[2] ? iso : null;
  };
  const ICONO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
  function mejorar(inp) {
    if (inp.dataset.dmy) return;
    inp.dataset.dmy = '1';
    const txt = document.createElement('input');
    Object.assign(txt, { type: 'text', inputMode: 'numeric', placeholder: 'dd/mm/aaaa', autocomplete: 'off', className: 'fecha-dmy' });
    txt.setAttribute('aria-label', inp.getAttribute('aria-label') || 'Fecha (dd/mm/aaaa)');
    const cal = document.createElement('button');
    Object.assign(cal, { type: 'button', className: 'fecha-cal', tabIndex: -1, innerHTML: ICONO });
    cal.setAttribute('aria-label', 'Abrir calendario');
    const caja = document.createElement('span');
    caja.className = 'fecha-caja';
    inp.parentNode.insertBefore(caja, inp);
    caja.append(txt, cal, inp);
    inp.classList.add('fecha-nativa'); inp.tabIndex = -1;
    const sinc = () => { txt.value = aDMY(desc.get.call(inp)); txt.disabled = cal.disabled = inp.disabled; txt.required = inp.required; txt.setCustomValidity(''); };
    // Lo que la pantalla escriba en el original se ve en el campo de texto.
    Object.defineProperty(inp, 'value', { configurable: true, get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); sinc(); } });
    const fijar = iso => {
      if (desc.get.call(inp) === iso) return;
      desc.set.call(inp, iso);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    };
    // Al tipear sólo números, las barras se ponen solas (01102026 -> 01/10/2026).
    txt.addEventListener('input', () => {
      const d = txt.value.replace(/\D/g, '');
      if (/^\d+$/.test(txt.value) && d.length >= 3) txt.value = d.length <= 4 ? `${d.slice(0, 2)}/${d.slice(2)}` : `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4, 8)}`;
    });
    txt.addEventListener('change', () => {
      const v = txt.value.trim();
      if (!v) { txt.setCustomValidity(''); return fijar(''); }
      const iso = aISO(v);
      const fuera = iso && ((inp.min && iso < inp.min) || (inp.max && iso > inp.max));
      if (!iso || fuera) {
        txt.setCustomValidity(!iso ? 'Fecha inválida: usá dd/mm/aaaa.' : `La fecha tiene que estar entre ${aDMY(inp.min) || 'el principio'} y ${aDMY(inp.max) || 'hoy'}.`);
        return txt.reportValidity();
      }
      txt.setCustomValidity(''); txt.value = aDMY(iso); fijar(iso);
    });
    inp.addEventListener('change', sinc); inp.addEventListener('input', sinc);   // elegida con el calendario
    cal.onclick = () => { try { inp.showPicker(); } catch { txt.focus(); } };
    if (inp.form) inp.form.addEventListener('reset', () => setTimeout(sinc));
    new MutationObserver(sinc).observe(inp, { attributes: true, attributeFilter: ['disabled', 'required'] });
    sinc();
  }
  const enRaiz = r => r.querySelectorAll && r.querySelectorAll('input[type="date"]').forEach(mejorar);
  new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => {
    if (n.nodeType !== 1) return;
    if (n.matches('input[type="date"]')) mejorar(n); else enRaiz(n);
  }))).observe(document.documentElement, { childList: true, subtree: true });
  enRaiz(document);
})();
