#!/usr/bin/env node
/**
 * Zero-dependency MCP server for driving a real browser via Chrome DevTools Protocol (CDP).
 *
 * Why CDP attach instead of bundling Playwright/Puppeteer:
 * 1. Reuses the user's already-logged-in Chrome/Edge session (Alma-style Chrome Browser Relay):
 *    SPA pages, corporate docs, and authenticated dashboards work without re-entering passwords.
 * 2. Node 22+ ships native `fetch` and `WebSocket`, so raw CDP over HTTP + WS needs zero npm
 *    dependencies and keeps the runtime image tiny and auditable.
 * 3. Optional `MCP_BROWSER_AUTO_LAUNCH=1` can still spin up a local headless Chromium/Edge on
 *    demand when no existing CDP port is listening.
 *
 * Security boundaries:
 * - No arbitrary JS eval tool is exposed: the model cannot read `document.cookie` or storage.
 * - Strict URL policy (`http`/`https` only, cloud metadata unconditionally blocked, private/local
 *   blocked unless `MCP_BROWSER_ALLOW_PRIVATE=1`, optional allowlist/denylist domains).
 * - Post-navigation URL re-validation catches 302/JS redirects to disallowed destinations.
 * - `MCP_BROWSER_READONLY=1` hides and refuses `browser_act`.
 * - Screenshots are written strictly inside `MCP_BROWSER_SCREENSHOT_DIR` with sanitized filenames.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "browser";
const VERSION = "1.0.0";
const PROTOCOL_VERSION = "2024-11-05";

const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_WAIT_MS = 10_000;

const ALLOWED_KEYS = new Map([
  ["Enter", { key: "Enter", code: "Enter", keyCode: 13 }],
  ["Escape", { key: "Escape", code: "Escape", keyCode: 27 }],
  ["Tab", { key: "Tab", code: "Tab", keyCode: 9 }],
  ["Backspace", { key: "Backspace", code: "Backspace", keyCode: 8 }],
  ["Space", { key: " ", code: "Space", keyCode: 32 }],
  ["ArrowDown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40 }],
  ["ArrowUp", { key: "ArrowUp", code: "ArrowUp", keyCode: 38 }],
  ["ArrowLeft", { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }],
  ["ArrowRight", { key: "ArrowRight", code: "ArrowRight", keyCode: 39 }],
  ["PageDown", { key: "PageDown", code: "PageDown", keyCode: 34 }],
  ["PageUp", { key: "PageUp", code: "PageUp", keyCode: 33 }],
  ["Home", { key: "Home", code: "Home", keyCode: 36 }],
  ["End", { key: "End", code: "End", keyCode: 35 }],
]);

// Cloud metadata endpoints are NEVER legitimate for a model-driven browser, even with allowPrivate.
const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "fd00:ec2::254",
]);

function parseCsvEnv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function loadBrowserConfig(env = process.env) {
  const num = (val, fallback, min) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  const workspace = env.PI_RT_WORKSPACE || process.cwd();
  return {
    cdpUrl: String(env.MCP_BROWSER_CDP_URL || DEFAULT_CDP_URL).replace(/\/+$/, ""),
    allowRemoteCdp: env.MCP_BROWSER_ALLOW_REMOTE_CDP === "1",
    timeoutMs: num(env.MCP_BROWSER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000),
    maxChars: num(env.MCP_BROWSER_MAX_CHARS, DEFAULT_MAX_CHARS, 500),
    allowDomains: parseCsvEnv(env.MCP_BROWSER_ALLOW_DOMAINS),
    denyDomains: parseCsvEnv(env.MCP_BROWSER_DENY_DOMAINS),
    allowPrivate: env.MCP_BROWSER_ALLOW_PRIVATE === "1",
    readonly: env.MCP_BROWSER_READONLY === "1",
    autoLaunch: env.MCP_BROWSER_AUTO_LAUNCH === "1",
    executablePath: env.MCP_BROWSER_EXECUTABLE || "",
    screenshotDir: path.resolve(env.MCP_BROWSER_SCREENSHOT_DIR || path.join(workspace, "artifacts", "browser")),
  };
}

// ── URL & Domain Guards ───────────────────────────────────────────────────────────────────

export function isMetadataAddress(hostOrIp) {
  const lower = String(hostOrIp ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA_HOSTS.has(lower)) return true;
  if (lower.startsWith("::ffff:")) return isMetadataAddress(lower.slice(7));
  return false;
}

export function isPrivateAddress(address) {
  const clean = String(address ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(clean);
  if (version === 4) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("fe80")) return true;
    if (clean.startsWith("::ffff:")) return isPrivateAddress(clean.slice(7));
    return false;
  }
  return false;
}

/** Match a hostname against exact domain (`example.com`) or wildcard (`*.example.com`). */
export function matchDomainPattern(hostname, pattern) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  const rule = String(pattern ?? "").trim().toLowerCase();
  if (!host || !rule) return false;
  if (rule.startsWith("*.")) {
    const suffix = rule.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === rule || host.endsWith(`.${rule}`);
}

