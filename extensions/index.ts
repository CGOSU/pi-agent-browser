import { randomBytes } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
  truncateHead,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
} from "@mariozechner/pi-coding-agent";
import { getCapabilities, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import {
  agentBrowserInstallHint,
  resolveAgentBrowser,
  translateAgentBrowserCommand,
} from "./agent-browser-cli.js";
import {
  disablePersistence,
  enablePersistence,
  getPersistenceStatus,
  resolveBrowserProfile,
} from "./persistence.js";

const TOOL_DESCRIPTION = `Browser automation via agent-browser CLI.
Workflow: open URL → snapshot -i (get @refs like @e1) → interact → re-snapshot after page changes.
Session policy:
  Use the same session across related actions. Close it once the browser task finishes, fails or is cancelled.
  Optional --session <alias> selects an independent session local to this Pi instance. Use that alias for every action including close.
  Before yielding for user interaction or when asked to leave the browser open, run keep and report the CLI session name.
  Leave externally managed AGENT_BROWSER_SESSION sessions open.
  The extension cleans up unkept sessions when Pi settles or exits. Never close other tasks' sessions or use close --all.
Viewing policy:
  Use snapshot -i and get text first.
  Use screenshot only when visual layout, styling, or images are needed.
  Do not take screenshots for text-only questions.
  For QR login, return only the QR code region with a small white border, never a full-page or viewport image.
  Locate the QR code first and use a supported element screenshot or crop before returning the image.
  If the QR code cannot be located or captured separately, report that limitation; do not fall back to a page screenshot.
  The qr command is an uncropped screenshot alias, not a QR detector or cropper; do not use it for QR login until a supported crop can be applied before returning the image.
Commands:
  open <url> - Navigate to URL
  snapshot -i - Interactive elements with @refs (re-snapshot after navigation)
  click <@ref> - Click element
  fill <@ref> <text> - Clear and type
  type <@ref> <text> - Type without clearing
  select <@ref> <value> - Select dropdown
  press <key> - Press key (Enter, Tab, etc.)
  scroll <dir> [px] - Scroll (up/down/left/right)
  get text|url|title [@ref] - Get information
  wait <@ref|ms> - Wait for element or time
  screenshot [--full] - Take screenshot (image returned inline)
  qr [--full] - Raw screenshot alias; does not isolate QR codes and must not be used for QR login until cropping is supported
  keep - Exempt the current session from automatic cleanup until explicitly closed
  close - Close this browser session
Other agent-browser commands are passed through.`;

function parseCommand(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasValue = false;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];

    if (quote === '"' && char === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) {
      current += command[++i];
      hasValue = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
        hasValue = true;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      hasValue = true;
    } else if (/\s/.test(char)) {
      if (hasValue) {
        args.push(current);
        current = "";
        hasValue = false;
      }
    } else {
      current += char;
      hasValue = true;
    }
  }

  if (hasValue) {
    args.push(current);
  }

  return args;
}

async function execAgentBrowser(
  pi: ExtensionAPI,
  args: string[],
  options?: any,
  profilePath?: string,
) {
  const executable = resolveAgentBrowser({ env: process.env, platform: process.platform });
  if (!executable) {
    throw new Error(agentBrowserInstallHint(process.platform));
  }
  const profileArgs = profilePath ? ["--profile", profilePath] : [];
  return pi.exec(executable.command, [...executable.args, ...profileArgs, ...args], options);
}

function writeTempFile(content: string, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pi-browser-${prefix}-`));
  const file = join(dir, "output.txt");
  writeFileSync(file, content);
  return file;
}

function persistenceErrorText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  if (
    message.startsWith("Profile name must") ||
    message.startsWith("The ") ||
    message.startsWith("Invalid pi-agent-browser persistence config.")
  ) {
    return message;
  }
  return fallback;
}

function persistenceUsageResult(text: string, isError = true) {
  return {
    content: [{ type: "text", text }],
    details: { action: "persist", ...(isError ? { error: text } : {}) },
    ...(isError ? { isError: true } : {}),
  };
}

function persistenceStatusText(status: ReturnType<typeof getPersistenceStatus>): string {
  if (status.source === "environment") {
    return "Native AGENT_BROWSER_PROFILE is active.";
  }
  if (status.source === "config") {
    return `Persistent profile \"${status.profileName}\" is enabled.`;
  }
  return "Persistent browser profiles are disabled.";
}

