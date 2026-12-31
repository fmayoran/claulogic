@echo off
rem Interfaces de ClauLogic que salen por esta PC (Pago24 corta las conexiones de fuera de Argentina y PedidosYa solo responde a un navegador).
rem 1) Abre el tunel y le pide al servidor que traiga las ventas pendientes y los extractos de Pago24 y los concilie.
rem 2) Abre Chrome, baja los pedidos de PedidosYa (peya.js) y los manda al servidor, que los importa.
rem Muestra el resultado y se cierra. Doble clic; no hace falta tener nada abierto. Entra con la llave SSH de esta PC.
title ClauLogic - interfaces (no cerrar hasta que termine)
cd /d "%~dp0"
echo Trayendo ventas y extractos de Pago24. Tarda uno o dos minutos...
echo.
ssh -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -R 8443:traxion.telerecargas.com.ar:443 root@72.60.166.136 /root/claulogic/scripts/interfaces.sh
if errorlevel 255 echo. & echo No se pudo abrir la conexion con el servidor. Si hay otra ventana del tunel abierta, cerrala y volve a probar.
where node >nul 2>nul || (echo. & echo PedidosYa: falta instalar Node.js. & goto fin)
if not exist node_modules\playwright-core (echo. & echo PedidosYa: falta correr "npm install" en esta carpeta. & goto fin)
node peya.js cortafuego
:fin
echo.
echo Esta ventana se cierra en 60 segundos (o toca una tecla).
timeout /t 60 >nul
