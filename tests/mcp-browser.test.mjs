import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertBrowserUrl,
  assertCdpEndpoint,
  handleRpcMessage,
  loadBrowserConfig,
  matchDomainPattern,
} from "../mcp/browser-server.mjs";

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

/** Minimal deterministic in-memory WebSocket fake for CDP unit testing (no real socket). */
class FakeCdpWebSocket {
  constructor(handler) {
    this.emitter = new EventEmitter();
    this.handler = handler;
    queueMicrotask(() => this.emitter.emit("open"));
  }
  addEventListener(type, fn) {
    this.emitter.on(type, fn);
  }
  send(raw) {
    const req = JSON.parse(raw);
    const emit = (payload) => {
      queueMicrotask(() => this.emitter.emit("message", { data: JSON.stringify(payload) }));
    };
    this.handler(req, emit);
  }
  close() {
    this.emitter.emit("close");
  }
}

// 1) URL, SSRF, metadata, allowlist & denylist guards
{
  check("wildcard domain matches apex and subdomain", matchDomainPattern("docs.feishu.cn", "*.feishu.cn") && matchDomainPattern("feishu.cn", "*.feishu.cn") && !matchDomainPattern("evilfeishu.cn", "*.feishu.cn"));

  const expectBlocked = async (label, raw, opts = {}) => {
    let blocked = false;
    let msg = "";
    try {
      await assertBrowserUrl(raw, { lookup: async () => [{ address: "93.184.216.34" }], ...opts });
    } catch (e) {
      blocked = true;
      msg = e.message;
    }
    check(label, blocked, msg);
  };

  await expectBlocked("blocks file://", "file:///etc/passwd");
  await expectBlocked("blocks chrome://", "chrome://settings");
  await expectBlocked("blocks javascript:", "javascript:alert(1)");
  await expectBlocked("blocks localhost by default", "http://localhost:5173/");
  await expectBlocked("blocks 127.0.0.1 by default", "http://127.0.0.1:8788/");
  await expectBlocked("blocks 10.x private IP", "http://10.0.0.5/");
  await expectBlocked("blocks 192.168.x private IP", "http://192.168.1.1/");
  await expectBlocked("blocks AWS metadata even with allowPrivate", "http://169.254.169.254/latest/meta-data", { allowPrivate: true });
  await expectBlocked("blocks Alibaba metadata even with allowPrivate", "http://100.100.100.200/latest/meta-data", { allowPrivate: true });
  await expectBlocked("blocks GCP metadata even with allowPrivate", "http://metadata.google.internal/", { allowPrivate: true });
  await expectBlocked("blocks DNS rebinding to loopback", "https://rebind.example.com/", {
    lookup: async () => [{ address: "127.0.0.1" }],
  });
  await expectBlocked("blocks DNS rebinding to cloud metadata even with allowPrivate", "https://meta.example.com/", {
    allowPrivate: true,
    lookup: async () => [{ address: "169.254.169.254" }],
  });
  await expectBlocked("blocks denylisted domain", "https://pay.bank.com/account", {
    denyDomains: ["*.bank.com"],
  });
  await expectBlocked("blocks domain outside allowlist", "https://other.org/", {
    allowDomains: ["github.com", "*.feishu.cn"],
  });

  // Allowed cases
  const okPublic = await assertBrowserUrl("https://github.com/yetone/alma", {
    allowDomains: ["github.com"],
    lookup: async () => [{ address: "140.82.112.4" }],
  });
  check("allows public allowlisted URL", okPublic.hostname === "github.com");

  const okLocal = await assertBrowserUrl("http://127.0.0.1:5173/app", { allowPrivate: true });
  check("allows loopback when allowPrivate=true", okLocal.port === "5173");

  // CDP endpoint guard
  let remoteBlocked = false;
  try {
    assertCdpEndpoint("http://192.168.1.50:9222", false);
  } catch {
    remoteBlocked = true;
  }
  check("assertCdpEndpoint blocks remote host by default", remoteBlocked);
  check("assertCdpEndpoint allows loopback", assertCdpEndpoint("http://127.0.0.1:9222", false).hostname === "127.0.0.1");
}

