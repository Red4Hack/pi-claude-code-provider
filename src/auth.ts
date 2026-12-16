import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { ClaudeCodeError } from "./errors.ts";
import { scriptLaunch, type ScriptLaunch } from "./host-runtime.ts";
import { validateProcessTerminationCapability } from "./process-utils.ts";
import type { ClaudeAuthStatus, ClaudeInstallation, ClaudeSubscriptionType } from "./types.ts";

const execFileAsync = promisify(execFile);
const ELIGIBLE_SUBSCRIPTIONS: ReadonlySet<string> = new Set(["pro", "max", "team", "enterprise"]);
// Every flag here appears in Claude Code's --help, so absence really does mean
// the launch would fail. --system-prompt-file is deliberately absent: it is
// publicly documented but hidden from the help screen, so scraping for it made
// preflight fail where the real launch succeeds. The documented minimum Claude
// Code version covers it instead; the doctor reports that minimum, but nothing
// enforces it.
export const REQUIRED_HEADLESS_FLAGS = [
  "--print",
  "--setting-sources",
  "--settings",
  "--disable-slash-commands",
  "--permission-mode",
  "--no-chrome",
  "--prompt-suggestions",
  "--output-format",
  "--input-format",
  "--include-partial-messages",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--mcp-config",
  "--tools",
  "--allowedTools",
  "--model",
  "--effort",
  "--system-prompt",
] as const;

export function claudeExecutable(): string {
  return process.env.PI_CLAUDE_CODE_PROVIDER_PATH?.trim() || "claude";
}

export function parseAuthStatus(stdout: string): ClaudeSubscriptionType {
  let status: ClaudeAuthStatus;
  try {
    status = JSON.parse(stdout) as ClaudeAuthStatus;
  } catch {
    throw new ClaudeCodeError("auth_invalid", "Claude Code returned invalid authentication status JSON");
  }
  const subscription = status.subscriptionType?.toLowerCase();
  if (!status.loggedIn || status.authMethod !== "claude.ai" || status.apiProvider !== "firstParty" || !subscription) {
    throw new ClaudeCodeError(
      "auth_ineligible",
      "Claude Code must be logged in through a first-party claude.ai subscription",
    );
  }
  if (!ELIGIBLE_SUBSCRIPTIONS.has(subscription)) {
    throw new ClaudeCodeError("auth_ineligible", `Unsupported Claude subscription type: ${subscription}`);
  }
  return subscription as ClaudeSubscriptionType;
}

export async function inspectClaudeInstallation(): Promise<ClaudeInstallation> {
  const executable = await resolveExecutable(claudeExecutable());

  try {
    await validateProcessTerminationCapability();
  } catch (error) {
    throw new ClaudeCodeError(
      "process_cleanup_unavailable",
      error instanceof Error ? error.message : "Windows process-tree cleanup is unavailable",
    );
  }

  try {
    const [{ stdout: versionOutput }, { stdout: authOutput }, { stdout: helpOutput }] = await Promise.all([
      execClaudeFile(executable, ["--version"]),
      execClaudeFile(executable, ["auth", "status"]),
      execClaudeFile(executable, ["--help"]),
    ]);
    const version = versionOutput.trim().match(/\d+\.\d+\.\d+/)?.[0];
    if (!version) throw new ClaudeCodeError("version_invalid", "Could not determine the Claude Code version");
    validateClaudeCapabilities(helpOutput);
    return {
      executable,
      version,
      subscriptionType: parseAuthStatus(authOutput),
    };
  } catch (error) {
    if (error instanceof ClaudeCodeError) throw error;
    const cause = error as NodeJS.ErrnoException;
    if (cause.code === "ENOENT") {
      throw new ClaudeCodeError("executable_missing", `Claude Code executable was not found: ${executable}`);
    }
    throw new ClaudeCodeError("preflight_failed", `Claude Code preflight failed: ${cause.message}`);
  }
}

/**
 * Names of the built-in plugins this build offers, from `claude plugin list`, so
 * the pinned settings can disable each one. It costs no quota. A failure yields
 * nothing, leaving the known names in claude-args.ts.
 */
export async function listBuiltinPlugins(executable: string): Promise<string[]> {
  try {
    const { stdout } = await execClaudeFile(executable, ["--setting-sources", "", "plugin", "list", "--json"]);
    return (JSON.parse(stdout) as Array<{ id?: unknown }>).flatMap(({ id }) =>
      typeof id === "string" && id.endsWith("@builtin") ? [id.slice(0, -"@builtin".length).replace(/^cc-plugin-/, "")] : [],
    );
  } catch {
    return [];
  }
}

export function claudeLaunch(executable: string, args: readonly string[]): ScriptLaunch {
  // Windows does not honor shebangs. Supporting JavaScript entry points also
  // lets deterministic fixtures use the hosting runtime without invoking a shell.
  if (process.platform === "win32" && /\.[cm]?js$/i.test(executable)) {
    return scriptLaunch(executable, args);
  }
  return { command: executable, args: [...args], env: {} };
}

async function execClaudeFile(executable: string, args: readonly string[]) {
  const launch = claudeLaunch(executable, args);
  return execFileAsync(launch.command, launch.args, {
    timeout: 10_000,
    env: buildClaudeEnvironment(launch.env),
  });
}

