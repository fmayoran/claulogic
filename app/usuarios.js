// API de administración: usuarios, roles por sede, dispositivos de cocina y registro de accesos.
// La política de auth.js deja entrar sólo a administradores (salvo GET /sedes, que lo usan las
// pantallas de almacenes).
const express = require('express');
const { pool } = require('./db');
const { ErrorUsuario, texto, h, enTransaccion } = require('./util');
const { hashClave, claveTemporal, registrarAcceso } = require('./auth');

const r = express.Router();
const ROLES = ['encargado', 'operador', 'consulta'];

r.get('/sedes', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT s.id, s.nombre, s.tipo, s.direccion, s.activa, s.es_central, s.sociedad_id, so.nombre AS sociedad
       FROM org.sede s LEFT JOIN org.sociedad so ON so.id = s.sociedad_id ORDER BY s.es_central DESC, s.tipo, s.nombre`);
  res.json({ ok: true, sedes: rows });
}));

r.get('/usuarios', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.usuario, u.nombre, u.perfil_id, u.es_admin, u.finanzas, u.fin_ingresos_ver, u.fin_proveedores, u.fin_efectivo, u.fin_colab_efectivo, u.activo, u.debe_cambiar_clave,
            u.pin_hash IS NOT NULL AS tiene_pin, u.fallos_pin >= 5 AS pin_inhabilitado,
            u.bloqueado_hasta > now() AS bloqueado, u.creado_en,
            COALESCE((SELECT json_agg(json_build_object('sede_id', x.sede_id, 'rol', x.rol))
                        FROM org.usuario_sede x WHERE x.usuario_id = u.id), '[]') AS roles,
            (SELECT COUNT(*)::int FROM org.sesion s WHERE s.usuario_id = u.id AND s.cerrada_en IS NULL
                AND now() < s.vence_en AND now() - s.usada_en < s.inactividad) AS sesiones,
            (SELECT max(a.ocurrido_en) FROM org.acceso a
              WHERE a.usuario = u.usuario AND a.evento IN ('entrada','entrada_pin')) AS ultima_entrada
       FROM org.usuario u WHERE NOT u.de_sistema ORDER BY u.activo DESC, u.nombre`);
  res.json({ ok: true, usuarios: rows });
}));

function leerUsuario(b) {
  const u = {
    nombre: texto(b.nombre, { campo: 'el nombre', requerido: true }),
    perfil_id: b.perfil_id || null,
    es_admin: !!b.es_admin,
    finanzas: !!b.finanzas,
    // Finanzas en partes (30/11/2026): con finanzas completo no hacen falta.
    fin_ingresos_ver: !b.finanzas && !!b.fin_ingresos_ver,
    fin_proveedores: !b.finanzas && !!b.fin_proveedores,
    fin_efectivo: !b.finanzas && !!b.fin_efectivo,
    fin_colab_efectivo: !b.finanzas && !!b.fin_colab_efectivo,
    activo: b.activo === undefined ? true : !!b.activo,
    roles: Array.isArray(b.roles) ? b.roles : [],
  };
  // Con perfil, los permisos los pone la base desde el perfil (org.usuario_del_perfil y org.roles_del_perfil).
  if (u.perfil_id) return Object.assign(u, { es_admin: false, finanzas: false, fin_ingresos_ver: false, fin_proveedores: false, fin_efectivo: false, fin_colab_efectivo: false, roles: [] });
  validarPermisos(u.roles);
  if (!u.es_admin && !u.finanzas && !u.fin_ingresos_ver && !u.fin_proveedores && !u.fin_efectivo && !u.fin_colab_efectivo && !u.roles.length)
    throw new ErrorUsuario('Asigná al menos una sede con su rol, o marcalo como administrador o de finanzas.');
  return u;
}

function validarPermisos(roles) {
  const sedes = new Set();
  for (const x of roles) {
    if (!ROLES.includes(x.rol)) throw new ErrorUsuario('Rol inválido.');
    if (sedes.has(x.sede_id)) throw new ErrorUsuario('Una sede está repetida: va un solo rol por sede.');
    sedes.add(x.sede_id);
  }
}

