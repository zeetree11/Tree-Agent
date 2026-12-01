# 交接手册（另一个模型/人如何接管这个项目）

> 读完这一页就能开始干活：改代码、跑测试、推 GitHub、部署到线上。
> 只写"必须知道、且会踩坑"的东西，其余以代码为准。

---

## 1. 三个位置

| 位置 | 路径 | 说明 |
|---|---|---|
| 本地仓库 | `~/Documents/deepseek-harness/default-workspace/pi-runtime`（Windows） | 开发在这里 |
| GitHub | `https://github.com/zeetree11/Tree-Agent` | 唯一可信版本源，**公开仓库** |
| 生产服务器 | `root@47.111.150.205` | 阿里云 ECS，Debian 13，2 vCPU / 1.7 GB |

**服务器上的目录**

```
/opt/pi-runtime        代码（git clone 出来的工作副本）
/srv/pi-rt/data2       运行时数据：runtime.db、人格、记忆（**不要删**）
/srv/pi-rt/workspace   工作区：附件、产出文件、挂载的 mcp/（630 MB）
/srv/pi-rt/env/        环境变量：pi-rt.env / qq.env / mem0.env（**含密钥，不在仓库里**）
```

**容器内**

```
/app/src       代码
/data          挂载自 /srv/pi-rt/data2
/workspace     挂载自 /srv/pi-rt/workspace
```

---

## 2. 访问方式

**SSH**：需要私钥。密钥和密码**不写在仓库里**，由项目所有者私下提供。

```bash
ssh -i <key> root@47.111.150.205
```

**不需要**给服务器开任何入站端口（飞书是长连接，Web 通道也只监听本机）。

**如果拿不到私钥**：让所有者执行部署（第 5 节的命令可以一行复制给他），
你在本地改代码、推 GitHub 即可——**代码流转不需要服务器权限**。

---

## 3. 本地开发

```bash
npm install            # 或 npm ci
node scripts/test-all.mjs   # 全部测试（当前 1,260 项）
node scripts/leakscan.mjs   # 提交前必跑：扫密钥/地址
```

**约定**

- 提交信息用 `type(scope): 一句话`，例如 `fix(queue): hoist drainQueue`。
- **提交前必须两件事都过**：测试全绿 + leakscan 干净。
- 不提交：`.env`、密钥、`/data`、`node_modules`、生成的 PDF。

---

## 4. 代码地图（改哪里）

| 想做 | 改这里 |
|---|---|
| 通道（飞书/QQ/Web） | `src/channels/*.ts` |
| 单次对话的治理管线（提案/审批/提醒/偏好） | **`src/turn.ts`**（IM 与 Web 共用） |
| 任务执行、pi 子进程 | `src/worker.ts`、`src/rpc.ts` |
| 记忆写入与裁决 | `src/memory.ts`、`src/confidence.ts`、`src/resolve.ts` |
| 记忆注入编排 | `src/context.ts` |
| 工具路由 | `src/tool-router.ts`（`--tools` 硬绑定） |
| 多智能体编排 | `src/orchestrator.ts`、`src/orchestrate-run.ts`、`src/orchestrations.ts` |
| 出站幂等/发送记录 | `src/outbound.ts` |
| 控制 API | `src/api.ts`（`/send`、`/orchestrate`、`/memory`、`/notes`…） |
| MCP servers | `mcp/*.mjs`（memory/fetch/knowledge/spawn） |
| 部署 | `deploy/deploy.sh`、`deploy/Dockerfile` |

---

## 5. 部署（关键：不需要私钥也能做）

**在服务器上执行**：

```bash
git -C /opt/pi-runtime pull    # 或直接跑 deploy.sh，它会自己 fetch + reset
bash /opt/pi-runtime/deploy.sh            # 部署 origin/main
bash /opt/pi-runtime/deploy.sh <commit>   # 部署指定提交（回滚也用这个）
```

