import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_COALESCE_CONFIG,
  MessageCoalescer,
  coalesceConfigFromEnv,
  coalesceKey,
  isAttachmentOnlyText,
  mergeIncoming,
  mergeMessageTexts,
} from "../src/coalesce.ts";
import { Store } from "../src/db.ts";
import { ingest } from "../src/gateway.ts";
import { ATTACHMENT_FOOTER, attachmentNote } from "../src/inbound.ts";
import { InterruptRegistry } from "../src/interrupt.ts";
import { Members } from "../src/members.ts";

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` ${detail}` : ""}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const imgText = (name) => attachmentNote([{ kind: "image", path: `/workspace/inbox/${name}` }]);
const makeIncoming = (overrides = {}) => ({
  channel: "qq",
  chatId: "user:10001",
  chatType: "dm",
  externalId: "10001",
  displayName: "测试用户",
  text: "hello",
  messageId: `m_${Math.random().toString(36).slice(2, 8)}`,
  addressed: true,
  ...overrides,
});

// ── 1) 纯附件判断与文本合并 ─────────────────────────────────────────────────
{
  const img1 = imgText("20261206201703-a.png");
  const img2 = imgText("20261206201705-b.png");

  check("纯图片识别为 attachment-only", isAttachmentOnlyText(img1) === true);
  check("图文同框不是 attachment-only", isAttachmentOnlyText(`${img1}\n\n整理一下`) === false);
  check("纯文本不是 attachment-only", isAttachmentOnlyText("整理一下这些面试问题") === false);
  check("空文本不是 attachment-only", isAttachmentOnlyText("") === false);

  const mergedTwoImgs = mergeMessageTexts([img1, img2]);
  const footerMatches = mergedTwoImgs.split(ATTACHMENT_FOOTER).length - 1;
  check("两张图合并保留两个路径", mergedTwoImgs.includes("20261206201703-a.png") && mergedTwoImgs.includes("20261206201705-b.png"), mergedTwoImgs);
  check("两张图合并后页脚只出现一次", footerMatches === 1, `footerMatches=${footerMatches}`);

  const mergedWithPrompt = mergeMessageTexts([img1, img2, "整理一下这些面试问题"]);
  check(
    "两张图 + 指令合并结构正确",
    mergedWithPrompt ===
      `[图片] /workspace/inbox/20261206201703-a.png\n[图片] /workspace/inbox/20261206201705-b.png\n${ATTACHMENT_FOOTER}\n\n整理一下这些面试问题`,
    mergedWithPrompt,
  );

  const mergedPlain = mergeMessageTexts(["帮我看下", "src/cli.ts 第 1366 行"]);
  check("连发纯文本按换行合并", mergedPlain === "帮我看下\nsrc/cli.ts 第 1366 行", mergedPlain);

  const mergedIncoming = mergeIncoming([
    makeIncoming({ chatType: "group", chatId: "group:1", addressed: true, mentions: ["10001"], text: "帮看这两张图" }),
    makeIncoming({ chatType: "group", chatId: "group:1", addressed: false, mentions: [], text: img1 }),
  ]);
  check("mergeIncoming 保留 addressed=true 并合并图文", mergedIncoming.addressed === true && mergedIncoming.text.includes("20261206201703-a.png") && mergedIncoming.text.includes("帮看这两张图"));
}