function hasProfileOption(parts: string[]): boolean {
  return parts.some((part) => part === "--profile" || part.startsWith("--profile="));
}

const closeCommands = new Set(["close", "quit", "exit"]);

function hasCloseCommand(parts: string[]): boolean {
  if (!parts.length) return false;
  if (!parts[0].startsWith("-")) return closeCommands.has(parts[0].toLowerCase());
  return parts.some((arg) => closeCommands.has(arg.toLowerCase()));
}

function takeOption(parts: string[], option: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const arg = parts[i];
    if (arg !== option && !arg.startsWith(option + "=")) continue;
    if (value !== undefined) throw new Error(`Pass ${option} only once.`);
    value = arg === option ? parts[i + 1] : arg.slice(option.length + 1);
    if (!value?.trim() || value.startsWith("-")) throw new Error(`${option} requires a name.`);
    parts.splice(i, arg === option ? 2 : 1);
    i--;
  }
  return value;
}

type BrowserSession = {
  name: string;
  namespace?: string;
  profilePath?: string;
  owned: boolean;
  keep: boolean;
};

function sessionArgs(session: BrowserSession): string[] {
  const namespace = session.namespace ? ["--namespace", session.namespace] : [];
  return [...namespace, "--session", session.name];
}

function sessionResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details: isError ? { error: text } : {},
    ...(isError ? { isError } : {}),
  };
}

