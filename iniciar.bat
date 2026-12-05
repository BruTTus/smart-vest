@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo No se encontro Node.js. Instalar la version LTS desde nodejs.org & pause & exit /b)
start "" http://localhost:3000/
node server.js
pause