// 2) Full MCP tools flow with mocked CDP HTTP + WebSocket (zero network)
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-rt-browser-test-"));
try {
  const baseConfig = loadBrowserConfig({
    MCP_BROWSER_CDP_URL: "http://127.0.0.1:9222",
    MCP_BROWSER_DENY_DOMAINS: "secret.bank.com",
    MCP_BROWSER_SCREENSHOT_DIR: tmpDir,
    MCP_BROWSER_MAX_CHARS: "500",
  });

  const mockTargets = [
    { id: "t-internal", type: "page", title: "Settings", url: "chrome://settings", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t-internal" },
    { id: "t-denied", type: "page", title: "Bank", url: "https://secret.bank.com/home", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t-denied" },
    { id: "t-1", type: "page", title: "Alma Repo", url: "https://github.com/yetone/alma", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t-1" },
  ];

  let nextEvalUrl = "https://github.com/yetone/alma";
  let nextEvalText = "Rendered SPA content from logged-in browser session.";
  let lastDispatchedKey = null;

  const mockFetch = async (url, init) => {
    const href = String(url);
    if (href.endsWith("/json/version")) {
      return new Response(JSON.stringify({ Browser: "Chrome/130.0" }), { status: 200 });
    }
    if (href.endsWith("/json/list")) {
      return new Response(JSON.stringify(mockTargets), { status: 200 });
    }
    if (href.includes("/json/new?")) {
      if (init?.method === "PUT") {
        return new Response(
          JSON.stringify({ id: "t-new", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/t-new" }),
          { status: 200 },
        );
      }
    }
    return new Response("not found", { status: 404 });
  };

  const mockCreateWebSocket = () =>
    new FakeCdpWebSocket((req, emit) => {
      if (req.method === "Page.enable") {
        emit({ id: req.id, result: {} });
        return;
      }
      if (req.method === "Page.navigate") {
        emit({ id: req.id, result: { frameId: "f1" } });
        emit({ method: "Page.loadEventFired", params: { timestamp: 1 } });
        return;
      }
      if (req.method === "Input.dispatchKeyEvent") {
        lastDispatchedKey = req.params?.key ?? null;
        emit({ id: req.id, result: {} });
        return;
      }
      if (req.method === "Page.captureScreenshot") {
        // Minimal 1x1 PNG header bytes encoded as base64
        const fakePng = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
        emit({ id: req.id, result: { data: fakePng } });
        return;
      }
      if (req.method === "Runtime.evaluate") {
        const expr = String(req.params?.expression ?? "");
        if (expr.includes("el.click()")) {
          emit({ id: req.id, result: { result: { value: { ok: true, label: "Submit" } } } });
          return;
        }
        if (expr.includes("dispatchEvent(new Event(\"input\"")) {
          emit({ id: req.id, result: { result: { value: { ok: true } } } });
          return;
        }
        if (expr.includes("window.scrollBy")) {
          emit({ id: req.id, result: { result: { value: { y: 600 } } } });
          return;
        }
        if (expr.startsWith("Boolean(document.querySelector(")) {
          emit({ id: req.id, result: { result: { value: true } } } );
          return;
        }
        emit({
          id: req.id,
          result: {
            result: {
              value: {
                title: "Alma Repo",
                url: nextEvalUrl,
                text: nextEvalText,
                links: [{ text: "Issues", href: "https://github.com/yetone/alma/issues" }],
              },
            },
          },
        });
        return;
      }
      emit({ id: req.id, result: {} });
    });

  const callOpts = {
    config: baseConfig,
    fetch: mockFetch,
    createWebSocket: mockCreateWebSocket,
    lookup: async () => [{ address: "140.82.112.4" }],
  };

  // initialize & tools/list
  const init = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, callOpts);
  check("initialize returns browser serverInfo", init?.result?.serverInfo?.name === "browser");

  const listNormal = await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, callOpts);
  check("normal mode exposes 5 browser tools", listNormal?.result?.tools?.length === 5);

  const listRo = await handleRpcMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { ...callOpts, config: { ...baseConfig, readonly: true } },
  );
  check("readonly mode hides browser_act", listRo?.result?.tools?.length === 4 && !listRo.result.tools.some((t) => t.name === "browser_act"));

  // browser_tabs filters internal & denied targets
  const tabsRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_tabs", arguments: {} } },
    callOpts,
  );
  const tabsText = tabsRes?.result?.content?.[0]?.text ?? "";
  check("browser_tabs returns visible tab & hides chrome:// and denied domain", tabsRes?.result?.isError === false && tabsText.includes("Alma Repo") && !tabsText.includes("chrome://") && !tabsText.includes("secret.bank.com"), tabsText);

  // browser_open reads SPA content + links
  const openRes = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "browser_open", arguments: { url: "https://github.com/yetone/alma", waitMs: 0, includeLinks: true } },
    },
    callOpts,
  );
  const openText = openRes?.result?.content?.[0]?.text ?? "";
  check("browser_open returns rendered text and links", openRes?.result?.isError === false && openText.includes("Rendered SPA content") && openText.includes("Issues"), openText);

  // Post-navigation redirect guard: JS redirect to cloud metadata must be rejected!
  nextEvalUrl = "http://169.254.169.254/latest/meta-data";
  const redirRes = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "browser_open", arguments: { url: "https://github.com/yetone/alma", waitMs: 0 } },
    },
    callOpts,
  );
  check("post-navigation redirect to cloud metadata blocked", redirRes?.result?.isError === true && /云元数据/.test(redirRes.result.content[0].text), JSON.stringify(redirRes));
  nextEvalUrl = "https://github.com/yetone/alma";

  // browser_read reads existing tab without navigating
  const readRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "browser_read", arguments: { tabId: "t-1" } } },
    callOpts,
  );
  check("browser_read returns tab content", readRes?.result?.isError === false && readRes.result.content[0].text.includes("Rendered SPA content"));

  // browser_act: click, type, press, scroll, wait + readonly block
  const clickRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "browser_act", arguments: { action: "click", text: "Submit", waitMs: 0 } } },
    callOpts,
  );
  check("browser_act click succeeds", clickRes?.result?.isError === false && clickRes.result.content[0].text.includes("已点击：Submit"));

  const typeRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "browser_act", arguments: { action: "type", selector: "#q", text: "tree-agent", waitMs: 0 } } },
    callOpts,
  );
  check("browser_act type succeeds", typeRes?.result?.isError === false && typeRes.result.content[0].text.includes("输入 10 个字符"));

  const pressRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "browser_act", arguments: { action: "press", key: "Enter", waitMs: 0 } } },
    callOpts,
  );
  check("browser_act press dispatches allowed key", pressRes?.result?.isError === false && lastDispatchedKey === "Enter");

  const badKeyRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "browser_act", arguments: { action: "press", key: "Meta+Alt+Delete" } } },
    callOpts,
  );
  check("browser_act rejects unsupported key", badKeyRes?.result?.isError === true && /不支持的按键/.test(badKeyRes.result.content[0].text));

  const roActRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "browser_act", arguments: { action: "scroll" } } },
    { ...callOpts, config: { ...baseConfig, readonly: true } },
  );
  check("readonly mode rejects browser_act call", roActRes?.result?.isError === true && /只读模式/.test(roActRes.result.content[0].text));

  // browser_screenshot writes sanitized PNG strictly inside screenshotDir
  const shotRes = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { tabId: "t-1", name: "../../etc/evil" } },
    },
    callOpts,
  );
  const shotText = shotRes?.result?.content?.[0]?.text ?? "";
  const pathMatch = /截图已保存：(.+)/.exec(shotText);
  const savedPath = pathMatch ? pathMatch[1].trim() : "";
  check("browser_screenshot saves inside screenshotDir without traversal", shotRes?.result?.isError === false && savedPath.startsWith(tmpDir) && existsSync(savedPath), shotText);
  check("screenshot file has PNG magic bytes", savedPath && readFileSync(savedPath).subarray(0, 4).toString("hex") === "89504e47");
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 3) Real stdio child-process handshake test
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const serverPath = path.join(here, "..", "mcp", "browser-server.mjs");
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
    let index;
    while ((index = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, index).trim();
      out = out.slice(index + 1);
      if (!line) continue;
      const waiter = waiters.shift();
      if (waiter) waiter(JSON.parse(line));
    }
  });
  const rpc = (payload) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout for ${payload.method}`)), 5000);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  check("stdio initialize works", init?.result?.serverInfo?.name === "browser");
  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  check("stdio tools/list returns 5 tools", list?.result?.tools?.length === 5);
  const blocked = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_open", arguments: { url: "file:///etc/passwd" } },
  });
  check("stdio browser_open rejects file://", blocked?.result?.isError === true);
  child.kill();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
