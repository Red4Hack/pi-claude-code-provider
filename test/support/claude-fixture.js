import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Claude Code's help, captured byte-for-byte. Re-pin with
// `npm run capture:claude-surface` and update this constant deliberately; a
// hand-written approximation invents spellings the CLI never emitted.
export const CAPTURED_CLAUDE_VERSION = "2.1.334";
export const CAPTURED_CLAUDE_HELP_PATH = fileURLToPath(
  new URL(`./captured/claude-${CAPTURED_CLAUDE_VERSION}-help.txt`, import.meta.url),
);
export const CLAUDE_HEADLESS_HELP = readFileSync(CAPTURED_CLAUDE_HELP_PATH, "utf8");

// Startup and effort transport can change while the supported help stays valid.
// This report identifies its producing CLI without advancing the paid baseline.
export const CAPTURED_SURFACE_VERSION = "2.1.334";
export function startupSurface() {
  return JSON.parse(readFileSync(new URL(`./captured/claude-${CAPTURED_SURFACE_VERSION}-surface.json`, import.meta.url), "utf8"));
}

// Claude Code stdout for the mid-response recovery scenarios, captured from this
// version and sanitized. Regenerate with `npm run capture:claude-stream-recovery`; these
// shapes are only worth testing against because Claude Code really emitted them.
export const CAPTURED_STREAM_RECOVERY_VERSION = "2.1.283";

// live-cut-late came from a real API stream cut by a forwarding proxy, so it cost
// quota and the capture script cannot regenerate it. It keeps the version in its
// own init record rather than following the scripted set.
export const CAPTURED_LIVE_CUT_VERSION = "2.1.274";

export function streamRecoveryRecords(scenario) {
  const version = scenario === "live-cut-late" ? CAPTURED_LIVE_CUT_VERSION : CAPTURED_STREAM_RECOVERY_VERSION;
  const path = fileURLToPath(
    new URL(`./captured/claude-${version}-stream-${scenario}.jsonl`, import.meta.url),
  );
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

export const PROVIDER_INIT_FIELDS = Object.freeze({
  tools: Object.freeze([]),
  mcp_servers: Object.freeze([]),
  model: "claude-sonnet-5",
  permissionMode: "dontAsk",
  slash_commands: Object.freeze([]),
  skills: Object.freeze([]),
  plugins: Object.freeze([]),
  apiKeySource: "none",
});

export function initRecord(fields, overrides = {}) {
  return { type: "system", subtype: "init", ...fields, ...overrides };
}

export function resultRecord(fields) {
  return { type: "result", ...fields };
}

export function textResponseEvents(text, { id, model, usage = {} }) {
  return [
    { type: "stream_event", event: { type: "message_start", message: { id, model, usage: {} } } },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    resultRecord({ is_error: false, result: text, usage }),
  ];
}

/** Stream records for one proposed Pi tool call, ending in a tool_use stop. */
export function toolUseEvents({ messageId, toolUseId, name = "mcp__pi__read", partialJson, messageStop = false }) {
  return [
    { type: "stream_event", event: { type: "message_start", message: { id: messageId, model: "claude-sonnet-5", usage: {} } } },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolUseId, name, input: {} } } },
    ...(partialJson === undefined
      ? []
      : [{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partialJson } } }]),
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
    ...(messageStop ? [{ type: "stream_event", event: { type: "message_stop" } }] : []),
  ];
}

export const ELIGIBLE_CLAUDE_AUTH = Object.freeze({
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "pro",
});

export const ELIGIBLE_CLAUDE_AUTH_JSON = JSON.stringify(ELIGIBLE_CLAUDE_AUTH);

/** Shared CLI scaffolding; each test still supplies its own protocol body. */
export function claudeFixtureBody(body, { preflight = false, writeReady = false, version = CAPTURED_CLAUDE_VERSION } = {}) {
  const ready = writeReady ? `
const mcpIndex = process.argv.indexOf("--mcp-config");
if (mcpIndex >= 0) {
  const config = JSON.parse(process.argv[mcpIndex + 1]);
  const ready = config.mcpServers?.pi?.env?.PI_CLAUDE_TOOL_READY;
  if (ready) require("node:fs").writeFileSync(ready, "ready\\n", { flag: "wx" });
}` : "";
  const request = `${ready}\n${body}`;
  if (!preflight) return request;
  return `
if (process.argv.includes("--version")) process.stdout.write(${JSON.stringify(`${version}\n`)});
else if (process.argv[2] === "auth" && process.argv[3] === "status") process.stdout.write(${JSON.stringify(ELIGIBLE_CLAUDE_AUTH_JSON)});
else if (process.argv.includes("plugin")) process.stdout.write("[]");
else if (process.argv.includes("--help")) process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(CAPTURED_CLAUDE_HELP_PATH)}, "utf8"));
else { ${request}\n }`;
}
