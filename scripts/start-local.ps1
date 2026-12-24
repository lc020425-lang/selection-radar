# Selection Radar v2 · Windows 本机启动脚本
#   powershell -ExecutionPolicy Bypass -File scripts\start-local.ps1            # 启动并打开看板
#   powershell -ExecutionPolicy Bypass -File scripts\start-local.ps1 -Translate # 同时启动本地标题翻译
# 需要：Docker Desktop（运行数据库）、Node.js 22+、pnpm。
param(
  [switch]$Translate,
  [switch]$NoBrowser,
  [switch]$Rebuild,
  [string]$ModelDir = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$env:NO_PROXY = '127.0.0.1,localhost,::1'
$env:no_proxy = '127.0.0.1,localhost,::1'
$env:COREPACK_ENABLE_STRICT = '0'
Remove-Item Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue

$port = 3380
$dbPort = 5440
$envFile = Join-Path $root '.env.local'

function Test-Ready {
  try { (Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2).ok -eq $true } catch { $false }
}

if (Test-Ready) {
  Write-Host "看板已经在运行：http://127.0.0.1:$port"
  if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$port" }
  exit 0
}

# 1. Docker 与数据库
& docker info *> $null
if ($LASTEXITCODE -ne 0) { throw '请先启动 Docker Desktop。' }
$exists = (& docker ps -a --filter 'name=^radar-v2-pg$' --format '{{.Names}}')
if (-not $exists) {
  Write-Host '创建数据库容器 radar-v2-pg ...'
  & docker run -d --name radar-v2-pg --restart unless-stopped `
    -e POSTGRES_USER=radar -e POSTGRES_PASSWORD=radar -e POSTGRES_DB=radar -e TZ=Asia/Shanghai `
    -p "127.0.0.1:${dbPort}:5432" -v radar_v2_pgdata:/var/lib/postgresql/data postgres:16-alpine | Out-Null
} else {
  & docker start radar-v2-pg | Out-Null
}
$deadline = (Get-Date).AddSeconds(60)
do {
  Start-Sleep -Milliseconds 800
  & docker exec radar-v2-pg pg_isready -U radar -d radar *> $null
} until ($LASTEXITCODE -eq 0 -or (Get-Date) -gt $deadline)
if ($LASTEXITCODE -ne 0) { throw '数据库启动超时，请查看 docker logs radar-v2-pg。' }

# 2. 翻译服务（可选）
$translatorUrl = ''
if ($Translate) {
  if (-not $ModelDir) {
    $candidates = @((Join-Path $root 'models'), 'E:\selection-radar\models')
    $ModelDir = $candidates | Where-Object { Test-Path (Join-Path $_ 'Hy-MT2-1.8B-Q4_K_M.gguf') } | Select-Object -First 1
    if (-not $ModelDir) { $ModelDir = Join-Path $root 'models'; New-Item -ItemType Directory -Force $ModelDir | Out-Null }
  }
  $t = (& docker ps -a --filter 'name=^radar-v2-translator$' --format '{{.Names}}')
  if (-not $t) {
    & docker run -d --name radar-v2-translator --restart unless-stopped -p 127.0.0.1:3391:8080 `
      -v "${ModelDir}:/models" -v "${root}\deploy\translator.sh:/opt/radar/translator.sh:ro" `
      --entrypoint /bin/sh ghcr.io/ggml-org/llama.cpp:server@sha256:5b43086e3ba7ea5794d72904654f6cd41224a9b1c6ac0398f4940ee380d30f23 /opt/radar/translator.sh | Out-Null
  } else {
    & docker start radar-v2-translator | Out-Null
  }
  $translatorUrl = 'http://127.0.0.1:3391'
}

# 3. 本机配置（首次生成管理员密码）
if (-not (Test-Path $envFile)) {
  $bytes = New-Object byte[] 15
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pwd = [Convert]::ToBase64String($bytes) -replace '[/+=]', ''
  @(
    "DATABASE_URL=postgresql://radar:radar@127.0.0.1:${dbPort}/radar",
    "HOST=127.0.0.1",
    "PORT=$port",
    "ADMIN_USERNAME=radar",
    "ADMIN_PASSWORD=$pwd",
    "TIMEZONE=Asia/Shanghai",
    "TRANSLATOR_URL="
  ) | Set-Content -Encoding ascii $envFile
  Write-Host ''
  Write-Host "首次启动：登录用户名 radar，初始密码 $pwd （已保存在 .env.local，登录后可在设置里修改）" -ForegroundColor Yellow
  Write-Host ''
}
if ($Translate) {
  (Get-Content $envFile) -replace '^TRANSLATOR_URL=.*', "TRANSLATOR_URL=$translatorUrl" | Set-Content -Encoding ascii $envFile
}

# 4. 构建（首次或指定 -Rebuild）
$hasExtension = Test-Path 'apps\extension'
$needExtensionBuild = $hasExtension -and (-not (Test-Path 'apps\extension\dist\all\manifest.json') -or -not (Test-Path 'apps\extension\dist\all\probe.js'))
$needBuild = $Rebuild -or -not (Test-Path 'apps\server\dist\main.js') -or -not (Test-Path 'apps\web\dist\index.html') -or $needExtensionBuild
if ($needBuild) {
  Write-Host '正在构建（首次需要一两分钟）...'
  if (Test-Path 'apps\web\node_modules\vite\bin\vite.js') {
    Push-Location 'apps\web'; & node .\node_modules\vite\bin\vite.js build; $c1 = $LASTEXITCODE; Pop-Location
    if ($c1 -ne 0) { throw '看板构建失败' }
    if ($hasExtension) {
      Push-Location 'apps\extension'; & node build.mjs; $c2 = $LASTEXITCODE; Pop-Location
      if ($c2 -ne 0) { throw '插件构建失败' }
    }
    Push-Location 'apps\server'; & node build.mjs; $c3 = $LASTEXITCODE; Pop-Location
    if ($c3 -ne 0) { throw '后端构建失败' }
  } else {
    & pnpm --filter @radar/web build; if ($LASTEXITCODE -ne 0) { throw '看板构建失败' }
    if ($hasExtension) {
      & pnpm --filter @radar/extension build; if ($LASTEXITCODE -ne 0) { throw '插件构建失败' }
    }
    & pnpm --filter @radar/server build; if ($LASTEXITCODE -ne 0) { throw '后端构建失败' }
  }
}

# 5. 启动后端
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$proc = Start-Process -FilePath (Get-Command node).Source `
  -ArgumentList "--env-file=`"$envFile`"", 'apps\server\dist\main.js' `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $logDir "server-$stamp.log") -RedirectStandardError (Join-Path $logDir "server-$stamp.err.log")

$deadline = (Get-Date).AddSeconds(60)
while (-not (Test-Ready)) {
  if ($proc.HasExited) { throw "后端启动失败，请查看 logs\server-$stamp.err.log" }
  if ((Get-Date) -gt $deadline) { throw "等待后端就绪超时，请查看 logs\server-$stamp.log" }
  Start-Sleep -Milliseconds 500
}
Write-Host "看板已就绪：http://127.0.0.1:$port （后端进程 $($proc.Id)，日志在 logs\）"
if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$port" }
