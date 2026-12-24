#!/bin/sh
# 下载并校验翻译模型，然后启动 llama.cpp 服务（OpenAI 兼容接口）。
set -eu
file=Hy-MT2-1.8B-Q4_K_M.gguf
model="/models/$file"
checksum=dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699
if [ ! -s "$model" ]; then
  part=$(mktemp /models/model.XXXXXX)
  trap 'rm -f "$part"' EXIT
  for source in \
    'https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/a0c709d9fac510f2c807aa3af52872340dc37a4a' \
    'https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT2-1.8B-GGUF/resolve/ef1d40b8b315575d30d1eb6579996130b8fc0bb2'; do
    echo "downloading model from $source"
    if curl -fLsS --connect-timeout 15 --speed-limit 1024 --speed-time 60 "$source/$file" -o "$part" \
      && printf '%s  %s\n' "$checksum" "$part" | sha256sum -c -; then
      mv "$part" "$model"
      break
    fi
  done
  [ -s "$model" ] || { echo 'model download or checksum failed' >&2; exit 1; }
fi
exec /app/llama-server -m "$model" -a radar-title --host 0.0.0.0 --port 8080 -t 4 -np 1 -c 4096 --jinja --no-webui
