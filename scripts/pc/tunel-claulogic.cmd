@echo off
rem Tunel de ClauLogic: el servidor sale a los portales que bloquean conexiones de fuera de Argentina pasando por esta PC.
rem Dejar la ventana abierta mientras se trae el extracto de Pago24; si se corta, se reconecta solo. Para cerrarlo, cerrar la ventana.
rem 8443 = portal de Pago24 (traxion.telerecargas.com.ar). Para sumar otro portal, otro -R con otro puerto (y el relé del servidor).
title Tunel ClauLogic (Pago24) - no cerrar mientras se usa
:conectar
echo %date% %time%  Conectando el tunel con el servidor de ClauLogic...
ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -R 8443:traxion.telerecargas.com.ar:443 root@72.60.166.136
echo %date% %time%  El tunel se corto. Reintento en 10 segundos (cerrar la ventana para terminar).
timeout /t 10 /nobreak >nul
goto conectar
