import { DEFAULT_PROGRESS_DELAYS_MS, ProgressTracker, progressDelaysMs, progressEnabled } from "../src/progress.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass += 1;
    console.log("PASS " + name);
  } else {
    fail += 1;
    console.log("FAIL " + name + (detail ? " " + detail : ""));
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1) defaults drop the 8s spam and support env toggle / custom delays
check("default delays start at 30s (no 8s ping)", DEFAULT_PROGRESS_DELAYS_MS[0] === 30_000 && DEFAULT_PROGRESS_DELAYS_MS.length === 2);
check("enabled by default", progressEnabled({}) === true);
check("PI_RT_PROGRESS_PINGS=0 disables pings", progressEnabled({ PI_RT_PROGRESS_PINGS: "0" }) === false);
check("custom PI_RT_PROGRESS_MS parsed", progressDelaysMs({ PI_RT_PROGRESS_MS: "15000,45000" }).join(",") === "15000,45000");

// 2) activity-aware phrasing
{
  const t = new ProgressTracker({ enabled: false });
  check("no tool yet -> thinking phrasing", t.describe(0).includes("整理思路"), t.describe(0));

  t.observe({ kind: "tool", phase: "start", name: "mcp__fetch__search" });
  check("web search phrasing", t.describe(0).includes("网页"), t.describe(0));

  t.observe({ kind: "tool", phase: "start", name: "mcp__memory__memory_search" });
  check("memory search classified as memory, not web", t.describe(0).includes("记录和文档"), t.describe(0));

  t.observe({ kind: "tool", phase: "start", name: "bash" });
  check("shell tool phrasing", t.describe(0).includes("命令"), t.describe(0));

  t.observe({ kind: "tool", phase: "end", name: "bash" });
  check("after tool ends -> summarizing phrasing", t.describe(0).includes("整理回答"), t.describe(0));

  t.observeText();
  check("after text starts -> wrapping up phrasing", t.describe(0).includes("收尾"), t.describe(0));
}

// 3) calling send or orchestrate mutes host pings
{
  const sent = [];
  const t = new ProgressTracker({ delaysMs: [20, 45], enabled: true });
  t.start((text) => {
    sent.push(text);
  });
  t.observe({ kind: "tool", phase: "start", name: "mcp__spawn__orchestrate" });
  await sleep(70);
  t.stop();
  check("orchestrate mutes host progress pings", sent.length === 0 && t.isMuted === true, JSON.stringify(sent));
}

{
  const sent = [];
  const t = new ProgressTracker({ delaysMs: [20], enabled: true });
  t.start((text) => {
    sent.push(text);
  });
  t.observe({ kind: "tool", phase: "start", name: "mcp__spawn__send" });
  await sleep(45);
  t.stop();
  check("send tool mutes host progress pings", sent.length === 0 && t.isMuted === true, JSON.stringify(sent));
}

// 4) emits real status on schedule and stops cleanly
{
  const sent = [];
  const t = new ProgressTracker({ delaysMs: [20, 60], enabled: true });
  t.observe({ kind: "tool", phase: "start", name: "mcp__fetch__fetch" });
  t.start((text) => {
    sent.push(text);
  });
  await sleep(35);
  t.stop();
  await sleep(50);
  check("emits first wave then stops cleanly", sent.length === 1 && sent[0].includes("网页"), JSON.stringify(sent));
}

// 5) disabled tracker never emits
{
  const sent = [];
  const t = new ProgressTracker({ delaysMs: [15], enabled: false });
  t.start((text) => {
    sent.push(text);
  });
  await sleep(35);
  t.stop();
  check("disabled tracker emits nothing", sent.length === 0, JSON.stringify(sent));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
