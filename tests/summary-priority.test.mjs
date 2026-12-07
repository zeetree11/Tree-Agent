import { compose } from "../src/compose.ts";
import { prioritizeSummary } from "../src/summary.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${extra}`}`);
  ok ? pass++ : fail++;
};

const oldOrderSummary = [
  "## 已确认事实",
  `- 背景事实一：${"甲".repeat(220)}`,
  `- 背景事实二：${"乙".repeat(220)}`,
  `- 背景事实三：${"丙".repeat(220)}`,
  "",
  "## 用户指令与偏好",
  "- 按面试形式逐题口述，不会的直说。",
  "",
  "## 未决问题",
  "- 41 题演练停在 Q20（尚未作答），下一轮继续 Q20。",
  "",
  "## 关键实体",
  "- 字节41题-结合本项目.md、state-directive.ts",
].join("\n");

// 1) prioritizeSummary promotes `## 未决问题` to the very top
{
  const promoted = prioritizeSummary(oldOrderSummary);
  check("未决问题被提升到最前面", promoted.startsWith("## 未决问题\n- 41 题演练停在 Q20"), promoted.slice(0, 80));
  check("原有其他段落全部保留", promoted.includes("## 已确认事实") && promoted.includes("## 用户指令与偏好") && promoted.includes("## 关键实体"));
  check("幂等：再次调用输出完全一致", prioritizeSummary(promoted) === promoted);
}

// 2) regression of span 6069: when compose truncates summary from tail, open progress survives
{
  const before = compose(
    [
      { kind: "summary", title: "## 更早对话的摘要", body: oldOrderSummary },
      { kind: "current", title: "## 当前消息", body: "好，接着下一题" },
    ],
    {
      budgetChars: 550,
      policies: {
        summary: { floor: 0, cap: 500, drop: "tail" },
        current: { floor: 0, cap: Number.MAX_SAFE_INTEGER, drop: "none", protected: true },
      },
    },
  );
  const after = compose(
    [
      { kind: "summary", title: "## 更早对话的摘要", body: prioritizeSummary(oldOrderSummary) },
      { kind: "current", title: "## 当前消息", body: "好，接着下一题" },
    ],
    {
      budgetChars: 550,
      policies: {
        summary: { floor: 0, cap: 500, drop: "tail" },
        current: { floor: 0, cap: Number.MAX_SAFE_INTEGER, drop: "none", protected: true },
      },
    },
  );

  check("修改前：尾部截断把 Q20 进度切掉了", !before.prompt.includes("停在 Q20"), before.prompt.slice(-120));
  check("修改后：同等预算截断下 Q20 进度完整保留", after.prompt.includes("停在 Q20"), after.prompt.slice(0, 200));
}

// 3) safe on summaries without `## 未决问题` or empty strings
{
  check("无未决问题段时原样返回", prioritizeSummary("## 已确认事实\n- A") === "## 已确认事实\n- A");
  check("空串安全返回空串", prioritizeSummary("   ") === "");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
