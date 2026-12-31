// Adaptador del portal de Pago24 (Traxion), para traer el extracto de la Cta. Cte. Disponible sin bajar el archivo.
//
// Pago24 no publica una API (Fer lo confirmó el 03/11/2026). El portal lo arma el servidor con un framework propio
// ("Ajaxifier"), relevado ese día con la sesión de Fer en su navegador:
//   · Todo pasa por un único endpoint, /tr4?_s=<sesión>&_k=<clave>. `_s` es fija durante la sesión; `_k` cambia en
//     cada respuesta y hay que tomar la nueva de los links o del formulario de la última. La única cookie es
//     SERVERID (afinidad del balanceador), que hay que mantener.
//   · Los campos se llaman con números que cambian en cada carga: cada uno se ubica por su etiqueta o su tipo.
//   · El login es un formulario (usuario, clave y botón, más un campo de texto sin nombre que no se manda). La página
//     carga reCAPTCHA: si lo muestra, desde el servidor no se puede entrar y el extracto sigue por archivo.
//
// Etapa 1 (esta): entrar y contar qué se ve después ("Probar conexión"), sin guardar nada. El recorrido hasta la
// pestaña, la búsqueda por fechas y el paginado se arman con lo que devuelva esta prueba desde el servidor.
const ESPERA_MS = 30000;
// La búsqueda por fechas (extracto y operaciones) y la descarga del CSV tardan según el movimiento del día: el 16/12/2026
// la cuenta 210973 tuvo 424 líneas y la búsqueda pasó los 30 s (el día anterior, 12 líneas, 7 s en total), así que la
// corrida automática y la manual fallaron con "no respondió a tiempo". Sólo esos pasos esperan más: el resto sigue en
// 30 s, para que un portal caído se note igual de rápido.
const ESPERA_BUSQUEDA_MS = 120000;
class ErrorPago24 extends Error {}

// Pago24 corta las conexiones desde fuera de Argentina (desde el 30/12/2026): el portal se pide por un túnel que abre una PC en
// Argentina (scripts/pc/tunel-claulogic.cmd, `ssh -R 8443:<portal>:443`) y que el relé del servidor (scripts/tunel_rele.js,
// servicio claulogic-tunel) acerca al contenedor. PAGO24_TUNEL=host:puerto (por defecto 172.18.0.1:8443, el servidor visto desde
// el contenedor); "no" para ir directo. Sólo pasa por ahí el host del portal: la PC reenvía a ése y a ningún otro.
const HOST_TUNEL = 'traxion.telerecargas.com.ar';
const TUNEL = process.env.PAGO24_TUNEL === 'no' ? null : (process.env.PAGO24_TUNEL || '172.18.0.1:8443');
const despachador = (() => {
  if (!TUNEL) return undefined;
  const { Agent, buildConnector } = require('undici');
  const [host, puerto] = TUNEL.split(':'), directo = buildConnector({});
  return new Agent({ connect: (o, cb) => o.hostname === HOST_TUNEL
    ? directo({ ...o, hostname: host, port: Number(puerto), servername: HOST_TUNEL }, cb) : directo(o, cb) });
})();
const porTunel = url => !!TUNEL && new URL(url).hostname === HOST_TUNEL;
const SIN_TUNEL = 'No se pudo conectar con el portal de Pago24 por el túnel: abrilo en la PC (tunel-claulogic.cmd) y volvé a intentar.';

