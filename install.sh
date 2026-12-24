#!/usr/bin/env bash
# Selection Radar v2 服务器安装 / 升级脚本（Linux + Docker Compose v2）
#   bash install.sh                         # 只监听 127.0.0.1:3380，通过 SSH 隧道访问
#   bash install.sh --domain radar.example.com   # 自动申请 HTTPS 证书，对外提供服务
#   bash install.sh --translate             # 同时启用本地标题翻译（约 1.1 GB 模型，需 4GB 以上内存）
#   bash install.sh --registry https://registry.npmmirror.com   # 构建时使用 npm 镜像
# 重复运行会沿用已有 .env 和数据卷。
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077

domain=''
translate=false
registry=''
while (( $# )); do
  case "$1" in
    --domain) domain="${2:?缺少域名}"; shift 2 ;;
    --translate) translate=true; shift ;;
    --registry) registry="${2:?缺少镜像地址}"; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

command -v docker >/dev/null || { echo '请先安装 Docker Engine。' >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo '请安装 Docker Compose v2。' >&2; exit 1; }
command -v openssl >/dev/null || { echo '缺少 openssl。' >&2; exit 1; }

set_env() {
  local key="$1" value="$2"
  if grep -q "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${value}|" .env
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
}

first_install=false
if [[ ! -f .env ]]; then
  if docker volume ls -q | grep -qx 'selection-radar_pgdata'; then
    echo '发现已有数据库卷，但缺少 .env。请先恢复原来的 .env 再运行。' >&2
    exit 1
  fi
  first_install=true
  admin_password=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
  {
    printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)"
    printf 'ADMIN_USERNAME=radar\n'
    printf 'ADMIN_PASSWORD=%s\n' "$admin_password"
    printf 'TIMEZONE=Asia/Shanghai\n'
    printf 'COMPOSE_PROFILES=\n'
    printf 'TRANSLATOR_URL=\n'
    printf 'RADAR_DOMAIN=\n'
    printf 'TRUST_PROXY=false\n'
  } > .env
fi
chmod 600 .env

profiles=()
current_profiles=$(grep '^COMPOSE_PROFILES=' .env | cut -d= -f2-)
[[ -n "$current_profiles" ]] && IFS=',' read -r -a profiles <<< "$current_profiles"

if [[ -n "$domain" ]]; then
  [[ "$domain" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$ ]] || { echo '域名格式不对。' >&2; exit 2; }
  set_env RADAR_DOMAIN "$domain"
  set_env TRUST_PROXY true
  profiles+=(https)
fi
if $translate; then
  set_env TRANSLATOR_URL http://translator:8080
  profiles+=(translate)
fi
[[ -n "$registry" ]] && set_env NPM_REGISTRY "$registry"
joined=$(printf '%s\n' "${profiles[@]:-}" | grep -v '^$' | sort -u | paste -sd, -)
set_env COMPOSE_PROFILES "$joined"

docker compose --env-file .env up -d --build --wait --wait-timeout 300

echo
echo '================ Selection Radar 已启动 ================'
domain_now=$(grep '^RADAR_DOMAIN=' .env | cut -d= -f2-)
if [[ -n "$domain_now" ]]; then
  echo "访问地址：https://${domain_now}"
else
  echo '访问地址：http://127.0.0.1:3380（仅本机）'
  echo '在你的电脑上执行：ssh -NT -L 127.0.0.1:13380:127.0.0.1:3380 用户@服务器'
  echo '然后浏览器打开：http://127.0.0.1:13380'
fi
if $first_install; then
  echo "登录用户名：radar"
  echo "初始密码：$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)（登录后请在「设置」里修改）"
fi
echo '数据库备份：docker compose exec -T postgres pg_dump -U radar -d radar -Fc > radar-$(date +%F).dump'