export async function assertBrowserUrl(raw, options = {}) {
  let url;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    throw new Error(`不是合法 URL：${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`只允许 http/https，收到：${url.protocol}`);
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isMetadataAddress(host)) {
    throw new Error(`拒绝访问云元数据地址：${host}`);
  }

  const denyDomains = options.denyDomains ?? [];
  if (denyDomains.some((pattern) => matchDomainPattern(host, pattern))) {
    throw new Error(`域名在黑名单中，已拒绝：${host}`);
  }

  const allowDomains = options.allowDomains ?? [];
  if (allowDomains.length > 0 && !allowDomains.some((pattern) => matchDomainPattern(host, pattern))) {
    throw new Error(`域名不在允许白名单中，已拒绝：${host}`);
  }

  const allowPrivate = Boolean(options.allowPrivate);
  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost")) {
      throw new Error("拒绝访问本机地址（如需调试本地页面请设置 MCP_BROWSER_ALLOW_PRIVATE=1）");
    }
    if (isIP(host) && isPrivateAddress(host)) {
      throw new Error(`拒绝访问内网地址：${host}`);
    }
  }

  // DNS-rebinding guard: always check resolved IPs against cloud metadata, and against private
  // ranges unless `allowPrivate` is explicitly enabled.
  if (!isIP(host)) {
    const lookupImpl = options.lookup ?? lookup;
    try {
      const records = await lookupImpl(host, { all: true });
      for (const record of records) {
        if (isMetadataAddress(record.address)) {
          throw new Error(`拒绝访问解析到云元数据的地址：${host} -> ${record.address}`);
        }
        if (!allowPrivate && isPrivateAddress(record.address)) {
          throw new Error(`拒绝访问解析到内网的地址：${host} -> ${record.address}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("拒绝")) throw error;
      // Resolution failure here is fine; Chrome itself will report navigation failure.
    }
  }

  return url;
}

