import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSeedPrompt, buildSynthPrompt, orchestrate, parseFollowUps, parseSeeds, sanitizeDeps } from "../src/orchestrate-run.ts";

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} ${detail}`);
  }
}

const seeds = [
  { id: "a", title: "调研", prompt: "调研这个方向" },
  { id: "b", title: "实现", prompt: "实现一个函数" },
];

// 1) end-to-end loop with an injected executor
{
  const events = [];
  const run = await orchestrate(
    seeds,
    {
      runChild: async ({ prompt, thread }) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return `${prompt} 的结果（${thread}）`;
      },
      record: (type, payload) => events.push({ type, payload }),
    },
    { parentThread: "qq:group:1", concurrency: 2 },
  );

  check("both tasks done", run.summary.done === 2, JSON.stringify(run.summary));
  check("results carry output", run.results.length === 2 && run.results.every((r) => r.output.length > 0));
  check("child threads are namespaced", run.results.every((r) => r.output.includes("#oa") || r.output.includes("#ob")), JSON.stringify(run.results));
  check("start recorded", events.some((e) => e.type === "orchestrate_start"));
  check("each dispatch recorded", events.filter((e) => e.type === "orchestrate_dispatch").length === 2);
  check("results recorded", events.filter((e) => e.type === "orchestrate_result").length === 2);
  check("stop recorded with reason", events.some((e) => e.type === "orchestrate_stop" && e.payload.stop));
}

// 2) a failing child is retried, then reported as failed
{
  let calls = 0;
  const run = await orchestrate(
    [{ id: "bad", title: "会失败", prompt: "失败吧" }],
    {
      runChild: async () => {
        calls += 1;
        throw new Error("boom");
      },
    },
    { parentThread: "t", maxAttempts: 2, maxSteps: 5 },
  );
  check("retried once", calls === 2, String(calls));
  check("reported failed", run.summary.failed === 1, JSON.stringify(run.summary));
  check("no results from failures", run.results.length === 0);
}

// 3) bounds are enforced even when children always succeed
{
  const run = await orchestrate(
    Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, title: `任务${i}`, prompt: `做${i}` })),
    { runChild: async ({ prompt }) => prompt },
    { parentThread: "t", maxTasks: 6, maxSteps: 2, concurrency: 2 },
  );
  check("step budget stops early", run.summary.steps === 2, String(run.summary.steps));
  check("not everything ran", run.summary.done < 6, JSON.stringify(run.summary));
  check("stop reason names the bound", /步数上限/.test(run.summary.stop), run.summary.stop);
}

// 4) seed prompt mentions the goal and the count
{
  const prompt = buildSeedPrompt("把 README 的部署章节写清楚", 3);
  check("goal included", prompt.includes("部署章节"));
  check("count included", prompt.includes("3 个"));
  check("asks for JSON", prompt.includes('"tasks"'));
}

// 5) seed parsing tolerates fences, arrays and duplicate ids
{
  const fenced = parseSeeds('```json\n{"tasks":[{"id":"a","title":"一","prompt":"做一"},{"id":"b","title":"二","prompt":"做二"}]}\n```', 2);
  check("fenced json parsed", fenced.length === 2, JSON.stringify(fenced));

  const array = parseSeeds('[{"id":"x","title":"X","prompt":"做X"}]', 3);
  check("bare array parsed", array.length === 1 && array[0].id === "x");

  const dupes = parseSeeds('{"tasks":[{"id":"a","prompt":"1"},{"id":"a","prompt":"2"}]}', 2);
  check("duplicate ids are suffixed", dupes.length === 2 && dupes[0].id !== dupes[1].id, JSON.stringify(dupes.map((s) => s.id)));

  check("garbage yields nothing", parseSeeds("模型没给 JSON", 2).length === 0);
  check("empty prompt skipped", parseSeeds('{"tasks":[{"id":"a","prompt":"  "}]}', 2).length === 0);

  // Leading brackets in prose must not break JSON extraction
  const withProse = parseSeeds(
    '好的，我按 [3] 个维度拆解如下：\n{"tasks":[{"id":"a","title":"性能","prompt":"测延迟"},{"id":"b","title":"成本","prompt":"算费用"}]}',
    2,
  );
  check("prose with brackets before JSON parsed", withProse.length === 2 && withProse[0].id === "a", JSON.stringify(withProse));

  // Common field aliases (subtasks / description / task) and string arrays
  const aliases = parseSeeds('{"subtasks":[{"name":"调研","description":"查文档"},{"title":"实现","task":"写代码"}]}', 2);
  check(
    "subtasks and description/task aliases parsed",
    aliases.length === 2 && aliases[0].title === "调研" && aliases[0].prompt === "查文档" && aliases[1].prompt === "写代码",
    JSON.stringify(aliases),
  );

  const strings = parseSeeds('["分析方案一", "分析方案二"]', 2);
  check("plain string array parsed", strings.length === 2 && strings[0].prompt === "分析方案一", JSON.stringify(strings));

  // deps parsed and cycles / unknown deps stripped safely
  const dagSeeds = parseSeeds(
    '{"tasks":[{"id":"a","title":"调研","prompt":"查A","deps":["missing","a"]},{"id":"b","title":"验证","prompt":"验A","deps":["a"]}]}',
    2,
  );
  check("unknown/self deps stripped and valid dep kept", dagSeeds[0].deps.length === 0 && dagSeeds[1].deps.join(",") === "a", JSON.stringify(dagSeeds));

  const cyclic = sanitizeDeps([
    { id: "x", title: "X", prompt: "px", deps: ["y"] },
    { id: "y", title: "Y", prompt: "py", deps: ["x"] },
  ]);
  check("cycle broken so at least one root has no deps", cyclic.some((s) => s.deps.length === 0), JSON.stringify(cyclic));
}

// 6) DAG deps + filesystem blackboard artifacts + dynamic follow-ups + synthesizer prompt
{
  const artifactDir = mkdtempSync(path.join(tmpdir(), "pi-orch-art-"));
  try {
    const order = [];
    const seenPrompts = new Map();
    const events = [];

    const run = await orchestrate(
      [
        { id: "research", title: "调研资料", prompt: "查一下方案对比", deps: [] },
        { id: "verify", title: "验证结论", prompt: "核对调研结论", deps: ["research"] },
      ],
      {
        record: (type, payload) => events.push({ type, payload }),
        runChild: async ({ prompt, task }) => {
          order.push(task.id);
          seenPrompts.set(task.id, prompt);
          if (task.id === "research") {
            return '调研发现 A 更快，但缺边界测试。\n<!--followup: {"id":"extra","title":"补充测试","prompt":"验证边界条件"}-->';
          }
          return `${task.id} 完成`;
        },
      },
      { parentThread: "feishu:oc_1", concurrency: 2, maxTasks: 5, artifactDir },
    );

    check("DAG order respected (research before verify)", order.indexOf("research") < order.indexOf("verify"), JSON.stringify(order));
    check("dynamic followup task executed", order.includes("extra") && run.summary.done === 3, JSON.stringify({ order, summary: run.summary }));
    check("followup token stripped from stored output", !run.results.find((r) => r.id === "research")?.output.includes("<!--followup:"));
    check("followup event recorded", events.some((e) => e.type === "orchestrate_followup"));

    const researchFile = run.results.find((r) => r.id === "research")?.artifactPath;
    check("artifact markdown written to blackboard dir", Boolean(researchFile && existsSync(researchFile)), String(researchFile));
    check("artifact file contains task content", researchFile ? readFileSync(researchFile, "utf8").includes("调研发现 A 更快") : false);
    check(
      "dependent task receives prior output and artifact path",
      (seenPrompts.get("verify") ?? "").includes("调研发现 A 更快") && (seenPrompts.get("verify") ?? "").includes(researchFile ?? ""),
      seenPrompts.get("verify"),
    );

    const synthPrompt = buildSynthPrompt("选型对比", run);
    check("synth prompt includes goal, roles and artifact path", synthPrompt.includes("选型对比") && synthPrompt.includes(researchFile ?? ""));

    const parsedFollow = parseFollowUps('正文\n<!--followup: {"id":"f1","title":"核查","prompt":"核查数据"}-->', "p1");
    check("parseFollowUps extracts directive and cleans text", parsedFollow.cleaned === "正文" && parsedFollow.followUps.length === 1);
  } finally {
    rmSync(artifactDir, { recursive: true, force: true });
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