// ── 2) 环境变量配置解析 ─────────────────────────────────────────────────────
{
  const def = coalesceConfigFromEnv({});
  check("默认配置正确", def.textWindowMs === DEFAULT_COALESCE_CONFIG.textWindowMs && def.attachmentWindowMs === DEFAULT_COALESCE_CONFIG.attachmentWindowMs && def.maxWaitMs === DEFAULT_COALESCE_CONFIG.maxWaitMs);

  const disabled = coalesceConfigFromEnv({ PI_RT_DEBOUNCE_MS: "0", PI_RT_DEBOUNCE_ATTACHMENT_MS: "5000" });
  check("PI_RT_DEBOUNCE_MS=0 完全关闭防抖", disabled.textWindowMs === 0 && disabled.attachmentWindowMs === 0 && disabled.maxWaitMs === 0);

  const custom = coalesceConfigFromEnv({ PI_RT_DEBOUNCE_MS: "2000", PI_RT_DEBOUNCE_ATTACHMENT_MS: "1000", PI_RT_DEBOUNCE_MAX_MS: "500" });
  check("窗口约束单调（attachment >= text, max >= attachment）", custom.textWindowMs === 2000 && custom.attachmentWindowMs === 2000 && custom.maxWaitMs === 2000, JSON.stringify(custom));
}

// ── 3) MessageCoalescer 窗口与隔离 ──────────────────────────────────────────
{
  // 3a) 两张纯图在 attachmentWindowMs 内合并为 1 条
  const flushed = [];
  const coalescer = new MessageCoalescer({
    config: { textWindowMs: 40, attachmentWindowMs: 120, maxWaitMs: 500 },
    onFlush: (batch) => {
      flushed.push(batch);
    },
  });

  coalescer.push(makeIncoming({ messageId: "i1", text: imgText("a.png") }), "m1");
  await sleep(70); // > textWindowMs(40), < attachmentWindowMs(120)
  check("纯图等待 attachmentWindowMs（70ms 尚未提前触发）", flushed.length === 0 && coalescer.pendingCount() === 1);

  coalescer.push(makeIncoming({ messageId: "i2", text: imgText("b.png") }), "m2");
  await sleep(170);
  check("两张图合并成 1 条触发", flushed.length === 1 && flushed[0].count === 2, JSON.stringify(flushed));
  check("合并结果包含两张图且 meta 取最新", flushed[0].message.text.includes("a.png") && flushed[0].message.text.includes("b.png") && flushed[0].meta === "m2");
}

{
  // 3b) 纯图后补发文字 → 切回较短的 textWindowMs
  const flushed = [];
  const coalescer = new MessageCoalescer({
    config: { textWindowMs: 50, attachmentWindowMs: 250, maxWaitMs: 800 },
    onFlush: (batch) => flushed.push(batch),
  });

  const t0 = Date.now();
  coalescer.push(makeIncoming({ messageId: "p1", text: imgText("1.png") }), null);
  await sleep(40);
  coalescer.push(makeIncoming({ messageId: "p2", text: imgText("2.png") }), null);
  await sleep(40);
  coalescer.push(makeIncoming({ messageId: "p3", text: "整理成文档" }), null);
  await sleep(110); // 40+40+110=190ms < attachmentWindowMs(250ms)，应已按 textWindowMs(50ms) 触发
  const elapsed = Date.now() - t0;
  check("图+图+文字合并为 1 条且切回短窗口快速触发", flushed.length === 1 && flushed[0].count === 3 && elapsed < 260, `flushed=${flushed.length} elapsed=${elapsed}`);
}

{
  // 3c) maxWaitMs 上限保护：连续消息不能无限拖延
  const flushed = [];
  const coalescer = new MessageCoalescer({
    config: { textWindowMs: 80, attachmentWindowMs: 120, maxWaitMs: 150 },
    onFlush: (batch) => flushed.push(batch),
  });

  coalescer.push(makeIncoming({ messageId: "c1", text: "第一句" }), null);
  await sleep(55);
  coalescer.push(makeIncoming({ messageId: "c2", text: "第二句" }), null);
  await sleep(55);
  coalescer.push(makeIncoming({ messageId: "c3", text: "第三句" }), null);
  await sleep(75); // 累计 185ms > maxWaitMs(150ms)
  check("超过 maxWaitMs 上限强制触发", flushed.length === 1 && flushed[0].count === 3, JSON.stringify(flushed));
}