export function assertCdpEndpoint(cdpUrl, allowRemote = false) {
  let url;
  try {
    url = new URL(cdpUrl);
  } catch {
    throw new Error(`无效的 CDP 地址：${cdpUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`CDP 地址必须为 http/https：${cdpUrl}`);
  }
  if (!allowRemote) {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      throw new Error(`默认只允许连接本机 CDP（127.0.0.1 / localhost），收到：${host}（如需远程请设 MCP_BROWSER_ALLOW_REMOTE_CDP=1）`);
    }
  }
  return url;
}

// ── Tool Definitions ──────────────────────────────────────────────────────────────────────

const TABS_TOOL = {
  name: "browser_tabs",
  description:
    "列出当前已连接浏览器中打开的 HTTP(S) 标签页（id、标题、URL）。" +
    "适合先确认用户已打开或已登录的页面，再用 browser_read 读取，无需重复登录。",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const OPEN_TOOL = {
  name: "browser_open",
  description:
    "在真实浏览器中打开一个 URL（支持 SPA 动态渲染与复用当前浏览器登录态），等待加载完成后返回页面标题、最终 URL 与可读正文。" +
    "普通静态公网文章优先用 fetch；遇到动态渲染或需要登录态的页面时用本工具。",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "要打开的绝对 http(s) URL。" },
      tabId: { type: "string", description: "可选：在已有标签页内跳转；留空则新开标签页。" },
      waitMs: { type: "integer", minimum: 0, maximum: 10000, description: "加载后额外等待毫秒数（SPA 渲染用，默认 600）。" },
      selector: { type: "string", description: "可选：仅提取指定 CSS 选择器内的文本。" },
      includeLinks: { type: "boolean", description: "是否附带页面前 20 条主要链接（默认 false）。" },
    },
    required: ["url"],
    additionalProperties: false,
  },
};

const READ_TOOL = {
  name: "browser_read",
  description:
    "读取当前已打开标签页的渲染后文本内容（不触发页面跳转），适合查看用户已登录页面或操作后的结果。",
  inputSchema: {
    type: "object",
    properties: {
      tabId: { type: "string", description: "可选：目标标签页 ID（来自 browser_tabs）；留空则读取第一个可用标签页。" },
      selector: { type: "string", description: "可选：仅读取指定 CSS 选择器内的文本。" },
      includeLinks: { type: "boolean", description: "是否附带页面前 20 条主要链接（默认 false）。" },
    },
    additionalProperties: false,
  },
};

const ACT_TOOL = {
  name: "browser_act",
  description:
    "在浏览器标签页中执行安全的结构化交互：click（点击选择器或可见文字）、type（向输入框填文本）、press（按键如 Enter）、scroll（滚动）、wait（等待元素或时长），并返回更新后的页面摘要。",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["click", "type", "press", "scroll", "wait"], description: "交互动作类型。" },
      tabId: { type: "string", description: "可选：目标标签页 ID；留空则操作第一个可用标签页。" },
      selector: { type: "string", description: "click / type / wait 时使用的 CSS 选择器。" },
      text: { type: "string", description: "click 时可按可见按钮/链接文字匹配；type 时为要输入的文本。" },
      key: { type: "string", description: "press 时的按键名，如 Enter / Escape / Tab / ArrowDown。" },
      direction: { type: "string", enum: ["down", "up", "top", "bottom"], description: "scroll 方向，默认 down。" },
      pixels: { type: "integer", minimum: 50, maximum: 5000, description: "scroll 像素距离，默认 600。" },
      waitMs: { type: "integer", minimum: 100, maximum: 10000, description: "wait 毫秒数或操作后等待时长。" },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

const SCREENSHOT_TOOL = {
  name: "browser_screenshot",
  description:
    "对指定浏览器标签页截屏并保存为 PNG 文件，返回落盘路径（后续可用 send 工具发给用户）。",
  inputSchema: {
    type: "object",
    properties: {
      tabId: { type: "string", description: "可选：目标标签页 ID；留空则截取第一个可用标签页。" },
      name: { type: "string", description: "可选：文件名前缀（仅保留字母数字与横线）。" },
      fullPage: { type: "boolean", description: "是否截取整页（默认 false，仅视口）。" },
    },
    additionalProperties: false,
  },
};

export function listedTools(config) {
  return config.readonly
    ? [TABS_TOOL, OPEN_TOOL, READ_TOOL, SCREENSHOT_TOOL]
    : [TABS_TOOL, OPEN_TOOL, READ_TOOL, ACT_TOOL, SCREENSHOT_TOOL];
}

// ── Optional Local Chromium Auto-Launch ───────────────────────────────────────────────────

let launchedBrowser = null;

function findBrowserExecutable(explicitPath = "") {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/microsoft-edge",
          ];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

function cleanupLaunchedBrowser() {
  if (!launchedBrowser) return;
  const { proc, profileDir } = launchedBrowser;
  launchedBrowser = null;
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

async function ensureCdpReady(config, fetchImpl = fetch) {
  const endpoint = assertCdpEndpoint(config.cdpUrl, config.allowRemoteCdp);
  const versionUrl = `${endpoint.origin}/json/version`;

  const probe = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  if (await probe(versionUrl)) return endpoint.origin;

  if (launchedBrowser) {
    if (await probe(`${launchedBrowser.cdpOrigin}/json/version`)) {
      return launchedBrowser.cdpOrigin;
    }
    cleanupLaunchedBrowser();
  }

  if (!config.autoLaunch) {
    throw new Error(
      `无法连接浏览器 CDP（${endpoint.origin}）。请先用调试端口启动 Chrome/Edge，例如：\n` +
        `  chrome --remote-debugging-port=9222\n` +
        `或设置 MCP_BROWSER_AUTO_LAUNCH=1 允许自动拉起无头浏览器。`,
    );
  }

  const exe = findBrowserExecutable(config.executablePath);
  if (!exe) {
    throw new Error("未找到本机 Chrome / Edge / Chromium 可执行文件，请设置 MCP_BROWSER_EXECUTABLE");
  }

  const port = Number(endpoint.port) || 9222;
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "pi-rt-browser-"));
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const cdpOrigin = `http://127.0.0.1:${port}`;
  launchedBrowser = { proc, profileDir, cdpOrigin };
  proc.once("exit", () => {
    if (launchedBrowser?.proc === proc) cleanupLaunchedBrowser();
  });

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await probe(`${cdpOrigin}/json/version`)) return cdpOrigin;
    await new Promise((r) => setTimeout(r, 200));
  }
  cleanupLaunchedBrowser();
  throw new Error(`自动拉起浏览器后 ${cdpOrigin} 未在 8 秒内就绪`);
}

