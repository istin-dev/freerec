@echo off
cd /d "%~dp0"
echo Starting FreeRec at http://localhost:8766  (close this window to stop)
start "" http://localhost:8766/index.html
python -m http.server 8766