{
  // 3d) 同群不同说话人隔离 + 不同聊天隔离 + 窗口内 messageId 去重
  const flushed = [];
  const coalescer = new MessageCoalescer({
    config: { textWindowMs: 50, attachmentWindowMs: 100, maxWaitMs: 300 },
    onFlush: (batch) => flushed.push(batch),
  });

  const userA = makeIncoming({ chatType: "group", chatId: "group:99", externalId: "uA", displayName: "甲", messageId: "ga1", text: "甲的第一句" });
  const userB = makeIncoming({ chatType: "group", chatId: "group:99", externalId: "uB", displayName: "乙", messageId: "gb1", text: "乙的消息" });
  const userADup = { ...userA };
  const userA2 = makeIncoming({ chatType: "group", chatId: "group:99", externalId: "uA", displayName: "甲", messageId: "ga2", text: "甲的第二句" });

  check("同群不同人 coalesceKey 不同", coalesceKey(userA) !== coalesceKey(userB));
  coalescer.push(userA, null);
  coalescer.push(userADup, null); // 同 messageId 重投应被忽略
  coalescer.push(userB, null);
  coalescer.push(userA2, null);
  await sleep(100);

  check("同群不同说话人分别触发（共 2 批）", flushed.length === 2, JSON.stringify(flushed.map((b) => b.message.displayName)));
  const batchA = flushed.find((b) => b.message.externalId === "uA");
  const batchB = flushed.find((b) => b.message.externalId === "uB");
  check("甲的两句合并且重复 messageId 未混入", batchA?.count === 2 && batchA?.message.text === "甲的第一句\n甲的第二句", JSON.stringify(batchA));
  check("乙的消息独立不受影响", batchB?.count === 1 && batchB?.message.text === "乙的消息", JSON.stringify(batchB));
}

{
  // 3e) cancelThread：在防抖等待期内喊停，直接取消待发批次
  const flushed = [];
  const coalescer = new MessageCoalescer({
    config: { textWindowMs: 80, attachmentWindowMs: 150, maxWaitMs: 400 },
    onFlush: (batch) => flushed.push(batch),
  });

  coalescer.push(makeIncoming({ messageId: "s1", text: imgText("mistake.png") }), null);
  check("取消前有 1 个待发批次", coalescer.pendingCount() === 1);
  const dropped = coalescer.cancelThread("qq:user:10001");
  check("cancelThread 返回丢弃条数", dropped === 1 && coalescer.pendingCount() === 0, `dropped=${dropped}`);
  await sleep(200);
  check("取消后不会再触发", flushed.length === 0);
}

