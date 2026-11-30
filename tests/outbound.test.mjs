import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OutboundLog, formatRecentOutbound, outboundKey } from "../src/outbound.ts";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => { if (ok) { pass++; console.log("PASS " + n); } else { fail++; console.log("FAIL " + n + " " + d); } };

const dir = mkdtempSync(path.join(tmpdir(), "pi-out-"));
const log = new OutboundLog(path.join(dir, "runtime.db"));

const k1 = outboundKey({ chatId: "qq:1", kind: "file", fileHash: "abc" });
check("same chat+file -> same key", k1 === outboundKey({ chatId: "qq:1", kind: "file", fileHash: "abc" }));
check("different chat -> different key", k1 !== outboundKey({ chatId: "qq:2", kind: "file", fileHash: "abc" }));
check("text vs file differ", outboundKey({ chatId: "qq:1", kind: "text", text: "x" }) !== outboundKey({ chatId: "qq:1", kind: "file", text: "x" }));

check("not seen before send", log.seenRecently(k1) === false);
log.record({ key: k1, chatId: "qq:1", kind: "file", preview: "面试题答案.md" });
check("seen after send", log.seenRecently(k1) === true);
check("other chat unaffected", log.seenRecently(outboundKey({ chatId: "qq:2", kind: "file", fileHash: "abc" })) === false);

const k2 = outboundKey({ chatId: "qq:1", kind: "text", text: "已派发" });
log.record({ key: k2, chatId: "qq:1", kind: "text", preview: "已派发" });
const recent = log.recent(5, 120);
check("recent lists both", recent.length === 2, String(recent.length));
check("recent newest first", recent[0].preview === "已派发", recent[0]?.preview);

const block = formatRecentOutbound(recent);
check("block names the file", block.includes("面试题答案.md"));
check("block gives the honest phrasing", block.includes("没有发送记录"));
check("empty rows -> empty block", formatRecentOutbound([]) === "");

log.close();
try { rmSync(dir, { recursive: true, force: true }); } catch {}
console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);