import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { agentBrowserInstallHint, resolveAgentBrowser } from "./agent-browser-cli.js";
import { disablePersistence, enablePersistence, getPersistenceStatus, isProfileLocked, resolveBrowserProfile } from "./persistence.js";

const TOOL_DESCRIPTION = `Browser automation via agent-browser CLI.
Public static text: prefer standalone read URL (HTTP, no Chrome or browser login). For JS, login, interaction or visuals use open URL; read without a URL reads the rendered page.
Controls: snapshot -i (@e1 etc.). For repeated checks on one page use snapshot -i --delta from the start; add --full to reset after navigation or lost context. Scope with snapshot -i -s #actions.
Combine known steps with batch --bail "click @e1" "wait #new-receipt --timeout 3000" "get text #new-receipt". Wait for a change, not an existing container. Set short timeouts only for predictable waits. Verify state before retrying after failure.
Session policy: reuse one session per task and close when done/failed/cancelled; --session <alias> isolates a local session (pass on every action including close). If the persistent profile is already locked by another browser, new owned sessions automatically fall back to an isolated temporary profile. Run keep before yielding to the user or leaving the browser open, and report the CLI session name. Leave AGENT_BROWSER_SESSION open. Unkept owned sessions auto-close on Pi settle/exit; never close other tasks' sessions or use close --all.
Viewing policy: prefer get text for status; screenshot only when visual layout/images are needed. For QR login, return only the QR region with a small white border, never a full-page or viewport image; report if it cannot be isolated/cropped instead of falling back. This tool cannot safely crop QR codes.
Commands: open <url>, snapshot -i, click/fill/type/select <@ref>, press <key>, scroll <dir> [px], get text|url|title [@ref], wait <@ref|ms>, screenshot [--full], batch --bail, keep, close. Other agent-browser commands pass through.`;

const CLOSE_CMDS = new Set(["close", "quit", "exit"]);
const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const AUTO_LAUNCH_ERR_RE = /^(?:✗\s*)?Auto-launch failed:/i;
const PROFILE_LOCK_ERR_RE = /Chrome exited early \(exit code:\s*21\)|Failed to create .*SingletonLock: File exists|Failed to create a ProcessSingleton|profile appears to be in use/i;
const canonPath = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const newSessionName = () => `pi-${randomBytes(10).toString("hex")}`;
const lockFallbackMsg = (profileName?: string) =>
  profileName
    ? `Persistent profile "${profileName}" is in use by another browser session; using a temporary isolated profile for this session.`
    : "Configured browser profile is in use by another browser session; using a temporary isolated profile for this session.";

type Session = { name: string; namespace?: string; profilePath?: string; isolated?: boolean; owned: boolean; keep: boolean };

export function parseCommand(command: string): string[] {
  const args: string[] = [];
  let cur = "", quote = 0, has = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i], code = ch.charCodeAt(0);
    if (quote === 34 && code === 92 && (command[i + 1] === '"' || command[i + 1] === "\\")) { cur += command[++i]; has = true; }
    else if (quote) { if (code === quote) quote = 0; else { cur += ch; has = true; } }
    else if (code === 34 || code === 39) { quote = code; has = true; }
    else if (code <= 32 || (code > 127 && /\s/.test(ch))) { if (has) { args.push(cur); cur = ""; has = false; } }
    else { cur += ch; has = true; }
  }
  if (has) args.push(cur);
  return args;
}

const reply = (text: string, details: Record<string, unknown> = {}, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: isError ? { error: "request", ...details } : details,
  ...(isError ? { isError: true } : {}),
});

// Skip global values when locating the action, without rewriting the CLI arguments.
const VALUE_FLAGS = new Set(`--profile --restore-save --restore-check-url --restore-check-text --restore-check-fn
  --session-name --state --headers --executable-path --extension --init-script --enable --args
  --user-agent --proxy --proxy-bypass --ca-cert --hide-scrollbars -p --provider --device
  --screenshot-dir --screenshot-quality --screenshot-format --input-mode --cdp --cdp-headers
  --color-scheme --download-path --max-output --allowed-domains --capture --action-policy
  --confirm-actions --idle-timeout --engine --model --config`.split(/\s+/));
