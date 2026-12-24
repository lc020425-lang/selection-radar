@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================================
echo   Selection Radar · 专用远程采集机 Worker（免 Docker / 免数据库）
echo ============================================================
if not exist ".env.worker" (
  echo [提示] 未找到 .env.worker 配置文件，请先编辑 .env.worker 填入 WORKER_HUB_URL 与 WORKER_TOKEN
  pause
  exit /b 1
)
node --env-file=.env.worker apps\server\dist\worker.js
pause
