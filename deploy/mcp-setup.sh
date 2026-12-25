#!/usr/bin/env bash
# 给运行时装上 MCP fetch，并启用 bash（沙箱 full）。
#
# 两件事一起改的原因：`safe` 模式排除 bash，而你要 bash，所以只能 full。
# 注意 full 意味着没有工具限制：agent 能以 agent 用户身份在容器内执行任意命令。
set -uo pipefail

ENV=/srv/pi-rt/env/pi-rt.env
MCP_DIR=/srv/pi-rt/workspace/mcp
DATA=/srv/pi-rt/data2
# pi 的 MCP 配置读 ~/.pi/agent/mcp.json，不受 PI_CODING_AGENT_DIR 影响，所以容器里要用
# HOME=/data 才能让配置落在持久化的数据卷上（否则写进容器层，重建即丢）。
CONF_DIR=$DATA/.pi/agent

echo "== 1) 放置 MCP server =="
mkdir -p "$MCP_DIR" "$CONF_DIR"
cp /opt/pi-runtime/mcp/fetch-server.mjs \
   /opt/pi-runtime/mcp/browser-server.mjs \
   /opt/pi-runtime/mcp/memory-server.mjs \
   /opt/pi-runtime/mcp/knowledge-server.mjs \
   /opt/pi-runtime/mcp/spawn-server.mjs \
   "$MCP_DIR/"
cp -r /opt/pi-runtime/mcp/lib "$MCP_DIR/"
chown -R 10001:10001 "$MCP_DIR" "$CONF_DIR"
ls -l "$MCP_DIR"

echo "== 2) 写 MCP 配置 =="
# exposure=direct：默认是 codemode（只能从脚本里调，模型看不到）。
# timeout=900：默认 60 秒会把分钟级的编排/子 agent 判成超时（注意 JSON 内不可写注释）。
cat > "$CONF_DIR/mcp.json" <<'JSON'
{
  "mcpServers": {
    "fetch": {
      "command": "node",
      "args": ["/workspace/mcp/fetch-server.mjs"],
      "exposure": "direct",
      "description": "读取公网网页并返回纯文本（自动去标签、限长）",
      "timeout": 900
    },
    "browser": {
      "command": "node",
      "args": ["/workspace/mcp/browser-server.mjs"],
      "exposure": "direct",
      "description": "通过 CDP 接管真实浏览器标签页（读取 SPA/登录态页面、安全交互与截屏）",
      "timeout": 120
    },
    "memory": {
      "command": "node",
      "args": ["/workspace/mcp/memory-server.mjs"],
      "exposure": "direct",
      "description": "长期记忆语义检索与显式增删改查",
      "timeout": 120
    },
    "knowledge": {
      "command": "node",
      "args": ["/workspace/mcp/knowledge-server.mjs"],
      "exposure": "direct",
      "description": "文档知识库检索与导入",
      "timeout": 120
    },
    "spawn": {
      "command": "node",
      "args": ["/workspace/mcp/spawn-server.mjs"],
      "exposure": "direct",
      "description": "异步编排子 agent、共享便签、路径锁、主动发送与自改申请",
      "timeout": 900
    }
  }
}
JSON
chown 10001:10001 "$CONF_DIR/mcp.json"
chmod 600 "$CONF_DIR/mcp.json"
cat "$CONF_DIR/mcp.json"

# 编排/派发租约：超过这个时间自动放行，避免一个卡住的子任务把后续请求永久挡住。
grep -q '^PI_RT_ORCHESTRATE_MAX_MS=' "$ENV" || echo 'PI_RT_ORCHESTRATE_MAX_MS=900000' >> "$ENV"

echo "== 3) 沙箱切 full =="
if grep -q '^PI_RT_SANDBOX=' "$ENV"; then
  sed -i 's/^PI_RT_SANDBOX=.*/PI_RT_SANDBOX=full/' "$ENV"
else
  echo 'PI_RT_SANDBOX=full' >> "$ENV"
fi
grep '^PI_RT_SANDBOX=' "$ENV"

echo "== 4) 重建容器（env-file 改动必须重建，restart 不生效）=="
docker rm -f pi-rt >/dev/null 2>&1
docker run -d --name pi-rt --restart unless-stopped \
  --env-file "$ENV" \
  -e HOME=/data \
  -v "$DATA":/data -v /srv/pi-rt/workspace:/workspace \
  -e PI_RT_DATA_DIR=/data -e PI_RT_WORKSPACE=/workspace \
  pi-runtime:latest node src/cli.ts serve --channel feishu >/dev/null && echo "  已启动"

sleep 12

echo "== 5) 验证 =="
docker logs pi-rt --tail 4 2>&1 | tr -d '\r'
echo "--- MCP 清单 ---"
docker exec pi-rt node node_modules/.bin/pi mcp list 2>&1 | head -8
echo "--- 沙箱 ---"
docker exec pi-rt node src/cli.ts sandbox 2>&1 | head -8