const READ_VALUES = new Set(["--filter", "--llms", "--timeout"]);
const READ_FLAGS = new Set([...READ_VALUES, "--raw", "--require-md", "--outline", "--json", "--headers",
  "--allowed-domains", "--content-boundaries", "--max-output", "--namespace", "--session", "--profile"]);
const ACTIONS = new Set("open read snapshot click fill type select press scroll get wait screenshot batch keep close quit exit session persist eval find tab".split(" "));
const actionLabel = (name: string) => ACTIONS.has(name) ? name : "other";

function diagnostic(text: string, args: string[]) {
  let clean = text.replace(ANSI_RE, "").trim().slice(0, 2048);
  for (const value of args.sort((a, b) => b.length - a.length)) {
    if (value) clean = clean.replaceAll(value, "[redacted]");
  }
  return clean.replace(/https?:\/\/\S+/gi, "[url]");
}

// Only an ordered CLI response proves progress. Never count stdout lines or
// infer successful execution from a parser's "Command N" diagnostic.
function batchRows(stdout: string) {
  try {
    const rows = JSON.parse(stdout);
    if (Array.isArray(rows) && rows.length && rows.every(row =>
      Array.isArray(row?.command) && typeof row.success === "boolean" &&
      (row.success ? "result" in row : typeof row.error === "string"))) return rows;
  } catch { /* Older CLI or incomplete output. */ }
  return undefined;
}

const QR_ERROR = "Cannot safely crop a QR code. The qr alias was retired; no screenshot was taken.";

function inspectCommand(parts: string[]) {
  let alias: string | undefined, namespace: string | undefined;
  let literal = false;
  const flags = new Set<string>(), positional: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const arg = parts[i];
    if (literal || !arg.startsWith("-") || (positional[0]?.toLowerCase() === "batch" && /\s/.test(arg))) { positional.push(arg); continue; }
    if (arg === "--") { literal = true; continue; }
    const name = arg.split("=", 1)[0];
    flags.add(name);
    if (name === "--session" || name === "--namespace") {
      if ((name === "--session" ? alias : namespace) !== undefined) throw new Error(`Pass ${name} only once.`);
      const value = arg === name ? parts[i + 1] : arg.slice(name.length + 1);
      if (!value?.trim() || value.startsWith("-")) throw new Error(`${name} requires a name.`);
      if (name === "--session") alias = value;
      else namespace = value;
      parts.splice(i--, arg === name ? 2 : 1);
    } else if (VALUE_FLAGS.has(arg)) i++;
    else if (positional[0] === "read" && READ_VALUES.has(arg) && !parts[i + 1]?.startsWith("-")) i++;
  }
  return { action: positional.shift()?.toLowerCase() ?? "", args: positional, flags, alias, namespace };
}

function checkBatch(args: string[]) {
  const pending = [...args];
  while (pending.length) {
    const child = inspectCommand(parseCommand(pending.pop()!));
    if (child.action === "qr") return QR_ERROR;
    if (CLOSE_CMDS.has(child.action)) return "Run close separately after the batch so Pi can track the session.";
    if (child.action === "batch") pending.push(...child.args);
  }
}
const sessArgs = (s: Session) => [...(s.namespace ? ["--namespace", s.namespace] : []), "--session", s.name];
const persistErr = (e: unknown, fallback: string) => (e instanceof Error && /^(?:Profile name must|The |Invalid pi-agent-browser persistence config\.)/.test(e.message) ? e.message : fallback);
function execCli(pi: ExtensionAPI, bin: { command: string; args: string[] }, args: string[],
                 opts: { signal?: AbortSignal; timeout: number }, session: Session) {
  const profile = session.profilePath;
  const argv = [...bin.args, ...(profile ? ["--profile", profile] : []), ...args];
  // Pi 1.10 exec inherits the host environment and has no env option.
  if (!session.isolated || !process.env.AGENT_BROWSER_PROFILE) return pi.exec(bin.command, argv, opts);
  if (process.platform !== "win32") {
    return pi.exec("/usr/bin/env", ["-u", "AGENT_BROWSER_PROFILE", bin.command, ...argv], opts);
  }
  // Windows lacks env -u. Filter case-insensitively without changing the Pi host.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "AGENT_BROWSER_PROFILE"));
  return new Promise<{ code: number; killed: boolean; stdout: string; stderr: string }>((resolve) => {
    execFile(bin.command, argv, { ...opts, env, windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: typeof err?.code === "number" ? err.code : err ? 1 : 0,
        killed: !!err?.killed || !!opts.signal?.aborted,
        stdout,
        stderr: stderr || (typeof err?.code === "string" ? err.code : ""),
      });
    });
  });
}