export function validateClaudeCapabilities(helpOutput: string): void {
  const missing: string[] = REQUIRED_HEADLESS_FLAGS.filter((flag) => !hasCliOption(helpOutput, flag));
  if (missing.length > 0) {
    throw new ClaudeCodeError(
      "capability_missing",
      `Claude Code is missing required headless capabilities: ${missing.join(", ")}`,
    );
  }
}

function hasCliOption(helpOutput: string, option: string): boolean {
  const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=<\\[])`, "m").test(helpOutput);
}

/**
 * A Windows `.cmd` or `.bat` launcher, such as the shim an npm install puts on
 * PATH. Node refuses to spawn these without a shell, and the provider never
 * uses one, so they are named rather than tried.
 */
export function windowsCommandShim(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(path);
}

function commandShimAdvice(path: string): string {
  return `${path} is a Windows command shim, which cannot be launched without a shell; install the native Claude Code (claude.exe), ` +
    "or set PI_CLAUDE_CODE_PROVIDER_PATH to Claude Code's JavaScript entry point, which the provider launches directly";
}

async function resolveExecutable(configured: string): Promise<string> {
  if (isAbsolute(configured) || configured.includes("/") || configured.includes("\\")) {
    if (windowsCommandShim(configured)) {
      throw new ClaudeCodeError("executable_unsupported", `Claude Code executable is not launchable: ${commandShimAdvice(configured)}`);
    }
    try {
      await access(configured, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return await realpath(configured);
    } catch {
      throw new ClaudeCodeError("executable_missing", `Claude Code executable is not runnable: ${configured}`);
    }
  }
  const suffixes = process.platform === "win32" ? windowsExecutableSuffixes() : [""];
  let shim: string | undefined;
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    if (process.platform === "win32" && shim === undefined) {
      for (const extension of [".cmd", ".bat"]) {
        const candidate = join(directory, `${configured}${extension}`);
        if (shim === undefined && (await access(candidate, constants.F_OK).then(() => true, () => false))) shim = candidate;
      }
    }
    for (const suffix of suffixes) {
      const candidate = join(directory, `${configured}${suffix}`);
      try {
        await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return await realpath(candidate);
      } catch {
        // Try the next directly launchable suffix or PATH entry.
      }
    }
  }
  throw new ClaudeCodeError(
    "executable_missing",
    `Claude Code is required but ${configured} was not found on PATH; install it or set PI_CLAUDE_CODE_PROVIDER_PATH to its executable` +
      (shim ? `. Found ${commandShimAdvice(shim)}` : ""),
  );
}

function windowsExecutableSuffixes(): string[] {
  const directlyLaunchable = new Set([".com", ".exe", ".js", ".cjs", ".mjs"]);
  const configured = (process.env.PATHEXT ?? ".COM;.EXE")
    .split(";")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => directlyLaunchable.has(value));
  configured.sort((left, right) => Number(right === ".exe") - Number(left === ".exe"));
  return [...new Set([...configured, ""])];
}

/**
 * The complete environment a Claude child receives, besides the pinned variables
 * below and each caller's own additions.
 *
 * Deliberately POSIX-shaped. On Windows the child still receives SystemRoot,
 * SystemDrive, USERPROFILE, TEMP, HOMEDRIVE and HOMEPATH, because Node's process
 * spawner injects a fixed set of required variables into any replacement
 * environment; they are not listed here and are not this package's to grant.
 * APPDATA and LOCALAPPDATA are outside that set and are deliberately not
 * forwarded, so a Windows Claude Code that came to need one would fail loudly
 * rather than read a configuration this package never intended to expose.
 */
const ALLOWED_ENVIRONMENT = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  // A relocated Claude Code configuration directory holds the login to use.
  "CLAUDE_CONFIG_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  // The extra CA bundle a TLS-inspecting proxy requires.
  "NODE_EXTRA_CA_CERTS",
] as const;

/**
 * Variables README and DESIGN.md promise are never forwarded to a Claude child.
 * The allowlist above cannot enforce that on its own, because `extra` is merged
 * last and would silently win; this makes the promise a property of the function
 * rather than of caller discipline. The capture scripts override these
 * deliberately and do so after this call, where the override is visible.
 */
const DENIED_ENVIRONMENT = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
] as const;

export function buildClaudeEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // Compared case-insensitively: Windows environment names are, so an exact
  // match alone would leave a bypass open on one supported platform.
  const denied = Object.keys(extra).find((name) =>
    DENIED_ENVIRONMENT.some((forbidden) => forbidden.toLowerCase() === name.toLowerCase()),
  );
  if (denied !== undefined) {
    throw new ClaudeCodeError("environment_denied", `${denied} must never be forwarded to a Claude Code child process`);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const name of ALLOWED_ENVIRONMENT) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // Claude Code collects git status, log, and user.name at startup for a default
  // system prompt this provider replaces. Run in the user's project, that status
  // can execute a configured Git clean filter before any Pi tool call.
  env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  // Pi owns compaction. Given a transcript near its limit, Claude Code otherwise
  // starts compacting it on its own before refusing it as too long.
  env.DISABLE_COMPACT = "1";
  // Pi supplies its own context; a CLAUDE.md in the project would only duplicate it.
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
  // A mid-stream failure must surface as stream_interrupted for Pi to retry; the
  // non-streaming re-request would answer a turn the provider has already abandoned.
  env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = "1";
  return { ...env, ...extra };
}