const descPermisos = p => (p.es_admin ? 'administrador; ' : '') + (p.finanzas ? 'finanzas; ' : '') +
  (p.fin_ingresos_ver ? 've ingresos; ' : '') + (p.fin_proveedores ? 'proveedores y pagos; ' : '') + (p.fin_efectivo ? 'rinde efectivo; ' : '') + (p.fin_colab_efectivo ? 'órdenes de pago a colaboradores; ' : '');

// Lo que queda registrado en accesos: el perfil, o las casillas y las sedes.
async function descAcceso(c, u) {
  if (u.perfil_id) {
    const { rows: [p] } = await c.query('SELECT nombre FROM org.perfil WHERE id = $1', [u.perfil_id]);
    if (!p) throw new ErrorUsuario('No existe ese perfil.');
    return 'perfil ' + p.nombre;
  }
  return descPermisos(u) + await descRoles(c, u.roles);
}

const descRoles = async (c, roles) => {
  if (!roles.length) return 'sin sedes';
  const { rows } = await c.query('SELECT id, nombre FROM org.sede WHERE id = ANY($1::uuid[])', [roles.map(x => x.sede_id)]);
  return roles.map(x => `${(rows.find(s => s.id === x.sede_id) || {}).nombre || '?'}: ${x.rol}`).join(', ');
};

async function guardarRoles(c, id, roles) {
  await c.query('DELETE FROM org.usuario_sede WHERE usuario_id = $1', [id]);
  for (const x of roles)
    await c.query('INSERT INTO org.usuario_sede (usuario_id, sede_id, rol) VALUES ($1,$2,$3)', [id, x.sede_id, x.rol]);
}

// El alta devuelve una clave temporal que se muestra UNA vez: el usuario la cambia al entrar.
// El usuario de sistema (el que firma lo automático) no se edita, no tiene clave ni sesiones.
async function noSistema(req, res, next) {
  try {
    const { rows: [u] } = await pool.query('SELECT de_sistema FROM org.usuario WHERE id = $1::uuid', [req.params.id]);
    if (u && u.de_sistema) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
    next();
  } catch (e) { next(e); }
}

