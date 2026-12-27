// Registrar el pago a un colaborador (pedido de Fer, 28/11/2026), compartido por el Tablero de colaboradores y la lista de Colaboradores.
// Primero el colaborador y una tarjeta con lo que cobra, lo pagado en el período y lo que resta (si es fijo); después concepto, importe y
// cómo se pagó. A un fijo todo se le imputa a un mes (también adelantos y horas extra), salvo la liquidación final; a un eventual, la
// semana o el día. Lo pagado se cuenta por la fecha de pago (Fer, 28/11/2026; el período que paga se guarda igual).
// Uso: PagoColab.iniciar({ colaboradores: () => [...], conceptos: () => ({...}), sedes: () => [...], cuentas: () => [...], central: () => sede,
//        alta: async () => id | null (opcional: "+ Nuevo colaborador…"), alListo: () => {} }); PagoColab.abrir(idColaborador?, { mes: 'AAAA-MM', orden: bool }?)
// Con orden: true (Operaciones, 27/12/2026) arma una orden de pago: sólo efectivo o transferencia, sin cuenta ni fecha; la ejecuta finanzas.
const PagoColab = (() => {
  const TIPO = { fijo: 'Fijo', eventual: 'Eventual' };
  const CONCEPTO = { sueldo: 'Sueldo', presentismo: 'Presentismo', adelanto: 'Adelanto', extra: 'Horas extra', sac: 'SAC (aguinaldo)', vacaciones: 'Vacaciones',
    semana: 'Semana', jornal: 'Jornal', liquidacion_final: 'Liquidación final', otro: 'Otro' };
  const POR_MES = ['sueldo', 'presentismo', 'sac', 'vacaciones'];
  const finMes = m => { const [a, b] = m.split('-').map(Number); return new Date(Date.UTC(a, b, 0)).toISOString().slice(0, 10); };
  const NOMBRE_MES = m => new Date(m + '-15T12:00:00Z').toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const esPorMes = (c, v) => c && (c.tipo === 'fijo' ? v !== 'liquidacion_final' : POR_MES.includes(v));
  let o = null, fp = null, dlg = null, modoOrden = false;
  const pagosDe = new Map(), ordenesDe = new Map();
  const col = () => o.colaboradores().find(x => x.id === fp.colaborador_id.value);

  function armar() {
    const css = document.createElement('style');
    css.textContent = `
      .info-pago{border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;margin:4px 0 12px;background:var(--bg);}
      .info-pago .ip-sub{color:var(--mut);font-size:.84rem;margin:0 0 8px;}
      .info-pago .ip-k{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;}
      .info-pago .ip-k span{display:block;color:var(--mut);font-size:.8rem;}
      .info-pago .ip-k b{font-size:1.25rem;font-weight:600;font-stretch:80%;font-variant-numeric:tabular-nums;}
      .info-pago .ip-k b.ok{color:var(--ok);} .info-pago .ip-k b.aviso{color:var(--aviso);}
      .info-pago ul{list-style:none;margin:8px 0 0;padding:8px 0 0;border-top:1px solid var(--line);font-size:.86rem;}
      .info-pago li{display:flex;justify-content:space-between;gap:10px;padding:2px 0;} .info-pago li span:first-child{color:var(--mut);}
      @media (max-width:600px){ .info-pago .ip-k{grid-template-columns:minmax(0,1fr) minmax(0,1fr);} }`;
    document.head.append(css);
    dlg = document.createElement('dialog');
    dlg.style.width = 'min(640px,calc(100vw - 32px))';
    dlg.innerHTML = `
      <form novalidate>
        <h2 data-titulo>Registrar pago</h2>
        <div class="fila" data-elegir><label>Colaborador *<select name="colaborador_id"></select></label></div>
        <div class="info-pago" data-info hidden></div>
        <div class="fila">
          <label>Concepto *<select name="concepto" data-nativo></select></label>
          <label data-permes>Mes que paga<input type="month" name="mes"></label>
        </div>
        <div class="fila" data-perrango>
          <label data-desde>Desde<input type="date" name="desde"></label>
          <label data-hasta>Hasta<input type="date" name="hasta"></label>
          <label data-jor>Jornadas<input name="jornadas" inputmode="decimal" placeholder="opcional"></label>
        </div>
        <div class="fila">
          <label>Importe *<input name="importe" inputmode="numeric"></label>
          <label data-cuenta>Cómo se pagó *<select name="cuenta_id"></select></label>
          <label data-medio>Cómo se paga *<select name="medio" data-nativo><option value="efectivo">Efectivo</option><option value="transferencia">Transferencia</option></select></label>
        </div>
        <div class="fila">
          <label data-fecha>Fecha de pago *<input type="date" name="fecha"></label>
          <label>Local (para el costo)<select name="sede_id"></select></label>
        </div>
        <div class="fila"><label>Detalle<input name="detalle" placeholder="horas del sábado, a cuenta del sueldo…"></label></div>
        <div class="acciones">
          <button type="submit" class="prim" data-enviar>Registrar</button>
          <button type="button" data-cancelar>Cancelar</button>
          <span class="msg" data-msg></span>
        </div>
      </form>`;
    document.body.append(dlg);
    fp = dlg.querySelector('form');
    const q = s => dlg.querySelector(s);
    fp._info = q('[data-info]'); fp._permes = q('[data-permes]'); fp._perrango = q('[data-perrango]');
    fp._titulo = q('[data-titulo]'); fp._elegir = q('[data-elegir]');
    fp._cuenta = q('[data-cuenta]'); fp._medio = q('[data-medio]'); fp._fecha = q('[data-fecha]'); fp._enviar = q('[data-enviar]');
    fp.medio.onchange = controlAlias;
    fp._desde = q('[data-desde]'); fp._hasta = q('[data-hasta]'); fp._jor = q('[data-jor]'); fp._msg = q('[data-msg]');
    q('[data-cancelar]').onclick = () => dlg.close();
    fp.colaborador_id.onchange = colPago;
    fp.concepto.onchange = () => { fp.desde.value = fp.hasta.value = ''; conceptoPago(); };
    fp.importe.addEventListener('input', () => { fp.importe.dataset.tocado = '1'; });
    for (const n of ['mes', 'desde', 'hasta', 'fecha']) fp[n].addEventListener('change', info);
    fp.onsubmit = registrar;
  }
  const aviso = (t, tipo) => { fp._msg.textContent = t; fp._msg.className = 'msg ' + (tipo || ''); };
  // Por transferencia hace falta el alias del colaborador (Fer, 27/12/2026); el servidor lo vuelve a controlar.
  const faltaAlias = () => modoOrden && fp.medio.value === 'transferencia' && col() && !col().alias;
  function controlAlias() {
    if (faltaAlias()) aviso(`Falta el alias de ${col().nombre}: cargalo en su ficha (Datos > Para transferir) antes de pedir la transferencia.`, 'mal');
    else if (fp._msg.classList.contains('mal')) aviso('');
  }

  function opcionesCol(valor) {
    const items = o.colaboradores().filter(c => c.activo).map(c => [c.id, c.nombre]);
    if (o.alta) opcionesConAlta(fp.colaborador_id, items, valor, 'Elegí el colaborador', { texto: '+ Nuevo colaborador…', alta: async () => {
      const id = await o.alta(); if (id) { opcionesCol(id); colPago(); } } });
    else opciones(fp.colaborador_id, items, valor, 'Elegí el colaborador');
  }
  function semanaAnterior() {
    const d = new Date(hoy() + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7);
    const l = d.toISOString().slice(0, 10); d.setUTCDate(d.getUTCDate() + 6);
    return [l, d.toISOString().slice(0, 10)];
  }
  function conceptoPago() {
    const c = col(), v = fp.concepto.value, porMes = esPorMes(c, v);
    fp._permes.hidden = !porMes; fp._perrango.hidden = porMes;
    fp._desde.firstChild.textContent = v === 'jornal' ? 'Día' : 'Desde';
    fp._hasta.hidden = v === 'jornal'; fp._jor.hidden = !['jornal', 'semana'].includes(v);
    if (v === 'semana' && !fp.desde.value) [fp.desde.value, fp.hasta.value] = semanaAnterior();
    if (v === 'jornal' && !fp.desde.value) fp.desde.value = hoy();
    if (c && c.importe_ref && !fp.importe.value && c.tipo === 'eventual' && v === c.modalidad) fp.importe.value = miles(c.importe_ref);
    info();
  }
  // Por ahora el gasto va por la fecha de pago (Fer, 28/11/2026): la tarjeta muestra lo pagado en el mes de la fecha de pago. El período que
  // paga (mes, semana o día) se guarda igual en cada pago, por si cambia el criterio.
  function periodoInfo() {
    const m = (fp.fecha.value || hoy()).slice(0, 7);
    return { d: m + '-01', h: finMes(m), nombre: NOMBRE_MES(m) };
  }
  async function info() {
    const c = col(), box = fp._info;
    if (!c) { box.hidden = true; return; }
    if (!pagosDe.has(c.id)) {
      box.hidden = false; box.replaceChildren(el('p', { className: 'ip-sub', textContent: 'Consultando lo pagado…' }));
      try {
        const [a, b] = await Promise.all([api(`fin/colaboradores/pagos?colaborador=${c.id}`), api(`fin/colaboradores/ordenes?colaborador=${c.id}&estado=pendiente`)]);
        pagosDe.set(c.id, a.pagos); ordenesDe.set(c.id, b.ordenes);
      } catch (e) { box.replaceChildren(el('p', { className: 'ip-sub', textContent: e.message })); return; }
      if (fp.colaborador_id.value !== c.id) return;
    }
    const per = periodoInfo();
    const P = pagosDe.get(c.id).filter(p => p.fecha >= per.d && p.fecha <= per.h);
    const pagado = P.reduce((t, p) => t + centavos(p.importe), 0n);
    // Contra el salario base cuentan sueldo, adelantos y presentismo (Fer, 22/12 y 27/12/2026): SAC, horas extra y lo demás se muestran pero no restan.
    const aSueldo = P.filter(p => ['sueldo', 'adelanto', 'presentismo'].includes(p.concepto)).reduce((t, p) => t + centavos(p.importe), 0n);
    // Las órdenes pendientes también cuentan (lo que ya se pidió y falta ejecutar), para no pedir dos veces.
    const O = ordenesDe.get(c.id) || [], aSueldoO = O.filter(x => ['sueldo', 'adelanto', 'presentismo'].includes(x.concepto)).reduce((t, x) => t + centavos(x.importe), 0n);
    const ref = c.importe_ref ? centavos(c.importe_ref) : null;
    const mensual = c.tipo === 'fijo' && ref !== null, resta = mensual ? ref - aSueldo - aSueldoO : null;
    box.hidden = false;
    box.replaceChildren(
      el('p', { className: 'ip-sub', textContent: [`${TIPO[c.tipo]}${c.modalidad ? ' por ' + c.modalidad : ''}`, c.puesto, c.con_recibo ? 'con recibo' : 'sin recibo', c.sede].filter(Boolean).join(' · ') }),
      el('div', { className: 'ip-k' },
        el('div', {}, el('span', { textContent: 'Cobra' }), el('b', { textContent: ref === null ? '—' : pesos(c.importe_ref) }),
          el('span', { textContent: ref === null ? 'cargalo en su ficha' : c.tipo === 'fijo' ? 'por mes' : c.modalidad === 'semana' ? 'por semana' : 'por jornal' })),
        el('div', {}, el('span', { textContent: 'Pagado en ' + per.nombre }), el('b', { textContent: pesos(deCentavos(pagado)) }), el('span', { textContent: `${P.length} pago${P.length === 1 ? '' : 's'}` })),
        mensual ? el('div', {}, el('span', { textContent: resta >= 0n ? 'Resta pagar' : 'Pagado de más' }),
          el('b', { className: resta > 0n ? 'aviso' : 'ok', textContent: pesos(deCentavos(resta < 0n ? -resta : resta)) }),
          el('span', { textContent: 'sueldo, adelantos y presentismo contra el salario base' + (aSueldoO ? ', con las órdenes pendientes' : '') })) : ''),
      P.length || O.length ? el('ul', {}, ...P.map(p => el('li', {}, el('span', { textContent: `${fecha(p.fecha)} · ${CONCEPTO[p.concepto]}${p.detalle ? ' · ' + p.detalle : ''}` }), el('span', { textContent: pesos(p.importe) }))),
        ...O.map(x => el('li', {}, el('span', { textContent: `Orden pendiente · ${CONCEPTO[x.concepto]} · ${x.medio === 'transferencia' ? 'transferencia' : 'efectivo'}` }), el('span', { textContent: pesos(x.importe) })))) : '');
    // En un sueldo, se propone lo que resta del mes (si no se tocó el importe).
    if (mensual && fp.concepto.value === 'sueldo' && !fp.importe.dataset.tocado) fp.importe.value = resta > 0n ? miles(deCentavos(resta)) : '';
  }
  function colPago() {
    const c = col();
    // Sin colaborador elegido, el concepto dice qué falta (22/12/2026: se desplegaba vacío).
    if (c) opciones(fp.concepto, o.conceptos()[c.tipo].map(x => [x, CONCEPTO[x]]), c.tipo === 'fijo' ? 'sueldo' : c.modalidad || 'jornal');
    else opciones(fp.concepto, [], '', 'Elegí primero el colaborador');
    fp.concepto.disabled = !c;
    if (c) fp.sede_id.value = c.sede_id;
    fp.desde.value = fp.hasta.value = ''; fp.importe.value = ''; delete fp.importe.dataset.tocado; conceptoPago(); controlAlias();
  }
  function abrir(id, opc = {}) {
    if (!dlg) armar();
    fp.reset(); aviso(''); pagosDe.clear(); ordenesDe.clear(); delete fp.importe.dataset.tocado;
    modoOrden = !!opc.orden;
    fp._cuenta.hidden = modoOrden; fp._fecha.hidden = modoOrden; fp._medio.hidden = !modoOrden;
    fp._enviar.textContent = modoOrden ? 'Registrar la orden' : 'Registrar';
    opcionesCol(id || null);
    // Abierto desde un colaborador (su fila o su ficha), va directo al pago: el colaborador queda en el título, sin la lista para elegir.
    const fijo = id && o.colaboradores().find(c => c.id === id);
    fp._elegir.hidden = !!fijo;
    const tit = modoOrden ? 'Orden de pago' : 'Registrar pago';
    fp._titulo.textContent = fijo ? `${tit} · ${fijo.nombre}` : tit;
    // Cómo se pagó: efectivo de una caja o transferencia de un banco. Sin el efectivo de los locales (Fer, 04/12/2026: es plata por
    // rendir, los sueldos se pagan de lo consolidado) ni préstamos de socios (Fer, 23/12/2026: si lo pusieron los socios, primero el
    // préstamo a la caja con una transferencia, y el pago sale de la caja).
    const orden = ['caja', 'banco'];
    const cs = o.cuentas().filter(x => x.activa && !x.punto_venta && orden.includes(x.tipo)).sort((a, b) => orden.indexOf(a.tipo) - orden.indexOf(b.tipo));
    opciones(fp.cuenta_id, cs.map(x => [x.id, x.tipo === 'caja' ? `Efectivo · ${x.nombre}` : `Transferencia · ${x.nombre}`]),
      (cs.find(x => x.tipo === 'caja' && /mayor/i.test(x.nombre)) || cs.find(x => x.tipo === 'caja') || cs[0] || {}).id);
    opciones(fp.sede_id, o.sedes().map(s => [s.id, s.nombre]), (o.central() || {}).id);
    fp.fecha.value = hoy();
    // El mes que paga: el que se está mirando (la lista de Colaboradores), o el mes en curso (Fer, 22/12/2026).
    fp.mes.value = opc.mes || hoy().slice(0, 7);
    colPago();
    dlg.showModal();
  }
  async function registrar(e) {
    e.preventDefault();
    const v = fp.concepto.value, porMes = esPorMes(col(), v);
    const b = { colaborador_id: fp.colaborador_id.value, concepto: v, importe: fp.importe.value.replace(/\./g, '').trim(), fecha: fp.fecha.value,
      cuenta_id: fp.cuenta_id.value, sede_id: fp.sede_id.value, detalle: fp.detalle.value.trim(), jornadas: fp.jornadas.value.trim() };
    if (porMes && fp.mes.value) { b.desde = fp.mes.value + '-01'; b.hasta = finMes(fp.mes.value); }
    else if (!porMes) { b.desde = fp.desde.value; b.hasta = v === 'jornal' ? fp.desde.value : fp.hasta.value; }
    if (!b.colaborador_id) return aviso('Elegí el colaborador.', 'mal');
    if (!b.importe) return aviso('Cargá el importe.', 'mal');
    if (modoOrden) { delete b.cuenta_id; delete b.fecha; b.medio = fp.medio.value; if (faltaAlias()) return controlAlias(); }
    try {
      await api(modoOrden ? 'fin/colaboradores/ordenes' : 'fin/colaboradores/pagos', { method: 'POST', body: b });
      dlg.close();
      if (o.alListo) await o.alListo(b);
    } catch (err) { aviso(err.message, 'mal'); }
  }
  return { iniciar: opc => { o = opc; }, abrir };
})();