`deploy.sh` 做的事：拉代码 → 同步 `mcp/*.mjs` 到 `/srv/pi-rt/workspace/mcp/`
→ `docker build` → 重建 `pi-rt` 和 `pi-rt-qq` 两个容器 → 自检。

**为什么必须同步 mcp**：运行时挂载的是 `/srv/pi-rt/workspace/mcp/`，
**不是镜像里的 `/app/mcp`**——只重建镜像而不复制，工具改动不会生效（踩过）。

**回滚**：`deploy.sh <上一个提交>`，一分钟内回到旧版本。

---

## 6. 线上自检

```bash
docker ps --format '{{.Names}} {{.Status}}' | grep pi-rt   # 两个容器 healthy
docker logs pi-rt --tail 30                               # 无 error/失败
docker exec pi-rt node src/cli.ts ask "只回复两个字：在线"  # 端到端冒烟
```

**队列健康**（曾经出过事故：任务卡在 `queued` 永不执行）：

```bash
docker exec pi-rt node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/runtime.db',{readOnly:true});console.log('queued',db.prepare(\"SELECT COUNT(*) n FROM tasks WHERE status='queued'\").get().n)"
```

**queued 长时间不为 0 就是故障**，不是"在排队"。

---

## 7. 已知的坑（都是真踩过的）

| 坑 | 说明 |
|---|---|
| **`npm ci --ignore-scripts`** | 镜像里跳过安装脚本，任何需要编译的原生模块都装不上（mem0 的 better-sqlite3 就是这么死的） |
| **镜像只读 + 非 root** | 容器 rootfs 只读；写文件只能写 `/tmp`、`/data`、`/workspace` |
| **模型能读到自己的 key** | `cat /data/pi/auth.json` 是通不了的——这是已知且未修的安全缺口，别在简历/面试里说"隔离了" |
| **Qdrant 只是缓存** | 真相在 SQLite；Qdrant 挂了不影响功能，但**撤销记忆不会删向量**（未修） |
| **MCP 工具名带前缀** | `mcp__spawn__send` 这种；改 server 名会改所有工具前缀 |
| **工具路由会隐藏工具** | 被过滤的工具在模型眼里"不存在"，它答"我没有这个能力"时先查路由 |
| **推送常失败** | 到 GitHub 的网络抖动，重试 1–2 次即可 |

---

## 8. 接手后的第一小时建议

1. `git log --oneline -20` 看最近在改什么。
2. `node scripts/test-all.mjs` 确认基线是绿的。
3. 读 `src/turn.ts`、`src/worker.ts`、`src/api.ts` 三个文件，就能理解一次消息的完整路径。
4. 跑一次 `deploy.sh` 确认部署链路可用（**不要改数据目录**）。
5. 再动代码。

---

## 9. 给新模型的启动提示词（可直接粘贴）

```
这是一个个人 Agent 运行时项目（Tree-Agent，构建在 pi 之上）。

请先做三件事，不要写代码：
1. 读仓库根目录的 docs/HANDOFF.md，这是交接手册。
2. 读 src/turn.ts、src/worker.ts、src/api.ts，理解"一条消息从进来到回复"的路径。
3. 跑 node scripts/test-all.mjs，确认基线是绿的（应为 1,260 项左右）。

之后的工作约定：
- 每次改动：测试全绿 + node scripts/leakscan.mjs 干净，才提交。
- 提交信息格式：type(scope): 一句话。
- 部署用 bash /opt/pi-runtime/deploy.sh（服务器上，git 拉取 + 重建容器），
  回滚就是 deploy.sh <上一个提交>。
- 不要动 /srv/pi-rt/data2（运行时数据）和 /srv/pi-rt/env（密钥）。
- 不确定的机制不要声称"已实现"——这个项目反复出现过"写了没接线"的问题，
  判断标准是：生产路径上有没有调用它。
```
