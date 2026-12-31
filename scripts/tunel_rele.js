// Relé de los túneles que abre una PC en Argentina (scripts/pc/tunel-claulogic.cmd).
// `ssh -R <puerto>:<destino>` deja el túnel sólo en 127.0.0.1 del servidor (sshd con GatewayPorts no), y el contenedor de la app
// no llega ahí: este relé escucha en la puerta del puente de Docker (172.18.0.1, sólo alcanzable desde los contenedores, no desde
// internet) y pasa cada conexión al túnel. Si el túnel no está abierto, la conexión se corta y la app avisa que hay que abrirlo.
// Uso: node tunel_rele.js <puerto> [<puerto>…]   (servicio claulogic-tunel; 8443 = portal de Pago24)
const net = require('net');
const HOST = process.env.RELE_HOST || '172.18.0.1';
const puertos = process.argv.slice(2).map(Number).filter(Boolean);
if (!puertos.length) { console.error('Uso: node tunel_rele.js <puerto> [<puerto>…]'); process.exit(1); }
for (const p of puertos) {
  net.createServer(c => {
    const t = net.connect(p, '127.0.0.1');
    const cerrar = () => { c.destroy(); t.destroy(); };
    c.on('error', cerrar).on('close', cerrar); t.on('error', cerrar).on('close', cerrar);
    c.pipe(t).pipe(c);
  }).on('error', e => { console.error(`Puerto ${p}: ${e.message}`); process.exit(1); })
    .listen(p, HOST, () => console.log(`Relé ${HOST}:${p} -> 127.0.0.1:${p}`));
}
