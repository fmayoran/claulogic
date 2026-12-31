// PedidosYa a ClauLogic desde esta PC (Fer, 31/12/2026). El portal de PedidosYa tiene PerimeterX: sólo le responde a un navegador de
// verdad, así que este script abre Chrome (con un perfil propio de ClauLogic, donde la sesión del portal queda guardada), baja el
// reporte de pedidos (orderDetails) con el mismo pedido que el marcador "Mandar a ClauLogic" y se lo pasa al servidor por SSH, que lo
// importa como el paso 1 de Ingresos.
//   node peya.js cortafuego        (una cuenta del portal = un perfil; la primera vez se entra a mano en la ventana de Chrome)
// Necesita Node.js, Chrome y `npm install` en esta carpeta (playwright-core, que maneja el Chrome instalado sin bajar otro).
const { chromium } = require('playwright-core');
const { spawnSync } = require('child_process');
const path = require('path'), os = require('os');

const SERVIDOR = 'root@72.60.166.136', REMOTO = '/root/claulogic/scripts/interfaces.sh';
const PORTAL = 'https://portal-app.pedidosya.com/';
const cuenta = (process.argv[2] || 'cortafuego').toLowerCase().replace(/[^a-z0-9_-]/g, '');
const PERFIL = path.join(os.homedir(), '.claulogic', 'chrome-peya-' + cuenta);
const decir = t => console.log(t);

function servidor(args, entrada) {
  const r = spawnSync('ssh', ['-o', 'ServerAliveInterval=30', SERVIDOR, REMOTO, ...args],
    { input: entrada, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error('No se pudo usar ssh: ' + r.error.message);
  return { codigo: r.status, salida: r.stdout || '', error: r.stderr || '' };
}

// La sesión del portal: la cookie accessToken (un JWT de unas 4 h) con sus tiendas. Se espera hasta que exista y no esté por vencer.
function leerToken(valor) {
  try {
    const p = JSON.parse(Buffer.from(valor.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return p.exp * 1000 > Date.now() + 120000 ? p : null;
  } catch { return null; }
}
async function esperarSesion(ctx) {
  const inicio = Date.now(), hasta = inicio + 10 * 60000;
  let avisado = false;
  while (Date.now() < hasta) {
    const c = (await ctx.cookies(PORTAL)).find(x => x.name === 'accessToken');
    const p = c && leerToken(c.value);
    if (p) return { token: c.value, p };
    if (!avisado && Date.now() - inicio > 15000) {
      decir('  Entrá con tu usuario de PedidosYa en la ventana de Chrome que se abrió (queda guardado para las próximas veces).');
      avisado = true;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error('No se pudo entrar al portal de PedidosYa en 10 minutos.');
}

(async () => {
  decir(`\nPedidosYa (${cuenta})`);
  let ctx;
  const opciones = { headless: false, viewport: null, args: ['--window-size=1100,800'] };
  try { ctx = await chromium.launchPersistentContext(PERFIL, { ...opciones, channel: 'chrome' }); }
  catch (e) { throw new Error('No se pudo abrir Chrome (¿está instalado?): ' + e.message.split('\n')[0]); }
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const { token, p } = await esperarSesion(ctx);
    const codigos = ((p.metadata || {}).platforms || []).map(x => String(x).split(';')).filter(x => x[0] && x[1])
      .map(x => ({ globalEntityId: x[1], vendorId: x[0] }));
    if (!codigos.length) throw new Error('La sesión del portal no tiene tiendas.');

    const r = servidor(['peya-rango', codigos.map(c => c.vendorId).join(',')]);
    const rango = (() => { try { return JSON.parse(r.salida.trim().split('\n').pop()); } catch { return null; } })();
    if (r.codigo !== 0 || !rango) throw new Error('El servidor no dio el rango: ' + (r.salida + r.error).trim());
    decir(`  Bajando del portal los pedidos del ${rango.desde.split('-').reverse().join('/')} al ${rango.hasta.split('-').reverse().join('/')}…`);

    // El mismo pedido que el marcador, desde la página del portal (con su sesión y su origen).
    const csv = await page.evaluate(async ({ tk, p, codigos, rango }) => {
      const GQL = 'https://vm-supergraph.us.prd.portal.restaurant/graphql';
      const siguiente = d => new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
      const q = 'query DownloadReport($params: DownloadOrdersExportReq!) { orders { ordersExport { downloadOrdersExport(input: $params) { downloadURL __typename } __typename } __typename } }';
      const res = await fetch(GQL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*', Authorization: 'Bearer ' + tk,
        'X-Global-Entity-ID': codigos[0].globalEntityId, 'apollographql-client-name': 'vp-orders', 'X-App-Name': 'oneweb', 'X-RPS-Client-App-Name': 'OneWeb', 'X-User-Id': p.sub },
        body: JSON.stringify({ operationName: 'DownloadReport', query: q, variables: { params: { globalVendorCodes: codigos,
          timeFrom: rango.desde + 'T03:00:00.000Z', timeTo: siguiente(rango.hasta) + 'T02:59:59.999Z', format: 'CSV', locale: 'en', withBillingFields: true } } }) });
      const j = await res.json().catch(() => ({}));
      const url = j.data && j.data.orders && j.data.orders.ordersExport && j.data.orders.ordersExport.downloadOrdersExport && j.data.orders.ordersExport.downloadOrdersExport.downloadURL;
      if (!url) return { error: 'El portal no dio el reporte (' + res.status + (j.errors ? ': ' + j.errors.map(x => x.message).join('; ') : '') + ').' };
      let err = '';
      for (const h of [{ Authorization: 'Bearer ' + tk }, {}]) {
        try { const a = await fetch(url, { headers: h }); if (a.ok) return { texto: await a.text() }; err = 'HTTP ' + a.status; } catch (e) { err = e.message; }
      }
      return { error: 'No se pudo bajar el reporte del portal (' + err + ').' };
    }, { tk: token, p, codigos, rango });
    if (csv.error) throw new Error(csv.error);

    const nombre = `orderDetails_${rango.desde}_${rango.hasta}.csv`;
    const imp = servidor(['peya-importar', nombre], csv.texto);
    process.stdout.write(imp.salida); if (imp.error.trim()) process.stdout.write(imp.error);
    if (imp.codigo !== 0) process.exitCode = 1;
  } finally { await ctx.close(); }
})().catch(e => { console.log('  PedidosYa: NO SE PUDO. ' + e.message); process.exitCode = 1; });