// Lo mínimo de HTML que hace falta: atributos de una etiqueta y texto visible, sin dependencias.
const entidades = s => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const atributos = tag => Object.fromEntries([...tag.matchAll(/([a-zA-Z_:-][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)]
  .map(m => [m[1].toLowerCase(), entidades(m[3] ?? m[4] ?? m[5] ?? '')]));
const textoVisible = html => entidades(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const sinAcentos = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Una sesión del portal: las cookies (SERVERID) y la última página, de donde sale la próxima `_k`.
class Sesion {
  constructor(base) { this.base = base; this.cookies = new Map(); }
  async pedir(url, { method = 'GET', cuerpo, ajax, espera = ESPERA_MS } = {}) {
    let r;
    try {
      r = await fetch(new URL(url, this.base), { method, redirect: 'manual', dispatcher: despachador, signal: AbortSignal.timeout(espera), headers: {
        Accept: '*/*', 'User-Agent': 'Mozilla/5.0 (ClauLogic)',
        ...(this.cookies.size ? { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(cuerpo ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(ajax ? { 'X-Requested-With': ajax } : {}) }, body: cuerpo });
    } catch (e) {
      throw new ErrorPago24(e.name === 'TimeoutError' ? 'El portal de Pago24 no respondió a tiempo.'
        : porTunel(new URL(url, this.base).href) ? SIN_TUNEL : 'No se pudo conectar con el portal de Pago24.');
    }
    for (const c of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
      const [par] = c.split(';'), i = par.indexOf('=');
      if (i > 0) this.cookies.set(par.slice(0, i).trim(), par.slice(i + 1).trim());
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) return this.pedir(new URL(r.headers.get('location'), new URL(url, this.base)).href);
    const html = await r.text();
    if (!r.ok) throw new ErrorPago24(`El portal de Pago24 respondió ${r.status}.`);
    this.url = new URL(url, this.base).href; this.html = html;
    return html;
  }
}

// El formulario de entrada: el que tiene el campo de clave. Devuelve a dónde se manda y los campos con nombre.
function formularioDeEntrada(html) {
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const cuerpo = m[2];
    if (!/type\s*=\s*["']?password/i.test(cuerpo)) continue;
    const campos = [...cuerpo.matchAll(/<(input|button)\b[^>]*>/gi)].map(x => ({ etiqueta: x[1].toLowerCase(), ...atributos(x[0]) }));
    return { action: atributos(`<form ${m[1]}>`).action || '', campos, cuerpo };
  }
  return null;
}
const pideCaptcha = html => /class\s*=\s*["'][^"']*g-recaptcha|data-sitekey\s*=/i.test(html);

async function entrar(cred) {
  if (!cred.url) throw new ErrorPago24('Falta la dirección del portal de Pago24.');
  const s = new Sesion(cred.url);
  const inicio = await s.pedir(cred.url);
  const f = formularioDeEntrada(inicio);
  if (!f) throw new ErrorPago24('No se encontró el formulario de entrada en el portal de Pago24 (¿la dirección es la de la página de login?).');
  if (pideCaptcha(f.cuerpo)) throw new ErrorPago24('El portal de Pago24 pide un captcha para entrar: desde el servidor no se puede, el extracto sigue por archivo.');
  // Usuario: el primer campo de texto con nombre antes de la clave; clave: el de tipo password; el botón, con su valor.
  const conNombre = f.campos.filter(c => c.name);
  const iClave = conNombre.findIndex(c => (c.type || '').toLowerCase() === 'password');
  const usuario = conNombre.slice(0, iClave).reverse().find(c => c.etiqueta === 'input' && ['text', 'email', ''].includes((c.type || '').toLowerCase()));
  if (iClave < 0 || !usuario) throw new ErrorPago24('El formulario de entrada de Pago24 cambió: no se reconocen el usuario y la clave.');
  const datos = new URLSearchParams();
  for (const c of conNombre) {
    const tipo = (c.type || '').toLowerCase();
    if (c === usuario) datos.append(c.name, cred.usuario);
    else if (tipo === 'password') datos.append(c.name, cred.clave);
    else if (tipo === 'hidden') datos.append(c.name, c.value || '');
    else if (c.etiqueta === 'button' || ['submit', 'button'].includes(tipo)) datos.append(c.name, c.value || '');
  }
  const despues = await s.pedir(f.action || s.url, { method: 'POST', cuerpo: datos.toString(), ajax: 'Ajaxifier' });
  // Si vuelve el formulario con la clave, no entró: el motivo es el texto que muestre (usuario o clave, bloqueo, captcha).
  if (formularioDeEntrada(despues) || /type\s*=\s*["']?password/i.test(despues)) {
    if (pideCaptcha(despues)) throw new ErrorPago24('El portal de Pago24 pidió un captcha al entrar: desde el servidor no se puede, el extracto sigue por archivo.');
    const aviso = textoVisible(despues).match(/[^.]*(incorrect|invalid|inválid|bloquead|error|intente)[^.]*\.?/i);
    throw new ErrorPago24('Pago24 no aceptó el usuario o la clave' + (aviso ? `: "${aviso[0].trim().replace(/\.$/, '').slice(0, 160)}"` : '') + '.');
  }
  if (/codigo de (verificacion|seguridad)|token de seguridad|segundo factor|doble factor/.test(sinAcentos(textoVisible(despues))))
    throw new ErrorPago24('El portal de Pago24 pide un código de verificación al entrar: desde el servidor no se puede, el extracto sigue por archivo.');
  return s;
}

// Probar la conexión: entra y cuenta qué ve, para armar el resto del recorrido. Devuelve sólo textos de la pantalla
// (opciones del menú y pestañas): ni la sesión, ni las direcciones, ni importes.
async function probar(cred) {
  const s = await entrar(cred);
  const links = [...new Set([...s.html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map(m => textoVisible(m[1])).filter(t => t && t.length <= 60))];
  const cuentas = [...new Set((textoVisible(s.html).match(/\b\d{6}\b/g) || []))].slice(0, 5);
  return { mensaje: `Entró al portal de Pago24${cuentas.length ? ` (cuenta ${cuentas.join(', ')})` : ''}.${links.length ? ` Ve ${links.length} opciones` : ''}`
      + `${links.some(t => /disponible/i.test(t)) ? ', entre ellas la Cta. Cte. Disponible' : ''}${links.length ? '.' : ''}`,
    opciones: links.slice(0, 80), cuentas, tamano: s.html.length };
}

// ── Etapa 2: el extracto de la Cta. Cte. Disponible ──
// Recorrido relevado desde el servidor el 03/11/2026 con el usuario de CORTAFUEGO:
//   · "Financiero" es un link común del menú; su página tiene el formulario con las pestañas (links, cada uno trae su
//     fragmento de campos) y los botones Buscar y Limpiar.
//   · La pestaña Disponible trae Desde y Hasta (dd/mm/aaaa), Agrupar (casilla, no se manda), Dist/PV, Producto (1 = pesos)
//     y un buscador de cuenta (select2) que no se manda en el formulario: elegir una cuenta es un pedido aparte que la
//     deja guardada en la sesión. El usuario ve la cuenta de distribuidor y la del punto de venta: se elige la del punto
//     de venta.
//   · Buscar es un POST del formulario (el botón con valor vacío); la tabla viene paginada de a 100, pero "Exportar a
//     Excel" baja en realidad un CSV de todo el rango (reporte.csv, `;`, coma decimal, ISO-8859-1), con el saldo inicial
//     y el final: Fecha;Descripción;Contraparte;Débitos;Créditos;Saldo;Objs.;V.
const hrefDe = (html, re) => {
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) if (re.test(textoVisible(m[2]))) {
    const h = (m[1].match(/href\s*=\s*"([^"]*)"/i) || [])[1]; if (h) return entidades(h);
  }
  return null;
};
const sesionDe = html => { const m = html.match(/_s=([^&"']+)&(?:amp;)?_k=([^&"']+)/); return m ? { s: m[1], k: m[2] } : null; };
// El campo que sigue a una etiqueta ("Desde fecha:"): su nombre numérico.
const campoDe = (html, etiqueta) => { const i = html.search(etiqueta); if (i < 0) return null; const m = html.slice(i).match(/<(?:input|select)\b[^>]*name="(\d+)"/); return m && m[1]; };
const dmy = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const cambio = qué => new ErrorPago24(`El portal de Pago24 cambió (${qué}): el extracto sigue por archivo hasta adaptar la conexión.`);

// Un CSV con `;` (y comillas si algún campo las trae), como filas de texto.
function filasCSV(texto) {
  const filas = []; let fila = [], campo = '', comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (comillas) { if (ch === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (ch === '"') comillas = false; else campo += ch; }
    else if (ch === '"') comillas = true;
    else if (ch === ';') { fila.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && texto[i + 1] === '\n') i++; fila.push(campo); filas.push(fila); fila = []; campo = ''; }
    else campo += ch;
  }
  if (campo || fila.length) { fila.push(campo); filas.push(fila); }
  return filas.filter(f => f.some(c => c.trim()));
}
// Las filas del reporte en el formato que recibe la importación de extractos (como las mapea la pantalla: Objs. es la
// referencia, donde viene el número de operación al que se refiere un cargo o un impuesto).
function filasExtracto(csv) {
  const [cab, ...resto] = filasCSV(csv);
  const col = n => cab.findIndex(c => sinAcentos(c).replace(/[^a-z]/g, '') === n);
  const ix = { fecha: col('fecha'), concepto: col('descripcion'), debito: col('debitos'), credito: col('creditos'), saldo: col('saldo'), referencia: col('objs') };
  if (Object.values(ix).some(i => i < 0)) throw cambio('columnas del reporte');
  return resto.map(f => Object.fromEntries(Object.entries(ix).map(([k, i]) => [k, (f[i] || '').trim()])));
}

async function extracto(cred, desde, hasta) {
  const s = await entrar(cred);
  const fin = await s.pedir(hrefDe(s.html, /^Financiero$/) || (() => { throw cambio('no está Financiero en el menú'); })());
  const boton = (fin.match(/name="(\d+)"\s+value="Buscar"/) || [])[1];
  const hTab = hrefDe(fin, /Cta\.?\s*Cte\.?\s*Disponible/i);
  if (!boton || !hTab) throw cambio('la pantalla Financiero');
  const tab = await s.pedir(hTab);
  const ses = sesionDe(tab);
  const f = { desde: campoDe(tab, /Desde fecha/i), hasta: campoDe(tab, /Hasta fecha/i), dist: campoDe(tab, /Dist\/PV/i), producto: campoDe(tab, /Producto/i),
              oculto: (tab.match(/name="(\d+)"\s+type="hidden"/) || [])[1] };
  if (!ses || Object.values(f).some(x => !x)) throw cambio('la pestaña Cta. Cte. Disponible');
  // La cuenta: la del punto de venta (o la que diga la ficha, si hubiera más de una).
  const fuente = (tab.match(/\.select2\(\{[\s\S]*?"url":"[^"]*&(\d+)"/) || [])[1];
  const elegir = tab.match(/"data":\["_s=[^"]+","_k=[^"]+","(\d+)","(\d+)="\+encodeURIComponent\(evt\.params\.data\.id\)/);
  if (!fuente || !elegir) throw cambio('el buscador de cuenta');
  let lista;
  try { lista = JSON.parse(await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}&${fuente}&q=${encodeURIComponent(cred.cuenta || '')}&page=1`, { ajax: 'XMLHttpRequest' })); }
  catch (e) { if (e instanceof ErrorPago24) throw e; throw cambio('la lista de cuentas'); }
  const pvs = (lista.items || []).filter(g => /punto de venta/i.test(g.text || '')).flatMap(g => g.children || []);
  const cuenta = cred.cuenta ? pvs.find(x => String(x.text).startsWith(String(cred.cuenta))) : pvs.length === 1 ? pvs[0] : null;
  if (!cuenta) throw new ErrorPago24(pvs.length ? `El usuario de Pago24 tiene ${pvs.length} cuentas de punto de venta (${pvs.map(x => x.text).join(', ')}): falta indicar cuál.`
    : 'El usuario de Pago24 no tiene ninguna cuenta de punto de venta.');
  await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}&${elegir[1]}&${elegir[2]}=${encodeURIComponent(cuenta.id)}`, { ajax: 'XMLHttpRequest' });
  const cuerpo = new URLSearchParams({ [f.desde]: dmy(desde), [f.oculto]: '', [f.hasta]: dmy(hasta), [f.dist]: '', [f.producto]: '1', [boton]: '' });
  const res = await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}`, { method: 'POST', cuerpo: cuerpo.toString(), ajax: 'Ajaxifier', espera: ESPERA_BUSQUEDA_MS });
  const hExp = (res.match(/href="([^"]*)"[^>]*>(?:\s*<i[^>]*><\/i>)?\s*Exportar a Excel/i) || [])[1];
  if (!hExp) {
    const aviso = textoVisible(res).match(/[^.]*(no se encontr|sin datos|inv[aá]lid|error)[^.]*\.?/i);
    throw aviso ? new ErrorPago24(`Pago24 respondió: "${aviso[0].trim().slice(0, 160)}".`) : cambio('el resultado de la búsqueda');
  }
  // La descarga es un archivo común (no Ajaxifier), en ISO-8859-1.
  let r;
  try {
    r = await fetch(new URL(entidades(hExp), s.base), { dispatcher: despachador, signal: AbortSignal.timeout(ESPERA_BUSQUEDA_MS),
      headers: { Accept: '*/*', 'User-Agent': 'Mozilla/5.0 (ClauLogic)', Cookie: [...s.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
  } catch { throw new ErrorPago24(porTunel(s.base) ? SIN_TUNEL : 'No se pudo bajar el reporte de Pago24.'); }
  if (!r.ok) throw new ErrorPago24(`Pago24 respondió ${r.status} al bajar el reporte.`);
  const csv = Buffer.from(await r.arrayBuffer()).toString('latin1');
  if (!/^\s*Fecha;/i.test(csv)) throw cambio('el archivo exportado');
  return { cuenta: cuenta.text, filas: filasExtracto(csv) };
}

// ── Etapa 3: las operaciones (Reportes > Ventas > Por Filtros), con el detalle de cada una ──
// Relevado desde el servidor el 29/11/2026 con los usuarios de CORTAFUEGO (pedido de Fer: en "Pago24 Acepto" se cobra con crédito
// y con débito, y en Fudo todo queda como "Pago 24 Débito"):
//   · "Ventas" (Reportes) tiene las pestañas como links; "Por Filtros" trae su fragmento de campos (Desde y Hasta fecha, horas,
//     estado = Confirmada, …) y se busca con un POST del formulario (botón Buscar de la página). Sin casillas de agrupar, la tabla es
//     una fila por operación: Nro.Ope., Fecha ("28/11/2026 - 23:27:39"), Usuario, Tipo Operacion (Cobro), Estado, Importe y la lupa
//     ("Ver el registro"). Viene paginada de a 100: con más, se busca día por día.
//   · La lupa abre la consulta del cobro; su pestaña "Detalles" lista las operaciones atadas (Pago Cliente, Gasto Transaccion, cada
//     Liquidacion Impuesto con su código AR_IVA, AR_DCB…, y el Neto) y "Liquidacion" la forma de pago, la tasa y el plazo ("5,90% - 2
//     días hábiles"), la tarjeta y las cuotas, y la fecha de acreditación cuando ya se liquidó. Las pestañas "Datos" y "Transaccion"
//     son anclas de la misma página: pedirlas como dirección rompe la sesión.
//   · "Cancelar" (POST del formulario de la consulta) vuelve a la lista con links nuevos.
const linkReal = (html, re) => { const h = hrefDe(html, re); return h && !h.startsWith('#') ? h : null; };
const camposForm = html => {
  const out = [];
  for (const m of html.matchAll(/<(input|select)\b([^>]*)>([\s\S]*?<\/select>)?/gi)) {
    const a = atributos(`<x ${m[2]}>`);
    if (!a.name || ['checkbox', 'submit', 'image'].includes((a.type || '').toLowerCase())) continue;
    if (m[1].toLowerCase() === 'select') {
      const s = (m[3] || '').match(/<option\b[^>]*value="([^"]*)"[^>]*selected/i) || (m[3] || '').match(/<option\b[^>]*value="([^"]*)"/i);
      out.push([a.name, s ? s[1] : '']);
    } else out.push([a.name, a.value || '']);
  }
  return out;
};
const celdas = tr => [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
const importeAR = t => { const x = String(t || '').replace(/\s/g, ''); return /^-?[\d.]+(,\d+)?$/.test(x) ? x.replace(/\./g, '').replace(',', '.') : null; };
const isoDeDmy = t => { const m = String(t || '').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
// Las filas de la lista de operaciones, por el nombre de cada columna.
function filasVentas(html) {
  const i = html.indexOf('id="report"'); if (i < 0) return null;
  const rep = html.slice(i);
  const total = Number((textoVisible(rep.slice(0, 600)).match(/Datos:\s*(\d+)/) || [])[1] || 0);
  const cab = [...(rep.match(/<thead>([\s\S]*?)<\/thead>/i) || ['', ''])[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(m => sinAcentos(textoVisible(m[1])));
  const ix = n => cab.findIndex(c => c.replace(/[^a-z]/g, '') === n);
  const col = { nro: ix('nroope'), fecha: ix('fecha'), tipo: ix('tipooperacion'), estado: ix('estado'), importe: ix('importe') };
  if (cab.includes('total') && col.nro < 0) throw new ErrorPago24('El portal de Pago24 devolvió el resumen en lugar de la lista de operaciones.');
  if (Object.values(col).some(x => x < 0)) throw cambio('las columnas de la consulta de ventas');
  const filas = [];
  for (const tr of ((rep.match(/<tbody>([\s\S]*?)<\/tbody>/i) || ['', ''])[1].match(/<tr\b[\s\S]*?<\/tr>/gi) || [])) {
    const c = celdas(tr), t = k => textoVisible(c[col[k]] || '');
    const f = t('fecha').match(/(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}:\d{2}:\d{2})/);
    const ver = (tr.match(/title="Ver el registro"><a\b[^>]*href="([^"]*)"/i) || [])[1];
    if (!/^\d+$/.test(t('nro')) || !f) continue;
    filas.push({ operacion: t('nro'), momento: `${f[3]}-${f[2]}-${f[1]}T${f[4]}-03:00`, tipo: t('tipo'), estado: t('estado').replace(/\.\s*Nro:.*$/, '').trim(),
                 importe: importeAR(t('importe')), ver: ver ? entidades(ver) : null });
  }
  return { total, filas };
}
// El valor del control que sigue a una etiqueta: la opción elegida de un select, o el value de un input.
function valorTras(html, etiqueta) {
  const i = html.search(etiqueta); if (i < 0) return null;
  const m = html.slice(i, i + 3000).match(/<(select)\b[^>]*>([\s\S]*?)<\/select>|<input\b([^>]*)>/i);
  if (!m) return null;
  if (m[1]) { const o = m[2].match(/<option\b[^>]*selected[^>]*>([\s\S]*?)<\/option>/i); return o ? textoVisible(o[1]) || null : null; }
  const a = atributos(`<x ${m[3]}>`); return a.value != null && a.value !== '' ? a.value : null;
}
// Feriados nacionales en que no acreditan (los bancos cierran). Los trasladables de 2027 se suman cuando salga el decreto: sin
// ellos, la fecha estimada puede quedar un día antes (la real la confirma el extracto).
const FERIADOS = new Set(['2026-11-23', '2026-12-08', '2026-12-25', '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-24', '2027-03-25', '2027-03-26',
  '2027-04-02', '2027-05-01', '2027-05-25', '2027-06-20', '2027-07-09', '2027-12-08', '2027-12-25']);
const sumarDiasP = (iso, n, habiles) => {
  const d = new Date(iso + 'T00:00:00Z');
  if (!habiles) d.setUTCDate(d.getUTCDate() + n);
  else for (let k = 0; k < n;) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() % 6 !== 0 && !FERIADOS.has(d.toISOString().slice(0, 10))) k++; }
  return d.toISOString().slice(0, 10);
};
const CONCEPTO_P24 = { AR_IVA: 'IVA del gasto', AR_DCB: 'Impuesto a los débitos y créditos', AR_IIBB: 'Retención de Ingresos Brutos' };
const tipoDeForma = f => { const x = sinAcentos(f); return /credito/.test(x) ? 'credito' : /debito/.test(x) ? 'debito' : /qr/.test(x) ? 'qr' : /transfer/.test(x) ? 'transferencia' : f ? 'otro' : null; };
// El detalle de una operación, de las pestañas Detalles y Liquidacion de su consulta.
function detalleOperacion(op, detalles, liq) {
  const filas = [...((detalles.match(/<tbody>([\s\S]*?)<\/tbody>/i) || ['', ''])[1].match(/<tr\b[\s\S]*?<\/tr>/gi) || [])]
    .map(tr => celdas(tr).map(textoVisible)).filter(c => c.length >= 5);
  const pago = filas.find(c => /^pago cliente$/i.test(c[1]));
  const neto = filas.find(c => /^neto$/i.test(c[3]));
  const costos = filas.filter(c => /^(gasto|liquidacion impuesto)/i.test(sinAcentos(c[1])))
    .map(c => { const cod = c[3].split('|')[0].trim();
      return { concepto: /^gasto/i.test(c[1]) ? 'Gasto de la operación' : CONCEPTO_P24[cod] || cod || c[1], detalle: c[3], importe: importeAR(c[4]) }; });
  const forma = valorTras(liq, /Forma de Pago/i), plazoTxt = valorTras(liq, /Tasa y Plazo/i) || '';
  // "5,90% - 2 días hábiles" (Acepto) o "Crédito BiPOS 2 días hábiles" (la cuenta 210973, sin la tasa): la tasa, si no viene, sale del
  // gasto de la operación sobre el importe.
  const pzDias = plazoTxt.match(/(\d+)\s*d\S*as?\b/i), pzTasa = plazoTxt.match(/([\d.,]+)\s*%/);
  const gasto = filas.find(c => /^gasto/i.test(sinAcentos(c[1])));
  const tasaCalc = gasto && Number(op.importe) ? (Number(importeAR(gasto[4])) * 100 / Number(op.importe)).toFixed(2) : null;
  // Sin días en el texto ("Débito BiPOS", cuenta 210973) acredita en el día.
  const pz = pzDias || plazoTxt.trim() ? [null, pzTasa ? pzTasa[1].replace(/\./g, '').replace(',', '.') : tasaCalc, pzDias ? pzDias[1] : '0'] : null;
  const habiles = /h\S*biles/i.test(plazoTxt);
  const acredita = isoDeDmy(valorTras(liq, /Fecha Acreditacion/i));
  const cuotas = Number(valorTras(liq, /Cant\. Cuotas/i)) || null;
  const tarjeta = (valorTras(liq, /Tipo Tarjeta/i) || '').replace(/^Tarjeta (Credito|Debito)\s*-\s*/i, '').trim() || null;
  const dia = op.momento.slice(0, 10);
  return {
    pago_cliente: pago ? pago[0] : null, forma_pago: forma, tipo_operacion: tipoDeForma(forma), tarjeta, cuotas,
    tasa: pz ? pz[1] : pzTasa ? pzTasa[1].replace(',', '.') : tasaCalc, plazo_dias: pz ? Number(pz[2]) : null, plazo_habiles: pz ? habiles : null,
    // Un QR o una transferencia sin plazo en el portal se acreditan en el momento.
    liquida_el: acredita || (pz ? sumarDiasP(dia, Number(pz[2]), habiles) : ['qr', 'transferencia'].includes(tipoDeForma(forma)) ? dia : null),
    neto: neto ? importeAR(neto[4]) : null, costos, cuenta: valorTras(liq, /<label[^>]*>\s*Cuenta/i),
  };
}

async function operaciones(cred, desde, hasta, conocidas = new Set()) {
  const s = await entrar(cred);
  const hVentas = linkReal(s.html, /^Ventas$/);
  if (!hVentas) throw cambio('no está Ventas en Reportes');
  let pagina = await s.pedir(hVentas);
  let cuentaElegida = false;
  // Una búsqueda: la pestaña "Por Filtros" de la página actual, sus campos con las fechas, y el botón Buscar.
  const buscar = async (d, h) => {
    const boton = (pagina.match(/name="(\d+)"\s+value="Buscar"/) || [])[1];
    const hTab = linkReal(pagina, /^Por Filtros$/);
    if (!boton || !hTab) throw cambio('la consulta de ventas');
    const tab = await s.pedir(hTab);
    const ses = sesionDe(tab), fd = campoDe(tab, /Desde fecha/i), fh = campoDe(tab, /Hasta fecha/i);
    if (!ses || !fd || !fh) throw cambio('la pestaña Por Filtros');
    // Si el usuario ve más de una cuenta de punto de venta, se elige la del procesador (como en el extracto).
    const pvs = [...((tab.match(/<optgroup label="Punto de venta">([\s\S]*?)<\/optgroup>/i) || ['', ''])[1].matchAll(/<option[^>]*>([\s\S]*?)<\/option>/gi))].map(m => textoVisible(m[1]));
    if (pvs.length > 1 && !cred.cuenta) throw new ErrorPago24(`El usuario de Pago24 tiene ${pvs.length} cuentas de punto de venta (${pvs.join(', ')}): falta indicar cuál.`);
    if (pvs.length > 1 && !cuentaElegida) {
      const fuente = (tab.match(/\.select2\(\{[\s\S]*?"url":"[^"]*&(\d+)"/) || [])[1];
      const elegir = tab.match(/"data":\["_s=[^"]+","_k=[^"]+","(\d+)","(\d+)="\+encodeURIComponent\(evt\.params\.data\.id\)/);
      if (!fuente || !elegir) throw cambio('el buscador de cuenta de la consulta de ventas');
      const lista = JSON.parse(await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}&${fuente}&q=${encodeURIComponent(cred.cuenta)}&page=1`, { ajax: 'XMLHttpRequest' }));
      const c = (lista.items || []).filter(g => /punto de venta/i.test(g.text || '')).flatMap(g => g.children || []).find(x => String(x.text).startsWith(String(cred.cuenta)));
      if (!c) throw new ErrorPago24(`El usuario de Pago24 no ve la cuenta ${cred.cuenta}.`);
      await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}&${elegir[1]}&${elegir[2]}=${encodeURIComponent(c.id)}`, { ajax: 'XMLHttpRequest' });
      cuentaElegida = true;
    }
    const campos = new Map(camposForm(tab)); campos.set(fd, dmy(d)); campos.set(fh, dmy(h));
    pagina = await s.pedir(`/tr4?_s=${ses.s}&_k=${ses.k}`, { method: 'POST', cuerpo: new URLSearchParams([...campos, [boton, 'Buscar']]).toString(), ajax: 'Ajaxifier', espera: ESPERA_BUSQUEDA_MS });
    const r = filasVentas(pagina);
    if (!r) throw cambio('el resultado de la consulta de ventas');
    return r;
  };
  const out = new Map();
  // El detalle de las operaciones nuevas de la lista actual; cada consulta vuelve a la lista con "Cancelar".
  const detallar = async lista => {
    for (const f of lista.filter(f => /^cobro$/i.test(f.tipo))) out.set(f.operacion, { ...f, ver: undefined, detalle: null });
    for (;;) {
      const f = filasVentas(pagina).filas.find(x => /^cobro$/i.test(x.tipo) && x.ver && !conocidas.has(x.operacion) && !out.get(x.operacion).detalle && !out.get(x.operacion).intentada);
      if (!f) return;
      out.get(f.operacion).intentada = true;
      const d1 = await s.pedir(f.ver);
      const hDet = linkReal(d1, /^Detalles$/), hLiq = linkReal(d1, /^Liquidacion$/);
      const accion = (d1.match(/<form\b[^>]*action="([^"]*)"/i) || [])[1], canc = (d1.match(/name="(\d+)"\s+value="Cancelar"/) || [])[1];
      if (!hDet || !hLiq || !accion || !canc) throw cambio('la consulta de una operación');
      const det = await s.pedir(hDet), liq = await s.pedir(hLiq);
      out.get(f.operacion).detalle = detalleOperacion(f, det, liq);
      const ocultos = [...d1.matchAll(/<input name="(\d+)" type="hidden"\/>/g)].map(m => [m[1], '']);
      pagina = await s.pedir(entidades(accion), { method: 'POST', cuerpo: new URLSearchParams([...ocultos, [canc, 'Cancelar']]).toString(), ajax: 'Ajaxifier' });
      if (!filasVentas(pagina)) throw cambio('la vuelta de la consulta de una operación');
    }
  };
  // Con un rango de más de 8 días, "Por Filtros" devuelve el resumen por estado y no la lista (29/11/2026): se busca de a 7 días,
  // y un tramo con más de una página, día por día.
  for (let d0 = desde; d0 <= hasta; d0 = sumarDiasP(d0, 7, false)) {
    const h0 = sumarDiasP(d0, 6, false) < hasta ? sumarDiasP(d0, 6, false) : hasta;
    const r = await buscar(d0, h0);
    if (r.filas.length >= r.total) await detallar(r.filas);
    else for (let d = d0; d <= h0; d = sumarDiasP(d, 1, false)) await detallar((await buscar(d, d)).filas);
  }
  return [...out.values()].map(({ intentada, ...o }) => o);
}

module.exports = { probar, entrar, extracto, operaciones, detalleOperacion, filasVentas, filasExtracto, ErrorPago24, formularioDeEntrada, textoVisible };
