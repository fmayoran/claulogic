#!/usr/bin/env bash
# Lo llama el script de la PC (scripts/pc/interfaces-claulogic.cmd) por SSH, con el túnel a Pago24 abierto en la misma conexión:
# corre app/interfaces.js adentro del contenedor de la app (cuyo nombre cambia en cada deploy) y devuelve su salida. Los argumentos y la
# entrada pasan tal cual (peya.js de la PC: `interfaces.sh peya-rango <tiendas>` y `interfaces.sh peya-importar <archivo> < orderDetails.csv`).
set -euo pipefail
C=$(docker ps -q -f name=claulogic_app.1. | head -1)
[ -n "$C" ] || { echo "La app de ClauLogic no está corriendo."; exit 1; }
exec docker exec -i "$C" node interfaces.js "$@"