export default function agentBrowserExtension(pi: ExtensionAPI) {
  const sessions = new Map<string, BrowserSession>();

  function handlePersistenceCommand(parts: string[]) {
    const browserSessionStarted = sessions.size > 0;
    const subcommand = parts[1]?.toLowerCase();
    const usage = "Usage: browser persist on <name> | off | status";

    try {
      if (subcommand === "on" && parts.length === 3) {
        const { profileName } = enablePersistence(parts[2]);
        const status = getPersistenceStatus();
        if (status.source === "environment") {
          return persistenceUsageResult(
            `Named profile \"${profileName}\" saved, but native AGENT_BROWSER_PROFILE remains active.`,
            false,
          );
        }
        const suffix = browserSessionStarted
          ? " It will apply after the current browser is closed."
          : "";
        return persistenceUsageResult(`Persistent profile \"${profileName}\" enabled.${suffix}`, false);
      }

      if (subcommand === "off" && parts.length === 2) {
        const status = disablePersistence();
        if (status.source === "environment") {
          return persistenceUsageResult(
            "Named profile persistence disabled, but native AGENT_BROWSER_PROFILE remains active.",
            false,
          );
        }
        const suffix = browserSessionStarted
          ? " The current browser remains unchanged until it is closed."
          : "";
        return persistenceUsageResult(`Persistent browser profiles are disabled.${suffix}`, false);
      }

      if (subcommand === "status" && parts.length === 2) {
        const status = getPersistenceStatus();
        const suffix = browserSessionStarted
          ? " Changes apply after the current browser is closed."
          : "";
        return persistenceUsageResult(persistenceStatusText(status) + suffix, false);
      }

      return persistenceUsageResult(usage);
    } catch (error) {
      return persistenceUsageResult(
        persistenceErrorText(error, "Unable to update browser persistence settings."),
      );
    }
  }

  pi.registerTool({
    name: "browser",
    label: "Browser",
    description: TOOL_DESCRIPTION,
    executionMode: "sequential",
    parameters: Type.Object({
      command: Type.String({ description: "agent-browser command (without 'agent-browser' prefix)" }),
    }),

    renderCall(args: { command: string }, theme: any) {
      const text = theme.fg("toolTitle", theme.bold("browser ")) + theme.fg("accent", args.command);
      return new Text(text, 0, 0);
    },

    renderResult(
      result: any,
      { expanded, isPartial }: { expanded: boolean; isPartial: boolean },
      theme: any,
      context: any,
    ) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Running..."), 0, 0);
      }

      const details = result.details || {};

      // Error
      if (result.isError || details.error) {
        const errorText = details.error || result.content?.[0]?.text || "Error";
        return new Text(theme.fg("error", errorText), 0, 0);
      }

      const action = details.action || "";
      const content = result.content?.[0]?.text || "";

      // Screenshot
      if (action === "screenshot" || action === "qr") {
        const screenshotPath = details.screenshotPath || "unknown";
        let text;
        if (action === "qr") {
          const supportsInlineImages = Boolean(getCapabilities().images);
          if (context?.showImages === false) {
            text = `QR code saved: ${screenshotPath}\nInline image display is disabled in Pi settings; open the saved PNG file.`;
          } else {
            text = supportsInlineImages
              ? `QR code returned inline; scan the image below\nSaved: ${screenshotPath}`
              : `QR code saved: ${screenshotPath}\nThis terminal cannot display inline images; open the saved PNG file.`;
          }
        } else {
          text = `Screenshot saved: ${screenshotPath}`;
        }
        return new Text(theme.fg("success", text), 0, 0);
      }

      // Snapshot — show element count
      if (action === "snapshot") {
        const refCount = (content.match(/@e\d+/g) || []).length;
        let text = theme.fg("success", `${refCount} interactive elements`);
        if (details.truncated) {
          text += theme.fg("warning", " (truncated)");
        }
        if (expanded) {
          text += "\n" + theme.fg("dim", content);
        }
        return new Text(text, 0, 0);
      }

      // Default — compact output
      if (expanded) {
        return new Text(theme.fg("dim", content), 0, 0);
      }

      // Compact: first line only
      const firstLine = content.split("\n")[0] || "(no output)";
      const truncated = content.includes("\n") ? "…" : "";
      return new Text(theme.fg("dim", firstLine + truncated), 0, 0);
    },

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const commandStr = params.command.trim();
      const parts = parseCommand(commandStr);
      let alias: string | undefined;
      let namespace: string | undefined;
      try {
        alias = takeOption(parts, "--session");
        namespace = takeOption(parts, "--namespace") ?? process.env.AGENT_BROWSER_NAMESPACE;
      } catch (error) {
        return sessionResult((error as Error).message, true);
      }
      if (parts.length === 0) {
        return {
          content: [{ type: "text", text: "A browser command is required." }],
          details: { error: "empty-command" },
          isError: true,
        };
      }

      const action = parts[0].toLowerCase();

      if (action === "persist") {
        return handlePersistenceCommand(parts);
      }

      if (hasCloseCommand(parts) && parts.some((arg) => arg === "--all" || arg.startsWith("--all="))) {
        return sessionResult("Global close is disabled. Close each task-owned session separately.", true);
      }
      const batchIndex = parts.indexOf("batch");
      if (batchIndex >= 0 && parts.slice(batchIndex + 1).some((arg) => hasCloseCommand(parseCommand(arg)))) {
        return sessionResult("Run close separately after the batch so Pi can track the session.", true);
      }
      const external = alias === undefined ? process.env.AGENT_BROWSER_SESSION : undefined;
      const key = JSON.stringify([namespace, alias, external]);
      let session = sessions.get(key);
      const command = action === "--json" ? parts[1]?.toLowerCase() ?? "" : action;
      const help = parts.some((arg) => arg === "--help" || arg === "-h");
      const closing = closeCommands.has(command) && !help;
      if (external && (closing || (action.startsWith("-") && hasCloseCommand(parts)))) {
        return sessionResult("AGENT_BROWSER_SESSION is externally managed. Close it outside Pi.", true);
      }
      if (action === "keep") {
        if (parts.length !== 1 || !session) {
          return sessionResult("Use keep after opening a browser session.", true);
        }
        session.keep = true;
        const location = namespace ? ` in namespace ${namespace}` : "";
        return sessionResult(`Keeping CLI session ${session.name}${location}. CLI idle timeout still applies.`);
      }
      if (closing && !session) {
        return sessionResult("No active browser session to close.");
      }

      if (!resolveAgentBrowser({ env: process.env, platform: process.platform })) {
        const message = `agent-browser CLI was not found in PATH (not installed or not on PATH). Browser commands are unavailable.\n${agentBrowserInstallHint(process.platform)}\nIf already installed, add it to PATH and restart Pi.`;
        if (ctx?.hasUI) {
          ctx.ui.notify(message, "error");
        }
        return {
          content: [{ type: "text", text: message }],
          details: { error: message, code: "agent-browser-not-found", action },
          isError: true,
        };
      }

      try {
        session ??= {
          name: external || `pi-${randomBytes(10).toString("hex")}`,
          namespace,
          profilePath: resolveBrowserProfile().profilePath,
          owned: !external,
          keep: false,
        };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: persistenceErrorText(error, "Unable to load browser persistence settings."),
          }],
          details: { error: "persistence-config", action },
          isError: true,
        };
      }

      if (session.profilePath && hasProfileOption(parts)) {
        return {
          content: [{
            type: "text",
            text: "Do not pass --profile while browser persistence is active; use `browser persist on <name>` instead.",
          }],
          details: { error: "profile-override", action },
          isError: true,
        };
      }

      // A failed or interrupted command may already have started the daemon.
      if (!help && !(command === "session" && parts.includes("list"))) {
        sessions.set(key, session);
      }
      if (closing) session.keep = false;
      const result = await execAgentBrowser(
        pi,
        [...sessionArgs(session), ...translateAgentBrowserCommand(parts)],
        { signal, timeout: 60000 },
        session.profilePath,
      );

      if (result.code !== 0 || result.killed) {
        const errorOutput = (result.stderr || result.stdout).trim() ||
          (result.killed ? "Browser command interrupted." : `Command failed with exit code ${result.code}`);
        return {
          content: [{ type: "text", text: errorOutput }],
          details: { error: errorOutput, exitCode: result.code, command: commandStr },
          isError: true,
        };
      }

      if (closing) sessions.delete(key);
      const output = result.stdout.trim();

      // Screenshot: extract path, read file, return as image
      if (action === "screenshot" || action === "qr") {
        const pathMatch = output.match(/saved(?:\s+to|:)\s+(.+)$/i);
        if (pathMatch) {
          const screenshotPath = pathMatch[1].trim();
          try {
            const imageData = readFileSync(screenshotPath);
            const base64 = imageData.toString("base64");
            const ext = extname(screenshotPath).toLowerCase();
            const mimeType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
              : ext === ".webp" ? "image/webp"
              : "image/png";
            return {
              content: [
                {
                  type: "text",
                  text: action === "qr"
                    ? `QR code returned inline. Scan the image.\nSaved: ${screenshotPath}`
                    : `Screenshot saved: ${screenshotPath}`,
                },
                { type: "image", data: base64, mimeType },
              ],
              details: { command: commandStr, action, screenshotPath },
            };
          } catch (err: any) {
            return {
              content: [{
                type: "text",
                text: action === "qr"
                  ? `QR code saved to ${screenshotPath} but could not return it inline: ${err.message}`
                  : `Screenshot saved to ${screenshotPath} but could not read file: ${err.message}`,
              }],
              details: { command: commandStr, action, screenshotPath, readError: err.message },
            };
          }
        }
      }

      // Apply truncation to large outputs (especially snapshot)
      const truncation = truncateHead(output, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let resultText = truncation.content;

      if (truncation.truncated) {
        const tempFile = writeTempFile(output, action);
        resultText += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
        resultText += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        resultText += ` Full output saved to: ${tempFile}]`;
      }

      return {
        content: [{ type: "text", text: resultText || "(no output)" }],
        details: { command: commandStr, action, truncated: truncation.truncated },
      };
    },
  });

  async function cleanup(_event: unknown, ctx: ExtensionContext) {
    for (const [key, session] of sessions) {
      if (!session.owned || session.keep) continue;
      try {
        const result = await execAgentBrowser(
          pi, [...sessionArgs(session), "close"], { timeout: 5000 }, session.profilePath,
        );
        if (result.code === 0 && !result.killed) {
          sessions.delete(key);
          continue;
        }
      } catch {
        // Keep failed closes eligible for retry, including at shutdown.
      }
      const message = `Unable to close browser session ${session.name}. Check agent-browser session list.`;
      if (ctx?.hasUI) ctx.ui.notify(message, "warning");
      else console.error(message);
    }
  }

  pi.on("agent_settled", cleanup);
  pi.on("session_shutdown", cleanup);
}
