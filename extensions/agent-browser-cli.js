import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const ARCH_MAP = { arm64: "arm64", aarch64: "arm64", x64: "x64", x86_64: "x64" };

function unwrapNative(candidate, platform, arch) {
  let real;
  try { real = realpathSync(candidate); } catch { return candidate; }
  const archKey = ARCH_MAP[arch];
  if (!real.endsWith("agent-browser.js") || !archKey) return candidate;
  const musl = platform === "linux" && existsSync(`/lib/ld-musl-${archKey === "arm64" ? "aarch64" : "x86_64"}.so.1`);
  const osKey = platform === "linux" ? (musl ? "linux-musl" : "linux") : platform === "darwin" || platform === "win32" ? platform : "";
  if (!osKey) return candidate;
  const names = platform === "win32" && archKey === "arm64"
    ? ["agent-browser-win32-arm64.exe", "agent-browser-win32-x64.exe"]
    : [`agent-browser-${osKey}-${archKey}${platform === "win32" ? ".exe" : ""}`];
  for (const name of names) {
    const bin = join(dirname(real), name);
    if (!isFile(bin)) continue;
    if (platform !== "win32") { try { accessSync(bin, constants.X_OK); } catch { continue; } }
    return bin;
  }
  return candidate;
}

export function resolveAgentBrowser({ env = process.env, platform = process.platform, arch = process.arch } = {}) {
  const win = platform === "win32";
  const raw = env.PATH || (win && env[Object.keys(env).find((k) => k.toLowerCase() === "path")]) || "";
  const dirs = raw.split(win ? ";" : ":").map((d) => (win ? d.replace(/^"+|"+$/g, "") : d)).filter(Boolean);
  const names = win ? ["agent-browser.exe", "agent-browser.cmd", "agent-browser"] : ["agent-browser"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (!isFile(candidate)) continue;
      if (win && name.endsWith(".cmd")) {
        let target;
        try { target = readFileSync(candidate, "utf8").match(/"%~dp0([^"]+)"/i)?.[1]; } catch { continue; }
        const bin = target && resolve(join(dirname(candidate), target.replaceAll("\\", sep)));
        if (bin && isFile(bin)) return { command: bin, args: [] };
        continue;
      }
      return { command: unwrapNative(candidate, platform, arch), args: [] };
    }
  }
  return undefined;
}

export const resolveAgentBrowserPath = (options = {}) => resolveAgentBrowser(options)?.command;

export function translateAgentBrowserCommand(parts) {
  const idx = parts.findIndex((p) => !p.startsWith("-"));
  return idx >= 0 && parts[idx].toLowerCase() === "qr"
    ? [...parts.slice(0, idx), "screenshot", ...parts.slice(idx + 1)]
    : parts;
}

export function agentBrowserInstallHint(platform = process.platform) {
  const cmd = "npm install -g agent-browser && agent-browser install";
  return platform === "win32" ? `Install it from PowerShell: ${cmd}` : `Install it with: ${cmd}`;
}