// ── 4) 复现 04:17 故障场景：修改前（无防抖） vs 修改后（开启防抖）对比 ───────
async function simulateBurst({ debounceConfig, preBusyMs = 0, events }) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-coalesce-sim-"));
  const store = new Store(path.join(dir, "runtime.db"));
  const members = new Members(dir);
  const deps = { store, members, dataDir: dir, ownerName: "测试用户" };
  const busy = new Set();
  const interrupts = new InterruptRegistry();

  const busyReplies = [];
  const taskReplies = [];
  const executedTasks = [];
  let draining = false;

  const runFakeTask = async (task) => {
    executedTasks.push({ id: task.id, prompt: task.prompt });
    // 模拟真实看图/工具耗时 220ms
    await sleep(220);
    const imgCount = (task.prompt.match(/\[图片\]/g) ?? []).length;
    const hasInstruction = task.prompt.includes("整理一下这些面试问题");
    const reply = `处理完成：收到 ${imgCount} 张图，含指令=${hasInstruction}`;
    store.finishTask(task.id, reply);
    taskReplies.push(reply);
  };

  const drainQueue = async () => {
    if (draining) return;
    draining = true;
    try {
      for (;;) {
        const next = store.claimNext(new Set(), busy);
        if (!next) break;
        busy.add(next.thread);
        interrupts.start(next.thread, next.id);
        try {
          await runFakeTask(next);
        } finally {
          interrupts.finish(next.thread);
          busy.delete(next.thread);
        }
      }
    } finally {
      draining = false;
    }
  };

  const processMessage = async (message) => {
    const result = ingest(deps, { ...message, messageId: undefined });
    if (result.duplicate) return;
    if (busy.has(result.thread) || interrupts.current(result.thread)) {
      store.createTask(message.text, dir, result.thread);
      busyReplies.push("上一条还在处理，这条我先记下排队，处理完马上回你。");
      return;
    }
    busy.add(result.thread);
    const taskId = store.createTask(message.text, dir, result.thread);
    store.markRunning(taskId);
    interrupts.start(result.thread, taskId);
    try {
      await runFakeTask(store.getTask(taskId));
    } finally {
      interrupts.finish(result.thread);
      busy.delete(result.thread);
      void drainQueue();
    }
  };

  let coalesceEvents = 0;
  const coalescer = new MessageCoalescer({
    config: debounceConfig,
    onFlush: async ({ message, count }) => {
      if (count > 1) coalesceEvents += 1;
      await processMessage(message);
    },
  });

  if (preBusyMs > 0) {
    // 模拟线程本来就在跑一个旧任务
    const thread = "qq:user:10001";
    busy.add(thread);
    const oldId = store.createTask("旧任务", dir, thread);
    store.markRunning(oldId);
    interrupts.start(thread, oldId);
    setTimeout(() => {
      store.finishTask(oldId, "旧任务完成");
      interrupts.finish(thread);
      busy.delete(thread);
      void drainQueue();
    }, preBusyMs);
  }

  // 按时间表投递连发事件
  let cursor = 0;
  for (const ev of events) {
    const wait = ev.atMs - cursor;
    if (wait > 0) await sleep(wait);
    cursor = ev.atMs;
    if (ev.msg.messageId && !store.claimMessage(ev.msg.channel, ev.msg.messageId)) continue;
    coalescer.push(ev.msg, null);
  }

  // 等待防抖与所有任务执行完毕
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const remaining = store.listTasks(50).filter((t) => t.status === "queued" || t.status === "running");
    if (coalescer.pendingCount() === 0 && busy.size === 0 && remaining.length === 0 && !draining) break;
    await sleep(25);
  }

  const allTasks = store.listTasks(50);
  coalescer.clear();
  members.close();
  store.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows handle */
  }

  return {
    totalTasks: allTasks.length,
    executedTasks,
    busyReplyCount: busyReplies.length,
    taskReplies,
    coalesceEvents,
  };
}

// 场景 A：04:17 真实还原（空闲线程连续发 图1 → 图2 → 「整理一下这些面试问题」）
{
  const burst = [
    { atMs: 0, msg: makeIncoming({ messageId: "e1", text: imgText("20261206201703-D446.png") }) },
    { atMs: 50, msg: makeIncoming({ messageId: "e2", text: imgText("20261206201705-A492.png") }) },
    { atMs: 110, msg: makeIncoming({ messageId: "e3", text: "整理一下这些面试问题" }) },
  ];

  const before = await simulateBurst({
    debounceConfig: { textWindowMs: 0, attachmentWindowMs: 0, maxWaitMs: 0 },
    events: burst,
  });
  const after = await simulateBurst({
    debounceConfig: { textWindowMs: 60, attachmentWindowMs: 140, maxWaitMs: 400 },
    events: burst,
  });

  console.log(
    `COMPARE[场景A 空闲连发2图+指令] 修改前: tasks=${before.totalTasks}, busy提示=${before.busyReplyCount}次, 首任务回复="${before.taskReplies[0]}" | 修改后: tasks=${after.totalTasks}, busy提示=${after.busyReplyCount}次, 首任务回复="${after.taskReplies[0]}"`,
  );

  check("场景A 修改前：3 条消息拆成 3 个任务且触发 2 次排队提示", before.totalTasks === 3 && before.busyReplyCount === 2, JSON.stringify(before));
  check("场景A 修改前：第 1 个任务只看到 1 张图且缺指令", before.taskReplies[0] === "处理完成：收到 1 张图，含指令=false", before.taskReplies[0]);
  check("场景A 修改后：3 条消息合并为 1 个任务且 0 次排队提示", after.totalTasks === 1 && after.busyReplyCount === 0 && after.coalesceEvents === 1, JSON.stringify(after));
  check("场景A 修改后：唯一任务同时看到 2 张图 + 完整指令", after.taskReplies[0] === "处理完成：收到 2 张图，含指令=true", after.taskReplies[0]);
}

