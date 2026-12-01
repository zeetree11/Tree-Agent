#!/usr/bin/env bash
# 一键部署：从 GitHub 拉代码 → 构建镜像 → 重建两个容器 → 自检。
#
# 为什么是 git 而不是 scp 打包：交接时不需要把私钥给任何人——只要机器能读这个仓库，
# 谁都能部署，且部署的就是仓库里那一版，不存在"服务器上跑的到底是哪个提交"的疑问。
#
# 用法：
#   ssh root@<host> 'bash /opt/pi-runtime/deploy.sh'          # 部署 origin/main
#   bash deploy.sh <ref>                                     # 部署指定分支/提交
#
# 前置条件（都在服务器上，不在仓库里）：
#   /srv/pi-rt/env/*.env       环境变量（密钥在这里）
#   /srv/pi-rt/data2           运行时数据（SQLite、人格、记忆）
#   /srv/pi-rt/workspace       工作区（附件、产物）
#   docker network pi-rt-net   容器网络（qdrant 也在这里）
set -euo pipefail

REPO="${PI_RT_REPO:-https://github.com/zeetree11/Tree-Agent.git}"
SRC="/opt/pi-runtime"
DATA="/srv/pi-rt/data2"
WORK="/srv/pi-rt/workspace"
ENVDIR="/srv/pi-rt/env"
REF="${1:-origin/main}"
IMAGE="pi-runtime:latest"

say() { printf '\n[deploy] %s\n' "$1"; }

say "同步代码 → $REF"
if [ -d "$SRC/.git" ]; then
  git -C "$SRC" fetch --prune origin
  git -C "$SRC" reset --hard "$REF"
else
  rm -rf "$SRC"
  git clone "$REPO" "$SRC"
  git -C "$SRC" checkout --detach "$REF" 2>/dev/null || true
fi
echo "  提交：$(git -C "$SRC" rev-parse --short HEAD) $(git -C "$SRC" log -1 --format=%s)"

say "同步 MCP server 到工作区（运行时挂载的是这里，不是镜像里的）"
mkdir -p "$WORK/mcp/lib"
cp -f "$SRC"/mcp/*.mjs "$WORK/mcp/" 2>/dev/null || true
cp -f "$SRC"/mcp/lib/*.mjs "$WORK/mcp/lib/" 2>/dev/null || true

say "构建镜像"
docker build -f "$SRC/deploy/Dockerfile" -t "$IMAGE" "$SRC"

say "重建容器"
COMMON=(--restart unless-stopped
  --memory=700m --memory-swap=900m --cpus=1.2 --pids-limit=512
  --cap-drop=ALL --security-opt=no-new-privileges --read-only
  --tmpfs /tmp:size=192m,mode=1777 --tmpfs /run:size=16m
  -e HOME=/data -e PI_RT_DATA_DIR=/data -e PI_RT_WORKSPACE=/workspace
  -e PI_RT_CODEMODE=1 -e MEM0_QDRANT_URL=http://qdrant:6333
  -v "$DATA:/data" -v "$WORK:/workspace")

for name in pi-rt pi-rt-qq; do docker rm -f "$name" >/dev/null 2>&1 || true; done

docker run -d --name pi-rt "${COMMON[@]}" --network pi-rt-net \
  --env-file "$ENVDIR/pi-rt.env" --env-file "$ENVDIR/mem0.env" \
  -e PI_RT_DIGEST_HOUR=22 \
  "$IMAGE" node src/cli.ts serve --channel feishu >/dev/null

docker run -d --name pi-rt-qq "${COMMON[@]}" --network pi-rt-net \
  --env-file "$ENVDIR/pi-rt.env" --env-file "$ENVDIR/mem0.env" --env-file "$ENVDIR/qq.env" \
  "$IMAGE" node src/cli.ts serve --channel qq --no-maintenance >/dev/null

say "自检"
sleep 15
docker ps --format '{{.Names}} {{.Status}}' | grep pi-rt
docker logs pi-rt --since 1m 2>&1 | grep -iE "error|失败" | tail -5 && echo "  ⚠️ 日志里有异常" || echo "  日志无异常"

echo
echo "完成：$(git -C "$SRC" rev-parse --short HEAD)"
