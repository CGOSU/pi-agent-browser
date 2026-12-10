import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { posix, win32 } from "node:path";

const APP_DIR = "pi-agent-browser";
const PROFILE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const apiFor = (platform) => (platform === "win32" ? win32 : posix);
const norm = (o = {}) => ({ env: o.env ?? process.env, platform: o.platform ?? process.platform });

const reqEnv = (env, name) => {
  if (typeof env[name] !== "string" || !env[name]) throw new Error(`The ${name} environment variable is required for browser persistence.`);
  return env[name];
};

export function getPersistencePaths(options = {}) {
  const { env, platform } = norm(options), api = apiFor(platform);
  if (platform === "win32") {
    const root = api.join(reqEnv(env, "LOCALAPPDATA"), APP_DIR);
    return { configPath: api.join(root, "config.json"), profileRoot: api.join(root, "profiles") };
  }
  const configRoot = env.XDG_CONFIG_HOME || api.join(reqEnv(env, "HOME"), ".config");
  const dataRoot = env.XDG_DATA_HOME || api.join(reqEnv(env, "HOME"), ".local", "share");
  return { configPath: api.join(configRoot, APP_DIR, "config.json"), profileRoot: api.join(dataRoot, APP_DIR, "profiles") };
}

export function validateProfileName(name) {
  if (typeof name !== "string" || !name || name.length > 64 || !PROFILE_RE.test(name) || WIN_RESERVED_RE.test(name)) {
    throw new Error("Profile name must be 1-64 characters using lowercase letters, numbers, and single hyphens.");
  }
  return name;
}

function loadConfig(configPath) {
  let raw;
  try { raw = readFileSync(configPath, "utf8"); } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, profile: undefined };
    throw new Error("Invalid pi-agent-browser persistence config.");
  }
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => k !== "profile")) throw 0;
    return { exists: true, profile: p.profile === undefined ? undefined : validateProfileName(p.profile) };
  } catch {
    throw new Error("Invalid pi-agent-browser persistence config.");
  }
}

export const readPersistenceConfig = (options = {}) => ({ profile: loadConfig(getPersistencePaths(options).configPath).profile });

function writeConfig(o, config) {
  const { configPath } = getPersistencePaths(o);
  mkdirSync(apiFor(o.platform).dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(config)}\n`, { encoding: "utf8", mode: 0o600 });
  if (o.platform !== "win32") chmodSync(configPath, 0o600);
}

export function enablePersistence(name, options = {}) {
  const o = norm(options);
  const profileName = validateProfileName(name);
  const profilePath = apiFor(o.platform).join(getPersistencePaths(o).profileRoot, profileName);
  mkdirSync(profilePath, { recursive: true, mode: 0o700 });
  writeConfig(o, { profile: profileName });
  return { profileName, profilePath };
}

export function disablePersistence(options = {}) {
  const o = norm(options);
  writeConfig(o, {});
  return getPersistenceStatus(o);
}

export function resolveBrowserProfile(options = {}) {
  const o = norm(options);
  const native = typeof o.env.AGENT_BROWSER_PROFILE === "string" ? o.env.AGENT_BROWSER_PROFILE.trim() : "";
  if (native) return { source: "environment", profilePath: native };
  const { configPath, profileRoot } = getPersistencePaths(o);
  const { exists, profile } = loadConfig(configPath);
  const name = profile ?? (!exists ? "default" : undefined);
  return name ? { source: "config", profileName: name, profilePath: apiFor(o.platform).join(profileRoot, name) } : { source: "none" };
}

export function getPersistenceStatus(options = {}) {
  const r = resolveBrowserProfile(options);
  return r.source === "config"
    ? { enabled: true, source: "config", profileName: r.profileName }
    : { enabled: r.source !== "none", source: r.source };
}

export function isProfileLocked(profilePath, options = {}) {
  if (typeof profilePath !== "string" || !profilePath) return false;
  const platform = options.platform ?? process.platform, api = apiFor(platform);
  if (platform === "win32") {
    const open = options.openFile ?? ((p) => { const fd = openSync(p, "r"); closeSync(fd); });
    try { open(api.join(profilePath, "lockfile")); return false; }
    catch (err) { return err?.code !== "ENOENT" && err?.code !== "ENOTDIR"; }
  }
  let target;
  try { target = (options.readlink ?? readlinkSync)(api.join(profilePath, "SingletonLock")); }
  catch (err) { return err?.code !== "ENOENT" && err?.code !== "ENOTDIR"; }
  const m = /^(.*)-(\d+)$/.exec(target), pid = m ? Number(m[2]) : 0;
  if (!m || !m[1] || !Number.isSafeInteger(pid) || pid <= 0) return true;
  if (m[1] === (options.hostname ?? hostname())) {
    if (options.isPidAlive) return Boolean(options.isPidAlive(pid));
    try { process.kill(pid, 0); return true; } catch (err) { return err?.code !== "ESRCH"; }
  }
  try { (options.lstat ?? lstatSync)(api.join(profilePath, "SingletonSocket")); return true; }
  catch (err) { return err?.code !== "ENOENT" && err?.code !== "ENOTDIR"; }
}
