@echo off
REM Double-click this file to start the chess analyzer and open it in your browser.
cd /d "%~dp0"
if not exist node_modules (
  echo Installing for the first time...
  call npm install
)
start "" http://localhost:5173
node server.js