r.post('/usuarios', h(async (req, res) => {
  const u = leerUsuario(req.body);
  const usuario = String(req.body.usuario || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(usuario))
    throw new ErrorUsuario('El usuario va en minúsculas, de 3 a 32 caracteres, sin espacios ni acentos (puede llevar . _ -).');
  const temporal = claveTemporal();
  const hash = await hashClave(temporal);
  const id = await enTransaccion(async c => {
    const { rows: [n] } = await c.query(
      `INSERT INTO org.usuario (usuario, nombre, clave_hash, es_admin, finanzas, activo, fin_ingresos_ver, fin_proveedores, perfil_id, fin_efectivo, fin_colab_efectivo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [usuario, u.nombre, hash, u.es_admin, u.finanzas, u.activo, u.fin_ingresos_ver, u.fin_proveedores, u.perfil_id, u.fin_efectivo, u.fin_colab_efectivo]);
    if (!u.perfil_id) await guardarRoles(c, n.id, u.roles);
    await registrarAcceso(c, { usuario, evento: 'alta', req, por: req.usuario.usuario, detalle: await descAcceso(c, u) });
    return n.id;
  });
  res.status(201).json({ ok: true, id, clave_temporal: temporal });
}));

r.put('/usuarios/:id', noSistema, h(async (req, res) => {
  const u = leerUsuario(req.body);
  const ok = await enTransaccion(async c => {
    const { rows: [ant] } = await c.query('SELECT usuario, activo FROM org.usuario WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!ant) return false;
    // Al pasar a personalizado primero se saca el perfil, si no el trigger volvería a poner sus casillas.
    if (!u.perfil_id) await c.query('UPDATE org.usuario SET perfil_id = NULL WHERE id = $1', [req.params.id]);
    await c.query('UPDATE org.usuario SET nombre = $1, es_admin = $2, activo = $3, finanzas = $5, fin_ingresos_ver = $6, fin_proveedores = $7, perfil_id = $8, fin_efectivo = $9, fin_colab_efectivo = $10 WHERE id = $4',
      [u.nombre, u.es_admin, u.activo, req.params.id, u.finanzas, u.fin_ingresos_ver, u.fin_proveedores, u.perfil_id, u.fin_efectivo, u.fin_colab_efectivo]);
    if (!u.perfil_id) await guardarRoles(c, req.params.id, u.roles);
    // Desactivado, se va en el momento: no espera a que se le venza la sesión.
    if (!u.activo) await c.query('UPDATE org.sesion SET cerrada_en = now() WHERE usuario_id = $1 AND cerrada_en IS NULL', [req.params.id]);
    await registrarAcceso(c, { usuario: ant.usuario, evento: 'permisos', req, por: req.usuario.usuario,
      detalle: (u.activo ? '' : 'desactivado; ') + await descAcceso(c, u) });
    return true;
  });
  if (!ok) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
  res.json({ ok: true });
}));

// ── Perfiles ─────────────────────────────────────────────────────────────────────────────────
// Permisos con nombre (22/12/2026). El perfil manda: cambiarlo cambia a todos sus usuarios (trigger org.perfil_a_usuarios).
r.get('/perfiles', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, p.nombre, p.es_admin, p.finanzas, p.fin_ingresos_ver, p.fin_proveedores, p.fin_efectivo, p.fin_colab_efectivo, p.rol_sedes, p.menu_oculto, p.inicio,
            COALESCE((SELECT json_agg(u.nombre ORDER BY u.nombre) FROM org.usuario u WHERE u.perfil_id = p.id AND u.activo), '[]') AS usuarios
       FROM org.perfil p ORDER BY p.es_admin DESC, p.nombre`);
  res.json({ ok: true, perfiles: rows });
}));

function leerPerfil(b) {
  const p = {
    nombre: texto(b.nombre, { campo: 'el nombre', requerido: true }),
    es_admin: !!b.es_admin,
    finanzas: !b.es_admin && !!b.finanzas,
    fin_ingresos_ver: !b.es_admin && !b.finanzas && !!b.fin_ingresos_ver,
    fin_proveedores: !b.es_admin && !b.finanzas && !!b.fin_proveedores,
    fin_efectivo: !b.es_admin && !b.finanzas && !!b.fin_efectivo,
    fin_colab_efectivo: !b.es_admin && !b.finanzas && !!b.fin_colab_efectivo,
    rol_sedes: !b.es_admin && b.rol_sedes ? b.rol_sedes : null,
    // Sólo el menú (22/12/2026): las pantallas que el perfil no muestra.
    inicio: /^[a-z0-9-]+\.html$/.test(String(b.inicio || '')) && b.inicio !== 'index.html' ? b.inicio : null,
    menu_oculto: Array.isArray(b.menu_oculto) ? [...new Set(b.menu_oculto.map(String).filter(x => /^[a-z0-9-]+\.html(\?[a-z_=0-9]+)?$/.test(x)))] : [],
  };
  if (p.rol_sedes && !ROLES.includes(p.rol_sedes)) throw new ErrorUsuario('Rol inválido.');
  if (!p.es_admin && !p.finanzas && !p.fin_ingresos_ver && !p.fin_proveedores && !p.fin_efectivo && !p.fin_colab_efectivo && !p.rol_sedes)
    throw new ErrorUsuario('El perfil tiene que dar algún permiso: un rol en las sedes, finanzas o administrador.');
  return p;
}
const descPerfil = p => descPermisos(p) + (p.rol_sedes ? `${p.rol_sedes} en todas las sedes` : (p.es_admin ? '' : 'sin sedes'))
  + (p.menu_oculto.length ? `; esconde ${p.menu_oculto.length} pantalla(s) del menú` : '');
const nombreRepetido = e => { if (e.code === '23505') throw new ErrorUsuario('Ya hay un perfil con ese nombre.'); throw e; };

r.post('/perfiles', h(async (req, res) => {
  const p = leerPerfil(req.body);
  const id = await enTransaccion(async c => {
    const { rows: [n] } = await c.query(
      `INSERT INTO org.perfil (nombre, es_admin, finanzas, fin_ingresos_ver, fin_proveedores, rol_sedes, fin_efectivo, menu_oculto, fin_colab_efectivo, inicio)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [p.nombre, p.es_admin, p.finanzas, p.fin_ingresos_ver, p.fin_proveedores, p.rol_sedes, p.fin_efectivo, p.menu_oculto, p.fin_colab_efectivo, p.inicio]).catch(nombreRepetido);
    await registrarAcceso(c, { usuario: null, evento: 'perfil', req, por: req.usuario.usuario, detalle: `alta de ${p.nombre}: ${descPerfil(p)}` });
    return n.id;
  });
  res.status(201).json({ ok: true, id });
}));

r.put('/perfiles/:id', h(async (req, res) => {
  const p = leerPerfil(req.body);
  const ok = await enTransaccion(async c => {
    const { rows: [n] } = await c.query(
      `UPDATE org.perfil SET nombre = $1, es_admin = $2, finanzas = $3, fin_ingresos_ver = $4, fin_proveedores = $5, rol_sedes = $6, fin_efectivo = $8, menu_oculto = $9, fin_colab_efectivo = $10, inicio = $11
        WHERE id = $7 RETURNING (SELECT COUNT(*)::int FROM org.usuario u WHERE u.perfil_id = $7) AS usuarios`,
      [p.nombre, p.es_admin, p.finanzas, p.fin_ingresos_ver, p.fin_proveedores, p.rol_sedes, req.params.id, p.fin_efectivo, p.menu_oculto, p.fin_colab_efectivo, p.inicio]).catch(nombreRepetido);
    if (!n) return false;
    await registrarAcceso(c, { usuario: null, evento: 'perfil', req, por: req.usuario.usuario,
      detalle: `${p.nombre}: ${descPerfil(p)} (${n.usuarios} usuario(s))` });
    return true;
  });
  if (!ok) return res.status(404).json({ ok: false, error: 'No existe ese perfil.' });
  res.json({ ok: true });
}));

r.delete('/perfiles/:id', h(async (req, res) => {
  const ok = await enTransaccion(async c => {
    const { rows: [u] } = await c.query('SELECT COUNT(*)::int AS n FROM org.usuario WHERE perfil_id = $1', [req.params.id]);
    if (u.n) throw new ErrorUsuario(`Lo tienen ${u.n} usuario(s): cambiales el perfil antes de eliminarlo.`);
    const { rows: [p] } = await c.query('DELETE FROM org.perfil WHERE id = $1 RETURNING nombre', [req.params.id]);
    if (!p) return false;
    await registrarAcceso(c, { usuario: null, evento: 'perfil', req, por: req.usuario.usuario, detalle: `baja de ${p.nombre}` });
    return true;
  });
  if (!ok) return res.status(404).json({ ok: false, error: 'No existe ese perfil.' });
  res.json({ ok: true });
}));

// ── Avisos para el administrador ─────────────────────────────────────────────────────────────
r.get('/avisos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id, a.creado_en, a.tipo, a.texto, a.enlace FROM org.aviso a WHERE a.visto_en IS NULL ORDER BY a.creado_en DESC LIMIT 50`);
  res.json({ ok: true, avisos: rows });
}));
r.post('/avisos/:id/visto', h(async (req, res) => {
  await pool.query('UPDATE org.aviso SET visto_por = $1, visto_en = now() WHERE id = $2 AND visto_en IS NULL', [req.usuario.usuario, req.params.id]);
  res.json({ ok: true });
}));

// Blanqueo: clave temporal nueva, desbloqueo y cierre de todas sus sesiones.
r.post('/usuarios/:id/clave', noSistema, h(async (req, res) => {
  const temporal = claveTemporal();
  const hash = await hashClave(temporal);
  const ok = await enTransaccion(async c => {
    const { rows: [u] } = await c.query(
      `UPDATE org.usuario SET clave_hash = $1, debe_cambiar_clave = true, clave_cambiada_en = now(),
              fallos_clave = 0, bloqueado_hasta = NULL, fallos_pin = 0
        WHERE id = $2 RETURNING usuario`, [hash, req.params.id]);
    if (!u) return false;
    await c.query('UPDATE org.sesion SET cerrada_en = now() WHERE usuario_id = $1 AND cerrada_en IS NULL', [req.params.id]);
    await registrarAcceso(c, { usuario: u.usuario, evento: 'clave_blanqueada', req, por: req.usuario.usuario });
    return true;
  });
  if (!ok) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
  res.json({ ok: true, clave_temporal: temporal });
}));

r.post('/usuarios/:id/desbloquear', noSistema, h(async (req, res) => {
  const { rows: [u] } = await pool.query(
    'UPDATE org.usuario SET fallos_clave = 0, bloqueado_hasta = NULL, fallos_pin = 0 WHERE id = $1 RETURNING usuario', [req.params.id]);
  if (!u) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
  await registrarAcceso(null, { usuario: u.usuario, evento: 'desbloqueo', req, por: req.usuario.usuario });
  res.json({ ok: true });
}));

r.post('/usuarios/:id/quitar-pin', noSistema, h(async (req, res) => {
  const { rows: [u] } = await pool.query(
    'UPDATE org.usuario SET pin_hash = NULL, fallos_pin = 0 WHERE id = $1 RETURNING usuario', [req.params.id]);
  if (!u) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
  await registrarAcceso(null, { usuario: u.usuario, evento: 'pin_quitado', req, por: req.usuario.usuario });
  res.json({ ok: true });
}));

r.post('/usuarios/:id/cerrar-sesiones', noSistema, h(async (req, res) => {
  const { rows: [u] } = await pool.query('SELECT usuario FROM org.usuario WHERE id = $1', [req.params.id]);
  if (!u) return res.status(404).json({ ok: false, error: 'No existe ese usuario.' });
  const { rowCount } = await pool.query(
    'UPDATE org.sesion SET cerrada_en = now() WHERE usuario_id = $1 AND cerrada_en IS NULL', [req.params.id]);
  await registrarAcceso(null, { usuario: u.usuario, evento: 'sesiones_cerradas', req, por: req.usuario.usuario,
    detalle: `${rowCount} sesión(es)` });
  res.json({ ok: true, cerradas: rowCount });
}));

// ── Dispositivos de cocina ───────────────────────────────────────────────────────────────────
r.get('/dispositivos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT d.id, d.descripcion, d.creado_en, d.usado_en, d.vence_en, d.revocado_en, u.nombre AS habilitado_por,
            d.revocado_en IS NULL AND now() < d.vence_en AS vigente
       FROM org.dispositivo d JOIN org.usuario u ON u.id = d.habilitado_por
      ORDER BY (d.revocado_en IS NULL AND now() < d.vence_en) DESC, d.usado_en DESC LIMIT 200`);
  res.json({ ok: true, dispositivos: rows });
}));

r.post('/dispositivos/:id/revocar', h(async (req, res) => {
  const { rows: [d] } = await pool.query(
    'UPDATE org.dispositivo SET revocado_en = now() WHERE id = $1 AND revocado_en IS NULL RETURNING descripcion', [req.params.id]);
  if (!d) throw new ErrorUsuario('Ese dispositivo no existe o ya estaba revocado.');
  await registrarAcceso(null, { usuario: null, evento: 'dispositivo_revocado', req, por: req.usuario.usuario, detalle: d.descripcion });
  res.json({ ok: true });
}));

// ── Registro de accesos ──────────────────────────────────────────────────────────────────────
r.get('/accesos', h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ocurrido_en, usuario, evento, ip, detalle, por FROM org.acceso
      WHERE ($1::text IS NULL OR usuario = $1 OR por = $1)
      ORDER BY ocurrido_en DESC, id DESC LIMIT 300`, [texto(req.query.usuario)]);
  res.json({ ok: true, accesos: rows });
}));

module.exports = r;