// ── Minimal CDP WebSocket Session ─────────────────────────────────────────────────────────

export class CdpSession {
  constructor(ws, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.ws = ws;
    this.timeoutMs = timeoutMs;
    this.seq = 0;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.closed = false;

    this.ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        const listeners = this.eventWaiters.get(msg.method);
        if (listeners && listeners.size > 0) {
          for (const fn of [...listeners]) fn(msg.params ?? {});
        }
      }
    });

    const onEnd = (reason) => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    this.ws.addEventListener("close", () => onEnd("CDP 连接已关闭"));
    this.ws.addEventListener("error", () => onEnd("CDP WebSocket 通信错误"));
  }

  static connect(wsUrl, options = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const createWs = options.createWebSocket ?? ((url) => new WebSocket(url));
    return new Promise((resolve, reject) => {
      const ws = createWs(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`连接 CDP WebSocket 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpSession(ws, timeoutMs));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`无法连接 CDP WebSocket：${wsUrl}`));
      });
    });
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error(`CDP 已关闭，无法调用 ${method}`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时（${timeoutMs}ms）：${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = this.timeoutMs) {
    return new Promise((resolve) => {
      let set = this.eventWaiters.get(method);
      if (!set) {
        set = new Set();
        this.eventWaiters.set(method, set);
      }
      const onEvent = (params) => {
        clearTimeout(timer);
        set.delete(onEvent);
        resolve({ fired: true, params });
      };
      const timer = setTimeout(() => {
        set.delete(onEvent);
        resolve({ fired: false, params: null });
      }, timeoutMs);
      set.add(onEvent);
    });
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ── Core Browser Operations (testable with injectable fetch & WebSocket) ──────────────────

function isVisiblePageTarget(target, config) {
  if (!target || target.type !== "page") return false;
  if (!target.webSocketDebuggerUrl) return false;
  let url;
  try {
    url = new URL(target.url || "");
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isMetadataAddress(host)) return false;
  if (config.denyDomains.some((p) => matchDomainPattern(host, p))) return false;
  if (config.allowDomains.length > 0 && !config.allowDomains.some((p) => matchDomainPattern(host, p))) {
    return false;
  }
  return true;
}

export async function listBrowserTabs(options = {}) {
  const config = options.config ?? loadBrowserConfig();
  const fetchImpl = options.fetch ?? fetch;
  const cdpOrigin = options.cdpOrigin ?? (await ensureCdpReady(config, fetchImpl));
  const res = await fetchImpl(`${cdpOrigin}/json/list`);
  if (!res.ok) throw new Error(`获取标签页失败：HTTP ${res.status}`);
  const targets = await res.json();
  return (Array.isArray(targets) ? targets : [])
    .filter((t) => isVisiblePageTarget(t, config))
    .map((t) => ({
      id: String(t.id),
      title: String(t.title ?? "").trim() || "(无标题)",
      url: String(t.url ?? ""),
      wsUrl: String(t.webSocketDebuggerUrl),
    }));
}

async function resolveTab(tabId, options = {}) {
  const tabs = await listBrowserTabs(options);
  if (tabId) {
    const found = tabs.find((t) => t.id === String(tabId));
    if (!found) {
      throw new Error(`未找到可访问的标签页 ${tabId}（可能已关闭或不在域名策略范围内）`);
    }
    return found;
  }
  if (tabs.length === 0) {
    throw new Error("当前浏览器没有可访问的 HTTP(S) 标签页，请先调用 browser_open 打开一个网页");
  }
  return tabs[0];
}

async function evaluateJson(session, expression) {
  const result = await session.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    const desc =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text ||
      "页面脚本执行异常";
    throw new Error(desc);
  }
  return result.result?.value;
}

function buildSnapshotExpression({ selector, includeLinks }) {
  const selLiteral = JSON.stringify(selector ?? "");
  const linksFlag = includeLinks ? "true" : "false";
  return `(() => {
    const sel = ${selLiteral};
    const root = sel ? document.querySelector(sel) : (document.body || document.documentElement);
    if (sel && !root) return { error: "未找到匹配选择器的元素: " + sel };
    const text = root ? String(root.innerText || root.textContent || "").trim() : "";
    let links = [];
    if (${linksFlag} && root) {
      const seen = new Set();
      for (const a of root.querySelectorAll("a[href]")) {
        const href = a.href || "";
        if (!/^https?:\\/\\//i.test(href) || seen.has(href)) continue;
        const label = String(a.innerText || a.textContent || "").replace(/\\s+/g, " ").trim();
        if (!label) continue;
        seen.add(href);
        links.push({ text: label.slice(0, 80), href });
        if (links.length >= 20) break;
      }
    }
    return {
      title: String(document.title || "").trim(),
      url: String(location.href || ""),
      text,
      links,
    };
  })()`;
}

function formatSnapshot(snapshot, tabId, maxChars) {
  const rawText = String(snapshot.text ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const body =
    rawText.length > maxChars
      ? `${rawText.slice(0, maxChars)}\n\n[已截断：原文 ${rawText.length} 字符，只保留前 ${maxChars}。]`
      : rawText;

  const lines = [
    `# ${snapshot.title || "(无标题)"}`,
    `URL：${snapshot.url}`,
    `标签页：${tabId}`,
    "",
    body || "(页面没有可读文本)",
  ];
  if (Array.isArray(snapshot.links) && snapshot.links.length > 0) {
    lines.push("", "## 页面主要链接");
    for (const link of snapshot.links) {
      lines.push(`- ${link.text}: ${link.href}`);
    }
  }
  return lines.join("\n");
}

async function openNewTab(cdpOrigin, targetUrl, fetchImpl) {
  const endpoint = `${cdpOrigin}/json/new?${encodeURIComponent(targetUrl)}`;
  let res = await fetchImpl(endpoint, { method: "PUT" });
  if (res.status === 405) {
    res = await fetchImpl(endpoint, { method: "GET" });
  }
  if (!res.ok) throw new Error(`新建标签页失败：HTTP ${res.status}`);
  const created = await res.json();
  if (!created?.webSocketDebuggerUrl) {
    throw new Error("浏览器未返回新标签页的 WebSocket 调试地址");
  }
  return { id: String(created.id), wsUrl: String(created.webSocketDebuggerUrl) };
}

export async function runBrowserTabs(options = {}) {
  const tabs = await listBrowserTabs(options);
  if (tabs.length === 0) return "当前浏览器没有可访问的 HTTP(S) 标签页。";
  return [
    `当前打开的标签页（${tabs.length} 个）：`,
    ...tabs.map((tab, i) => `${i + 1}. [${tab.id}] ${tab.title}\n   ${tab.url}`),
  ].join("\n");
}

export async function runBrowserOpen(args, options = {}) {
  const config = options.config ?? loadBrowserConfig();
  const fetchImpl = options.fetch ?? fetch;
  const validated = await assertBrowserUrl(args?.url, {
    allowDomains: config.allowDomains,
    denyDomains: config.denyDomains,
    allowPrivate: config.allowPrivate,
    lookup: options.lookup,
  });

  const cdpOrigin = options.cdpOrigin ?? (await ensureCdpReady(config, fetchImpl));
  let tab;
  let navigatedByCreate = false;
  if (args?.tabId) {
    tab = await resolveTab(args.tabId, { ...options, config, cdpOrigin, fetch: fetchImpl });
  } else {
    // Open about:blank first, attach Page events, then navigate so we never miss loadEventFired.
    try {
      tab = await openNewTab(cdpOrigin, "about:blank", fetchImpl);
    } catch {
      tab = await openNewTab(cdpOrigin, validated.href, fetchImpl);
      navigatedByCreate = true;
    }
  }

  const session = await CdpSession.connect(tab.wsUrl, {
    timeoutMs: config.timeoutMs,
    createWebSocket: options.createWebSocket,
  });
  try {
    await session.send("Page.enable");
    if (!navigatedByCreate) {
      const loaded = session.waitForEvent("Page.loadEventFired", Math.min(config.timeoutMs, 15_000));
      const nav = await session.send("Page.navigate", { url: validated.href });
      if (nav?.errorText) throw new Error(`页面导航失败：${nav.errorText}`);
      await loaded;
    }
    const waitMs = Math.min(Math.max(Number(args?.waitMs ?? 600), 0), MAX_WAIT_MS);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const snapshot = await evaluateJson(
      session,
      buildSnapshotExpression({ selector: args?.selector, includeLinks: Boolean(args?.includeLinks) }),
    );
    if (!snapshot || snapshot.error) throw new Error(snapshot?.error || "无法读取页面内容");

    // Post-navigation security check: catches 302 or JS redirects to blocked domains/metadata.
    if (snapshot.url) {
      await assertBrowserUrl(snapshot.url, {
        allowDomains: config.allowDomains,
        denyDomains: config.denyDomains,
        allowPrivate: config.allowPrivate,
        lookup: options.lookup,
      });
    }
    return formatSnapshot(snapshot, tab.id, config.maxChars);
  } finally {
    session.close();
  }
}

export async function runBrowserRead(args = {}, options = {}) {
  const config = options.config ?? loadBrowserConfig();
  const fetchImpl = options.fetch ?? fetch;
  const tab = await resolveTab(args.tabId, { ...options, config, fetch: fetchImpl });

  await assertBrowserUrl(tab.url, {
    allowDomains: config.allowDomains,
    denyDomains: config.denyDomains,
    allowPrivate: config.allowPrivate,
    lookup: options.lookup,
  });

  const session = await CdpSession.connect(tab.wsUrl, {
    timeoutMs: config.timeoutMs,
    createWebSocket: options.createWebSocket,
  });
  try {
    const snapshot = await evaluateJson(
      session,
      buildSnapshotExpression({ selector: args.selector, includeLinks: Boolean(args.includeLinks) }),
    );
    if (!snapshot || snapshot.error) throw new Error(snapshot?.error || "无法读取页面内容");
    if (snapshot.url) {
      await assertBrowserUrl(snapshot.url, {
        allowDomains: config.allowDomains,
        denyDomains: config.denyDomains,
        allowPrivate: config.allowPrivate,
        lookup: options.lookup,
      });
    }
    return formatSnapshot(snapshot, tab.id, config.maxChars);
  } finally {
    session.close();
  }
}

export async function runBrowserAct(args = {}, options = {}) {
  const config = options.config ?? loadBrowserConfig();
  if (config.readonly) {
    throw new Error("当前浏览器工具处于只读模式（MCP_BROWSER_READONLY=1），禁止执行交互操作");
  }
  const action = String(args.action ?? "").trim();
  if (!["click", "type", "press", "scroll", "wait"].includes(action)) {
    throw new Error(`不支持的交互动作：${action}`);
  }

  const fetchImpl = options.fetch ?? fetch;
  const tab = await resolveTab(args.tabId, { ...options, config, fetch: fetchImpl });
  await assertBrowserUrl(tab.url, {
    allowDomains: config.allowDomains,
    denyDomains: config.denyDomains,
    allowPrivate: config.allowPrivate,
    lookup: options.lookup,
  });

  const session = await CdpSession.connect(tab.wsUrl, {
    timeoutMs: config.timeoutMs,
    createWebSocket: options.createWebSocket,
  });
  try {
    let actionNote = "";

    if (action === "click") {
      const selector = typeof args.selector === "string" ? args.selector.trim() : "";
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!selector && !text) throw new Error("click 动作需要提供 selector 或 text");
      const res = await evaluateJson(
        session,
        `(() => {
          const sel = ${JSON.stringify(selector)};
          const wantText = ${JSON.stringify(text)};
          let el = sel ? document.querySelector(sel) : null;
          if (!el && wantText) {
            const candidates = [...document.querySelectorAll("button,a,[role='button'],input[type='submit'],input[type='button']")];
            el = candidates.find((node) => String(node.innerText || node.textContent || node.value || "").trim().includes(wantText)) || null;
          }
          if (!el) return { ok: false, error: "未找到可点击元素" };
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          return { ok: true, label: String(el.innerText || el.textContent || el.tagName || "").trim().slice(0, 60) };
        })()`,
      );
      if (!res?.ok) throw new Error(res?.error || "点击失败");
      actionNote = `已点击：${res.label || selector || text}`;
    } else if (action === "type") {
      const selector = typeof args.selector === "string" ? args.selector.trim() : "";
      const text = typeof args.text === "string" ? args.text : "";
      if (!selector) throw new Error("type 动作必须提供 selector");
      const res = await evaluateJson(
        session,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { ok: false, error: "未找到输入框: " + ${JSON.stringify(selector)} };
          el.focus();
          const val = ${JSON.stringify(text)};
          if (el.isContentEditable) {
            el.textContent = val;
          } else {
            const proto = Object.getPrototypeOf(el);
            const desc = Object.getOwnPropertyDescriptor(proto, "value");
            if (desc && typeof desc.set === "function") desc.set.call(el, val);
            else el.value = val;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        })()`,
      );
      if (!res?.ok) throw new Error(res?.error || "输入失败");
      actionNote = `已向 ${selector} 输入 ${text.length} 个字符`;
    } else if (action === "press") {
      const keyName = String(args.key ?? "").trim();
      const spec = ALLOWED_KEYS.get(keyName);
      if (!spec) {
        throw new Error(`不支持的按键：${keyName}（允许：${[...ALLOWED_KEYS.keys()].join(", ")}）`);
      }
      await session.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      });
      await session.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      });
      actionNote = `已按键：${keyName}`;
    } else if (action === "scroll") {
      const direction = String(args.direction ?? "down");
      const pixels = Math.min(Math.max(Number(args.pixels ?? 600), 50), 5000);
      await evaluateJson(
        session,
        `(() => {
          const dir = ${JSON.stringify(direction)};
          const px = ${pixels};
          if (dir === "top") window.scrollTo(0, 0);
          else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
          else if (dir === "up") window.scrollBy(0, -px);
          else window.scrollBy(0, px);
          return { y: window.scrollY };
        })()`,
      );
      actionNote = `已滚动：${direction}`;
    } else if (action === "wait") {
      const selector = typeof args.selector === "string" ? args.selector.trim() : "";
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 1000), 100), MAX_WAIT_MS);
      if (selector) {
        const deadline = Date.now() + waitMs;
        let found = false;
        while (Date.now() < deadline) {
          const hit = await evaluateJson(session, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
          if (hit) {
            found = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!found) throw new Error(`等待元素超时（${waitMs}ms）：${selector}`);
        actionNote = `已等到元素出现：${selector}`;
      } else {
        await new Promise((r) => setTimeout(r, waitMs));
        actionNote = `已等待 ${waitMs}ms`;
      }
    }

    const settleMs = action === "wait" ? 0 : Math.min(Math.max(Number(args.waitMs ?? 400), 0), MAX_WAIT_MS);
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

    const snapshot = await evaluateJson(session, buildSnapshotExpression({ selector: "", includeLinks: false }));
    if (!snapshot) throw new Error("操作后无法读取页面状态");
    if (snapshot.url) {
      await assertBrowserUrl(snapshot.url, {
        allowDomains: config.allowDomains,
        denyDomains: config.denyDomains,
        allowPrivate: config.allowPrivate,
        lookup: options.lookup,
      });
    }
    return `${actionNote}\n\n${formatSnapshot(snapshot, tab.id, config.maxChars)}`;
  } finally {
    session.close();
  }
}

export async function runBrowserScreenshot(args = {}, options = {}) {
  const config = options.config ?? loadBrowserConfig();
  const fetchImpl = options.fetch ?? fetch;
  const tab = await resolveTab(args.tabId, { ...options, config, fetch: fetchImpl });

  await assertBrowserUrl(tab.url, {
    allowDomains: config.allowDomains,
    denyDomains: config.denyDomains,
    allowPrivate: config.allowPrivate,
    lookup: options.lookup,
  });

  const session = await CdpSession.connect(tab.wsUrl, {
    timeoutMs: config.timeoutMs,
    createWebSocket: options.createWebSocket,
  });
  try {
    const capture = await session.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      ...(args.fullPage ? { captureBeyondViewport: true } : {}),
    });
    if (!capture?.data || typeof capture.data !== "string") {
      throw new Error("浏览器未返回截图数据");
    }

    const safePrefix = String(args.name ?? "page")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "page";
    const filename = `${safePrefix}-${Date.now()}.png`;
    const outDir = path.resolve(config.screenshotDir);
    mkdirSync(outDir, { recursive: true });
    const outPath = path.resolve(outDir, filename);
    if (!outPath.startsWith(outDir + path.sep)) {
      throw new Error("非法截图保存路径");
    }

    const buf = Buffer.from(capture.data, "base64");
    writeFileSync(outPath, buf);
    return [
      `截图已保存：${outPath}`,
      `大小：${buf.length} 字节`,
      `页面：${tab.title} (${tab.url})`,
    ].join("\n");
  } finally {
    session.close();
  }
}

// ── JSON-RPC over stdio (newline-delimited) ───────────────────────────────────────────────

export async function handleRpcMessage(message, options = {}) {
  const config = options.config ?? loadBrowserConfig();
  const { id, method, params } = message;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: VERSION },
      },
    };
  }
  if (method === "notifications/initialized" || method === "initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: listedTools(config) } };
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const callOpts = { ...options, config };
    try {
      let text;
      if (name === TABS_TOOL.name) text = await runBrowserTabs(callOpts);
      else if (name === OPEN_TOOL.name) text = await runBrowserOpen(args, callOpts);
      else if (name === READ_TOOL.name) text = await runBrowserRead(args, callOpts);
      else if (name === ACT_TOOL.name) text = await runBrowserAct(args, callOpts);
      else if (name === SCREENSHOT_TOOL.name) text = await runBrowserScreenshot(args, callOpts);
      else {
        return { jsonrpc: "2.0", id, error: { code: -32603, message: `未知工具：${name}` } };
      }
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `浏览器操作失败：${reason}` }], isError: true } };
    }
  }

  if (typeof id !== "undefined") {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: `未知方法：${method}` } };
  }
  return null;
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  process.on("exit", cleanupLaunchedBrowser);
  process.on("SIGINT", () => {
    cleanupLaunchedBrowser();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanupLaunchedBrowser();
    process.exit(0);
  });

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          void handleRpcMessage(message)
            .then((response) => {
              if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
            })
            .catch((error) => {
              if (message?.id !== undefined) {
                process.stdout.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error.message } })}\n`,
                );
              }
            });
        } catch {
          // Malformed JSON line: ignore rather than crash the server.
        }
      }
      index = buffer.indexOf("\n");
    }
  });
}