// 场景 B：只发 2 张图片、不补文字（如 04:17:04 + 04:17:05）
{
  const twoImages = [
    { atMs: 0, msg: makeIncoming({ messageId: "img1", text: imgText("pic1.png") }) },
    { atMs: 60, msg: makeIncoming({ messageId: "img2", text: imgText("pic2.png") }) },
  ];

  const before = await simulateBurst({
    debounceConfig: { textWindowMs: 0, attachmentWindowMs: 0, maxWaitMs: 0 },
    events: twoImages,
  });
  const after = await simulateBurst({
    debounceConfig: { textWindowMs: 40, attachmentWindowMs: 120, maxWaitMs: 400 },
    events: twoImages,
  });

  console.log(
    `COMPARE[场景B 仅发2张图] 修改前: tasks=${before.totalTasks}, busy提示=${before.busyReplyCount}次 | 修改后: tasks=${after.totalTasks}, busy提示=${after.busyReplyCount}次, 回复="${after.taskReplies[0]}"`,
  );

  check("场景B 修改前：发 2 张图触发 1 次排队提示并建 2 个任务", before.totalTasks === 2 && before.busyReplyCount === 1, JSON.stringify(before));
  check("场景B 修改后：发 2 张图合并为 1 个任务且 0 次排队提示", after.totalTasks === 1 && after.busyReplyCount === 0 && after.taskReplies[0] === "处理完成：收到 2 张图，含指令=false", JSON.stringify(after));
}

// 场景 C：线程本来就在忙时，连发 2 张图 + 指令
{
  const burstWhileBusy = [
    { atMs: 0, msg: makeIncoming({ messageId: "b1", text: imgText("busy1.png") }) },
    { atMs: 40, msg: makeIncoming({ messageId: "b2", text: imgText("busy2.png") }) },
    { atMs: 80, msg: makeIncoming({ messageId: "b3", text: "整理一下这些面试问题" }) },
  ];

  const before = await simulateBurst({
    debounceConfig: { textWindowMs: 0, attachmentWindowMs: 0, maxWaitMs: 0 },
    preBusyMs: 260,
    events: burstWhileBusy,
  });
  const after = await simulateBurst({
    debounceConfig: { textWindowMs: 50, attachmentWindowMs: 120, maxWaitMs: 400 },
    preBusyMs: 260,
    events: burstWhileBusy,
  });

  console.log(
    `COMPARE[场景C 忙碌时连发2图+指令] 修改前: 新增排队任务=${before.totalTasks - 1}, busy提示=${before.busyReplyCount}次 | 修改后: 新增排队任务=${after.totalTasks - 1}, busy提示=${after.busyReplyCount}次`,
  );

  check("场景C 修改前：忙碌时连发 3 条刷屏 3 次排队提示并建 3 个排队任务", before.busyReplyCount === 3 && before.totalTasks === 4, JSON.stringify(before));
  check("场景C 修改后：忙碌时连发 3 条只提示 1 次排队并只建 1 个合并任务", after.busyReplyCount === 1 && after.totalTasks === 2 && after.taskReplies[0] === "处理完成：收到 2 张图，含指令=true", JSON.stringify(after));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