export default function agentBrowserExtension(pi: ExtensionAPI) {
  // Failed launches are detached from the alias but remain addressable for cleanup.
  const sessions = new Map<string | symbol, Session>();
  const closingSessions = new Set<Session>();

  function handlePersist(parts: string[]) {
    const active = sessions.size > 0, sub = parts[1]?.toLowerCase();
    try {
      if (sub === "on" && parts.length === 3) {
        const { profileName } = enablePersistence(parts[2]);
        const msg = getPersistenceStatus().source === "environment"
          ? `Named profile "${profileName}" saved, but native AGENT_BROWSER_PROFILE remains active.`
          : `Persistent profile "${profileName}" enabled.${active ? " It will apply after the current browser is closed." : ""}`;
        return reply(msg, { action: "persist" });
      }
      if (sub === "off" && parts.length === 2) {
        const msg = disablePersistence().source === "environment"
          ? "Named profile persistence disabled, but native AGENT_BROWSER_PROFILE remains active."
          : `Persistent browser profiles are disabled.${active ? " The current browser remains unchanged until it is closed." : ""}`;
        return reply(msg, { action: "persist" });
      }
      if (sub === "status" && parts.length === 2) {
        const s = getPersistenceStatus();
        const base = s.source === "environment" ? "Native AGENT_BROWSER_PROFILE is active."
          : s.source === "config" ? `Persistent profile "${s.profileName}" is enabled.` : "Persistent browser profiles are disabled.";
        return reply(base + (active ? " Changes apply after the current browser is closed." : ""), { action: "persist" });
      }
      return reply("Usage: browser persist on <name> | off | status", { action: "persist" }, true);
    } catch (err) {
      return reply(persistErr(err, "Unable to update browser persistence settings."), { action: "persist" }, true);
    }
  }

  pi.registerTool({
    name: "browser",
    label: "Browser",
    description: TOOL_DESCRIPTION,
    executionMode: "sequential",
    parameters: Type.Object({ command: Type.String({ description: "agent-browser command (without 'agent-browser' prefix)" }) }),
    renderCall: (args: { command: string }, theme: any) =>
      new Text(theme.fg("toolTitle", theme.bold("browser ")) + theme.fg("accent", actionLabel(parseCommand(args.command ?? "")[0]?.toLowerCase())), 0, 0),

    renderResult(result: any, { expanded, isPartial }: { expanded: boolean; isPartial: boolean }, theme: any) {
      if (isPartial) return new Text(theme.fg("warning", "Running..."), 0, 0);
      const d = result.details || {}, content = result.content?.[0]?.text || "";
      if (result.isError || d.error) return new Text(theme.fg("error", content || "Error"), 0, 0);
      if (d.action === "screenshot" && d.screenshotPath) {
        return new Text(theme.fg(d.readError ? "warning" : "success", content), 0, 0);
      }
      if (d.action === "snapshot") {
        const text = theme.fg("success", `${(content.match(/@e\d+/g) || []).length} interactive elements`)
          + (d.truncated ? theme.fg("warning", " (truncated)") : "") + (expanded ? "\n" + theme.fg("dim", content) : "");
        return new Text(text, 0, 0);
      }
      if (expanded) return new Text(theme.fg("dim", content), 0, 0);
      return new Text(theme.fg("dim", (content.split("\n")[0] || "(no output)") + (content.includes("\n") ? "…" : "")), 0, 0);
    },

    async execute(_id, params, signal, _onUpdate, ctx) {
      const parts = parseCommand(params.command.trim());
      let parsed;
      try {
        parsed = inspectCommand(parts);
        const error = parsed.action === "batch" ? checkBatch(parsed.args) : undefined;
        if (error) return reply(error, {}, true);
      } catch (err) {
        return reply((err as Error).message, {}, true);
      }
      if (!parts.length || !parts[0]) return reply("A browser command is required.", { error: "empty-command" }, true);
      const { flags, alias } = parsed;
      const action = actionLabel(parsed.action);
      const namespace = parsed.namespace ?? (process.env.AGENT_BROWSER_NAMESPACE?.trim() || undefined);
      if (parsed.action === "qr") return reply(QR_ERROR, {}, true);
      if (parts[0].toLowerCase() === "persist") return handlePersist(parts);
      if (CLOSE_CMDS.has(action) && parts.some(a => a === "--all" || a.startsWith("--all="))) {
        return reply("Global close is disabled. Close each task-owned session separately.", {}, true);
      }
      const external = alias === undefined ? process.env.AGENT_BROWSER_SESSION?.trim() || undefined : undefined;
      const key = JSON.stringify([namespace, alias, external]);
      let session = sessions.get(key);
      const help = flags.has("--help") || flags.has("-h");
      const closing = CLOSE_CMDS.has(action) && !help;

      if (external && closing) {
        return reply("AGENT_BROWSER_SESSION is externally managed. Close it outside Pi.", {}, true);
      }
      if (parts[0].toLowerCase() === "keep") {
        if (parts.length !== 1 || !session) return reply("Use keep after opening a browser session.", {}, true);
        session.keep = true;
        return reply(`Keeping CLI session ${session.name}${namespace ? ` in namespace ${namespace}` : ""}. CLI idle timeout still applies.`);
      }
      if (closing && !session) return reply("No active browser session to close.");

      const bin = resolveAgentBrowser({ env: process.env, platform: process.platform });
      if (!bin) {
        const msg = `agent-browser CLI was not found in PATH (not installed or not on PATH). Browser commands are unavailable.\n${agentBrowserInstallHint(process.platform)}\nIf already installed, add it to PATH and restart Pi.`;
        if (ctx?.hasUI) ctx.ui.notify(msg, "error");
        return reply(msg, { code: "agent-browser-not-found", action }, true);
      }

      // CLI read accepts a single positional URL (including a bare host). Unknown
      // options may consume that argument, so leave those on the normal route.
      const urlRead = action === "read" && parsed.args.length === 1 && !!parsed.args[0].trim() &&
        [...flags].every(flag => READ_FLAGS.has(flag));
      const track = !urlRead && !help && !(action === "session" && parts.includes("list"));
      const isNewSession = !session;
      let configured: ReturnType<typeof resolveBrowserProfile> | undefined;
      let fallbackNote: string | undefined;

      if (flags.has("--profile")) {
        try {
          if (session?.profilePath || (configured ??= resolveBrowserProfile()).profilePath) {
            return reply("Do not pass --profile while browser persistence is active; use `browser persist on <name>` instead.", { error: "profile-override", action }, true);
          }
        } catch (err) {
          return reply(persistErr(err, "Unable to load browser persistence settings."), { error: "persistence-config", action }, true);
        }
      }
      if (urlRead) {
        session = { name: newSessionName(), namespace, isolated: true, owned: true, keep: false };
      } else if (!session) {
        try {
          configured ??= resolveBrowserProfile();
        } catch (err) {
          return reply(persistErr(err, "Unable to load browser persistence settings."), { error: "persistence-config", action }, true);
        }
        let profilePath = configured.profilePath;
        if (track && !external && profilePath) {
          const target = canonPath(profilePath);
          const busyInProcess = [...sessions.values()].some((s) => Boolean(s.profilePath && canonPath(s.profilePath) === target));
          if (busyInProcess || isProfileLocked(profilePath)) {
            profilePath = undefined;
            fallbackNote = lockFallbackMsg(configured.profileName);
          }
        }
        session = { name: external || newSessionName(), namespace, profilePath, isolated: !!fallbackNote, owned: !external, keep: false };
      }

      if (track) sessions.set(key, session);
      if (closing) session.keep = false;

      const batch = action === "batch";
      const structured = batch && !help && flags.has("--bail") && !flags.has("--json");
      const cliParts = structured ? ["--json", ...parts] : parts;
      const run = async (s: Session) => {
        try {
          return await execCli(pi, bin, [...sessArgs(s), ...cliParts], { signal, timeout: 60000 }, s);
        } finally {
          // CLI 0.45 starts a daemon even for HTTP reads. Never close a page session.
          if (urlRead) await closeOwned(bin, Symbol(s.name), s, ctx);
        }
      };
      let res = await run(session);
      let rows = batch ? batchRows(res.stdout) : undefined;
      // CLI 0.45 reports a launch failure inside the first JSON row. Never infer
      // a safe retry from page output, a partial batch or a later failed step.
      while (isNewSession && track && session.owned && res.code === 1 && !res.killed &&
             !("truncated" in res && res.truncated) && !signal?.aborted) {
        let diagnostic = res.stderr.replace(ANSI_RE, "").trim();
        if (res.stdout.trim()) {
          if (!structured || diagnostic || rows?.length !== 1 || rows[0].success || rows[0].result !== null) break;
          diagnostic = rows[0].error;
        }
        if (!AUTO_LAUNCH_ERR_RE.test(diagnostic)) break;
        sessions.delete(key);
        const detached = Symbol(session.name);
        sessions.set(detached, session);
        await closeOwned(bin, detached, session, ctx);
        if (!session.profilePath || signal?.aborted || !PROFILE_LOCK_ERR_RE.test(diagnostic)) break;
        session = { ...session, name: newSessionName(), profilePath: undefined, isolated: true };
        sessions.set(key, session);
        fallbackNote = lockFallbackMsg(configured?.profileName);
        res = await run(session);
        rows = batch ? batchRows(res.stdout) : undefined;
      }
      if (fallbackNote && ctx?.hasUI) ctx.ui.notify(fallbackNote, "warning");
      const extraDetails = fallbackNote ? { profileFallback: true } : {};
      const limited = ("truncated" in res && res.truncated) || res.stderr === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      // Pi reports killed for both its deadline and other interruptions.
      const stop = limited ? "output-limit" : signal?.aborted ? "cancelled" : res.killed ? "interrupted" : undefined;
      if (stop) rows = undefined;
      const malformed = structured && !rows && res.stdout.trimStart().startsWith("[");
      const failed = rows?.findIndex(row => !row.success) ?? -1;
      const failedRow = rows?.[failed];
      const failedRun = !!stop || res.code !== 0 || !!failedRow || malformed;
      const successful = rows?.filter(row => row.success);
      const output = !successful ? res.stdout.trim() : !structured
        ? JSON.stringify(successful.map(({ result, success }) => ({ result, success })))
        : successful.map(({ result, command }) => {
          if (!result || typeof result !== "object" || Array.isArray(result)) return JSON.stringify(result);
          const { lifecycle, ...data } = result;
          if (command[0] === "open") return data.title || "Opened";
          return data.snapshot ?? JSON.stringify(data);
        }).join("\n");
      if (failedRun) {
        const operands = batch ? parsed.args.flatMap(cmd => parseCommand(cmd).slice(1)) : parsed.args;
        const reason = stop || diagnostic(failedRow?.error || res.stderr || (batch ? "" : output), operands)
          || (malformed ? "Invalid batch response." : "")
          || `Command failed with exit code ${res.code}`;
        const error = stop || (/\b(?:timed out|timeout (?:exceeded|after))\b/i.test(reason) ? "timeout" : "cli");
        const progress = failedRow ? { failedStep: failed + 1, completed: successful?.length } : {};
        const where = !batch ? "" : failedRow ? `Step ${failed + 1} failed; ${progress.completed} completed. ` : "Batch progress unknown. ";
        let message = where + reason + "\nSide effects unknown. Check state before retrying.";
        if (rows && output) {
          const preview = truncateHead(output);
          message += "\n" + preview.content + (preview.truncated ? "\n[Partial output truncated]" : "");
        }
        if (fallbackNote) message += `\n\n[Note: ${fallbackNote}]`;
        return reply(message, { action, error, exitCode: res.code, ...progress, ...extraDetails }, true);
      }
      if (closing) sessions.delete(key);

      if (action === "screenshot") {
        const screenshotPath = output.replace(ANSI_RE, "").match(/saved(?:\s+to|:)\s+([^\r\n]+)/i)?.[1].trim();
        if (screenshotPath) {
          try {
            const data = readFileSync(screenshotPath).toString("base64");
            const mimeType = MIME[extname(screenshotPath).toLowerCase()] || "image/png";
            let text = `Screenshot saved: ${screenshotPath}`;
            if (fallbackNote) text += `\n\n[Note: ${fallbackNote}]`;
            return { content: [{ type: "text", text }, { type: "image", data, mimeType }], details: { action, screenshotPath, ...extraDetails } };
          } catch (err: any) {
            let msg = `Screenshot saved to ${screenshotPath} but could not read file: ${err.message}`;
            if (fallbackNote) msg += `\n\n[Note: ${fallbackNote}]`;
            return reply(msg, { action, screenshotPath, readError: true, ...extraDetails });
          }
        }
      }

      const t = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
      let text = t.content;
      if (t.truncated) {
        const file = join(mkdtempSync(join(tmpdir(), `pi-browser-${action}-`)), "output.txt");
        writeFileSync(file, output);
        text += `\n\n[Output truncated: ${t.outputLines} of ${t.totalLines} lines (${formatSize(t.outputBytes)} of ${formatSize(t.totalBytes)}). Full output saved to: ${file}]`;
      }
      let finalText = text || "(no output)";
      if (fallbackNote) finalText += `\n\n[Note: ${fallbackNote}]`;
      return reply(finalText, { action, truncated: t.truncated, ...extraDetails });
    },
  });

  async function closeOwned(bin: ReturnType<typeof resolveAgentBrowser>, key: string | symbol, s: Session, ctx: ExtensionContext) {
    if (closingSessions.has(s)) return;
    closingSessions.add(s);
    try {
      const res = bin && await execCli(pi, bin, [...sessArgs(s), "close"], { timeout: 5000 }, s);
      if (res && res.code === 0 && !res.killed) {
        if (sessions.get(key) === s) sessions.delete(key);
        return;
      }
    } catch {
      // A failed spawn leaves the daemon's state unknown. Retry cleanup later.
    } finally {
      closingSessions.delete(s);
    }
    if (typeof key === "symbol") sessions.set(key, s);
    const msg = `Unable to close browser session ${s.name}. Check agent-browser session list.`;
    if (ctx?.hasUI) ctx.ui.notify(msg, "warning"); else console.error(msg);
  }

  async function cleanup(_event: unknown, ctx: ExtensionContext) {
    const targets = [...sessions].filter(([, s]) => s.owned && !s.keep && !closingSessions.has(s));
    if (!targets.length) return;
    const bin = resolveAgentBrowser();
    await Promise.all(targets.map(([key, s]) => closeOwned(bin, key, s, ctx)));
  }

  pi.on("agent_settled", cleanup);
  pi.on("session_shutdown", cleanup);
}
