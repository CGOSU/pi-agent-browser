import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { test } from "node:test";
import {
  resolveAgentBrowser,
  translateAgentBrowserCommand,
} from "../extensions/agent-browser-cli.js";
import {
  disablePersistence,
  enablePersistence,
  getPersistencePaths,
  getPersistenceStatus,
  isProfileLocked,
  readPersistenceConfig,
  resolveBrowserProfile,
  validateProfileName,
} from "../extensions/persistence.js";

// --- Deterministic PRNG & property-test harness (zero external deps) ---
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed) {
  const next = mulberry32(seed);
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (arr) => arr[int(0, arr.length - 1)];
  const bool = (p = 0.5) => next() < p;
  const str = (alphabet, minLen, maxLen) => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)];
    return out;
  };
  return { next, int, pick, bool, str };
}

async function forAll(runs, seed, gen, prop) {
  const rng = makeRng(seed);
  for (let i = 0; i < runs; i++) {
    const sample = gen(rng, i);
    try {
      await prop(sample, i);
    } catch (err) {
      err.message = `[seed=${seed} run=${i} sample=${JSON.stringify(sample)}] ${err.message}`;
      throw err;
    }
  }
}

// --- Extension loader with Pi module mocks ---
const extensionMocks = {
  "@mariozechner/pi-coding-agent":
    'export const DEFAULT_MAX_BYTES = 1000; export const DEFAULT_MAX_LINES = 100; export const formatSize = (n) => `${n}B`; export const truncateHead = (content) => ({ content, truncated: false, outputLines: 1, totalLines: 1, outputBytes: content.length, totalBytes: content.length });',
  "@mariozechner/pi-tui":
    "export function getCapabilities() { return globalThis.__piBrowserPropCaps ?? { images: null }; } export class Text { constructor(...args) { this.args = args; } }",
  "@sinclair/typebox": "export const Type = { Object: () => ({}), String: () => ({}) };",
};

let extModPromise;
async function loadExtensionModule() {
  if (!process.features?.typescript) return undefined;
  if (!extModPromise) {
    const loader = `const m=${JSON.stringify(extensionMocks)};export function resolve(s,c,n){return m[s]?{url:"data:text/javascript,"+encodeURIComponent(m[s]),shortCircuit:true}:n(s,c)}`;
    register(`data:text/javascript,${encodeURIComponent(loader)}`, { parentURL: import.meta.url });
    extModPromise = import(new URL(`../extensions/index.ts?prop=${Date.now()}`, import.meta.url).href);
  }
  return extModPromise;
}

function createFakePi(execImpl) {
  const calls = [];
  const events = new Map();
  const pi = {
    calls,
    events,
    tool: undefined,
    execResult: { code: 0, stdout: "ok", stderr: "" },
    registerTool(tool) { this.tool = tool; },
    on(event, handler) { events.set(event, handler); },
    exec(command, args, options) {
      calls.push({ command, args, options });
      return execImpl ? execImpl(command, args, options, pi) : Promise.resolve(this.execResult);
    },
  };
  return pi;
}

async function withEnv(root, fn, extra = {}) {
  const keys = ["PATH", "LOCALAPPDATA", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "AGENT_BROWSER_PROFILE", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_NAMESPACE"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const binName = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
  writeFileSync(join(root, binName), "fixture");
  process.env.PATH = root;
  if (process.platform === "win32") {
    process.env.LOCALAPPDATA = root;
    delete process.env.HOME; delete process.env.XDG_CONFIG_HOME; delete process.env.XDG_DATA_HOME;
  } else {
    process.env.HOME = root;
    process.env.XDG_CONFIG_HOME = join(root, "cfg");
    process.env.XDG_DATA_HOME = join(root, "dat");
    delete process.env.LOCALAPPDATA;
  }
  for (const k of ["AGENT_BROWSER_PROFILE", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_NAMESPACE"]) {
    if (extra[k] === undefined) delete process.env[k];
    else process.env[k] = extra[k];
  }
  try { return await fn(join(root, binName)); }
  finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

const quoteArg = (s) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

// ============================================================================
// 1. Bug d962b8f: Empty, whitespace-only, and empty-quoted commands rejected
// ============================================================================
test("property [bug d962b8f]: empty, whitespace, and empty-quoted commands always reject with 0 execs", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const root = mkdtempSync(join(tmpdir(), "prop-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await withEnv(root, async () => {
    const pi = createFakePi();
    mod.default(pi);
    await forAll(150, 1001, (rng) => {
      const ws = rng.str(" \t\r\n\u00a0", 0, 10);
      return rng.bool(0.3) ? `${ws}${rng.pick(['""', "''"])}${ws}` : ws;
    }, async (command) => {
      const res = await pi.tool.execute("id", { command });
      assert.equal(res.isError, true);
      assert.equal(res.details.error, "empty-command");
      assert.equal(pi.calls.length, 0);
    });
  });
});

// ============================================================================
// 2. Bug d962b8f: Quoted command argument parsing round-trips faithfully
// ============================================================================
test("property [bug d962b8f]: parseCommand is a bijection on double-quoted token lists and preserves single-quoted literals", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const { parseCommand } = mod;

  const alphabet = 'abcXYZ019 \t-_=./:@"\'\\中文';
  await forAll(300, 1002, (rng) => {
    const count = rng.int(1, 8);
    return Array.from({ length: count }, () => rng.str(alphabet, 0, 16));
  }, (tokens) => {
    const serialized = tokens.map(quoteArg).join("   ");
    assert.deepEqual(parseCommand(serialized), tokens);
  });

  const sqAlphabet = "abc019 \t\\-\"=/:中文";
  await forAll(200, 1003, (rng) => rng.str(sqAlphabet, 0, 24), (literal) => {
    assert.deepEqual(parseCommand(`fill @e1 '${literal}'`), ["fill", "@e1", literal]);
  });
});

// ============================================================================
// 3. Bug d962b8f + CX: Screenshot / QR path extraction (saved to / saved:, ANSI, multiline, flags)
// ============================================================================
test("property [bug d962b8f]: screenshot and qr extract inline image across formats, MIME types, ANSI, multiline, and flags", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const root = mkdtempSync(join(tmpdir(), "prop-shot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const exts = [[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"]];
  await withEnv(root, async () => {
    await forAll(60, 1004, (rng, i) => ({
      cmd: rng.pick(["screenshot", "qr", "--headed screenshot", "--headed qr", "--json screenshot", "QR --full"]),
      extPair: rng.pick(exts),
      label: rng.pick(["Screenshot saved to ", "Saved: ", "SAVED TO   ", "saved: "]),
      ansi: rng.bool(),
      multiline: rng.bool(),
      sub: rng.bool() ? `dir ${i}` : `d${i}`,
      payload: rng.str("abcdefgh0123456789", 4, 32),
    }), async ({ cmd, extPair: [ext, mime], label, ansi, multiline, sub, payload }) => {
      const dir = join(root, sub);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `img${ext}`);
      writeFileSync(file, payload);
      const line = `${ansi ? "\x1b[32m✓\x1b[0m " : ""}${label}${file}${ansi ? "\x1b[0m" : ""}`;
      const stdout = multiline ? `${line}\nExtra status line` : line;

      const pi = createFakePi();
      pi.execResult = { code: 0, stdout, stderr: "" };
      mod.default(pi);
      const res = await pi.tool.execute("shot", { command: cmd });
      assert.equal(res.isError, undefined);
      assert.equal(res.content.length, 2);
      assert.equal(res.content[1].type, "image");
      assert.equal(res.content[1].mimeType, mime);
      assert.equal(res.content[1].data, Buffer.from(payload).toString("base64"));
      assert.ok(res.content[0].text.includes(file));
      assert.equal(res.details.screenshotPath, file);
      if (cmd.toLowerCase().includes("qr")) {
        assert.ok(pi.calls[0].args.includes("screenshot"));
        assert.ok(!pi.calls[0].args.some((a) => a.toLowerCase() === "qr"));
      }
    });
  });
});

// ============================================================================
// 4. Bug 366f1d3: Module parses cleanly and TOOL_DESCRIPTION preserves policies
// ============================================================================
test("property [bug 366f1d3]: extension loads cleanly with intact policy directives", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const pi = createFakePi();
  mod.default(pi);
  assert.equal(pi.tool.name, "browser");
  assert.equal(pi.tool.executionMode, "sequential");
  assert.match(pi.tool.description, /close --all/);
  assert.match(pi.tool.description, /QR/);
  assert.match(pi.tool.description, /keep/);
});

// ============================================================================
// 5. Bugs 86fcd06 + f152f12: Windows .cmd shim resolution across hosts, spaces, quotes, Path case, decoys
// ============================================================================
test("property [bugs 86fcd06, f152f12]: Windows shim resolution avoids cmd.exe, directories, and host separator leaks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "prop-winshim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await forAll(60, 1005, (rng, i) => ({
    i,
    withSpace: rng.bool(),
    prefix: rng.pick(["%~dp0", "%~dp0\\", "%~DP0", "%~DP0\\"]),
    pathKey: rng.pick(["PATH", "Path", "path"]),
    quoted: rng.bool(),
    missingCount: rng.int(0, 3),
    decoyDir: rng.bool(),
    segs: Array.from({ length: rng.int(1, 3) }, (_, j) => `s${j}${rng.bool() ? " x" : ""}`),
  }), ({ i, withSpace, prefix, pathKey, quoted, missingCount, decoyDir, segs }) => {
    const dir = join(root, withSpace ? `bin ${i}` : `bin${i}`);
    mkdirSync(join(dir, ...segs), { recursive: true });
    const target = join(dir, ...segs, "agent-browser-win32-x64.exe");
    writeFileSync(target, "exe");
    const shim = join(dir, "agent-browser.cmd");
    const relWin = [...segs, "agent-browser-win32-x64.exe"].join("\\");
    writeFileSync(shim, `@echo off\r\n"${prefix}${relWin}" %*\r\n`);

    const entries = [];
    if (decoyDir) {
      const decoy = join(root, `decoy${i}`);
      mkdirSync(join(decoy, "agent-browser.exe"), { recursive: true });
      const badShimDir = join(root, `badshim${i}`);
      mkdirSync(badShimDir, { recursive: true });
      writeFileSync(join(badShimDir, "agent-browser.cmd"), '@echo off\r\n"%~dp0\\" %*\r\n');
      entries.push(decoy, badShimDir);
    }
    for (let m = 0; m < missingCount; m++) entries.push(join(root, `missing-${i}-${m}`));
    entries.push(quoted ? `"${dir}"` : dir);

    const resolved = resolveAgentBrowser({ platform: "win32", env: { [pathKey]: entries.join(";") } });
    assert.deepEqual(resolved, { command: target, args: [] });
    assert.ok(!resolved.command.toLowerCase().endsWith(".cmd"));
  });
});

// ============================================================================
// 6. Native binary unwrapping property (eliminates Node wrapper overhead safely)
// ============================================================================
test("property [perf]: agent-browser.js symlink unwraps to executable native binary or safely falls back", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "prop-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const cases = [
    ["darwin", "arm64", "agent-browser-darwin-arm64"],
    ["darwin", "x64", "agent-browser-darwin-x64"],
    ["win32", "x64", "agent-browser-win32-x64.exe"],
    ["win32", "arm64", "agent-browser-win32-x64.exe"],
  ];

  for (const [platform, arch, nativeName] of cases) {
    const pkgDir = join(root, `${platform}-${arch}-pkg`);
    const binDir = join(root, `${platform}-${arch}-bin`);
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const wrapper = join(pkgDir, "agent-browser.js");
    writeFileSync(wrapper, "#!/usr/bin/env node\n");
    chmodSync(wrapper, 0o755);
    const link = join(binDir, "agent-browser");
    symlinkSync(wrapper, link);

    // Without native binary -> falls back to link
    assert.equal(resolveAgentBrowser({ env: { PATH: binDir }, platform, arch })?.command, link);

    // With non-executable native binary on POSIX -> falls back to link
    const nativePath = join(pkgDir, nativeName);
    writeFileSync(nativePath, "native");
    chmodSync(nativePath, 0o644);
    if (platform !== "win32") {
      assert.equal(resolveAgentBrowser({ env: { PATH: binDir }, platform, arch })?.command, link);
    }

    // With executable native binary -> unwraps directly to nativePath
    chmodSync(nativePath, 0o755);
    assert.equal(resolveAgentBrowser({ env: { PATH: binDir }, platform, arch })?.command, realpathSync(nativePath));
  }
});

// ============================================================================
// 7. Bugs 8f711df + f152f12: Profile name validation & strict path confinement
// ============================================================================
test("property [bugs 8f711df, f152f12]: validateProfileName enforces strict confinement and rejects Windows reserved names", async () => {
  const validSpec = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const reserved = new Set(["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"]);
  const fuzzAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_. /\\A\0:";

  await forAll(500, 1006, (rng, i) => {
    if (i < reserved.size) return [...reserved][i];
    if (rng.bool(0.35)) {
      const segs = Array.from({ length: rng.int(1, 4) }, () => rng.str("abcdefghijklmnopqrstuvwxyz0123456789", 1, 10));
      return segs.join("-");
    }
    return rng.str(fuzzAlphabet, 0, 75);
  }, (candidate) => {
    const shouldAccept = candidate.length >= 1 && candidate.length <= 64 && validSpec.test(candidate) && !reserved.has(candidate);
    if (!shouldAccept) {
      assert.throws(() => validateProfileName(candidate), /Profile name must be/);
    } else {
      assert.equal(validateProfileName(candidate), candidate);
      for (const [platform, api, root] of [["linux", posix, "/home/u/.local/share/pi-agent-browser/profiles"], ["win32", win32, "C:\\Users\\u\\AppData\\Local\\pi-agent-browser\\profiles"]]) {
        const full = api.join(root, candidate);
        assert.equal(api.dirname(full), root, `path escaped root on ${platform}`);
        assert.equal(api.basename(full), candidate);
      }
    }
  });
});

// ============================================================================
// 8. Bug 8f711df: Corrupted persistence config always throws and never mutates disk
// ============================================================================
test("property [bug 8f711df]: corrupted persistence config throws and leaves config file untouched", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "prop-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = process.platform === "win32" ? { LOCALAPPDATA: root } : { HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root };
  const { configPath } = getPersistencePaths({ env });
  mkdirSync(join(root, "pi-agent-browser"), { recursive: true });

  await forAll(80, 1007, (rng) => rng.pick([
    "{not json", "", "null", "[]", "123", '"default"',
    JSON.stringify({ profile: null }),
    JSON.stringify({ profile: "" }),
    JSON.stringify({ profile: "../evil" }),
    JSON.stringify({ profile: "con" }),
    JSON.stringify({ profile: "work", extra: rng.int(1, 99) }),
    JSON.stringify({ [rng.str("abc", 1, 5)]: "work" }),
  ]), (content) => {
    writeFileSync(configPath, content, "utf8");
    assert.throws(() => readPersistenceConfig({ env }), /Invalid pi-agent-browser persistence config\./);
    assert.throws(() => resolveBrowserProfile({ env }), /Invalid pi-agent-browser persistence config\./);
    assert.equal(readFileSync(configPath, "utf8"), content);
  });
});

// ============================================================================
// 9. Bug 8f711df: Native AGENT_BROWSER_PROFILE takes priority without leaking path in status
// ============================================================================
test("property [bug 8f711df]: AGENT_BROWSER_PROFILE overrides config and never leaks into status", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "prop-native-prof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseEnv = process.platform === "win32" ? { LOCALAPPDATA: root } : { HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root };
  enablePersistence("work", { env: baseEnv });

  await forAll(80, 1008, (rng) => ({
    secret: `/secret/${rng.str("abcdef0123456789", 6, 16)}/profile`,
    padL: rng.str(" \t", 0, 3),
    padR: rng.str(" \t", 0, 3),
  }), ({ secret, padL, padR }) => {
    const env = { ...baseEnv, AGENT_BROWSER_PROFILE: `${padL}${secret}${padR}` };
    assert.deepEqual(resolveBrowserProfile({ env }), { source: "environment", profilePath: secret });
    const status = getPersistenceStatus({ env });
    assert.deepEqual(status, { enabled: true, source: "environment" });
    assert.equal(JSON.stringify(status).includes(secret), false);
  });
});

// ============================================================================
// 10. Bug f152f12 + CX: Cross-platform persistence paths & XDG-only without HOME
// ============================================================================
test("property [bug f152f12]: getPersistencePaths strictly respects target platform separators and XDG overrides", async () => {
  await forAll(100, 1009, (rng) => ({
    seg1: rng.str("abcdef", 2, 8),
    seg2: rng.str("abcdef", 2, 8),
    useXdg: rng.bool(),
  }), ({ seg1, seg2, useXdg }) => {
    const winPaths = getPersistencePaths({ platform: "win32", env: { LOCALAPPDATA: `C:\\${seg1}\\${seg2}` } });
    assert.equal(winPaths.configPath, `C:\\${seg1}\\${seg2}\\pi-agent-browser\\config.json`);
    assert.equal(winPaths.profileRoot, `C:\\${seg1}\\${seg2}\\pi-agent-browser\\profiles`);
    assert.equal(winPaths.configPath.includes("/"), false);

    const posixEnv = useXdg
      ? { XDG_CONFIG_HOME: `/${seg1}`, XDG_DATA_HOME: `/${seg2}` } // No HOME required when both XDG set!
      : { HOME: `/${seg1}/${seg2}` };
    const posixPaths = getPersistencePaths({ platform: "linux", env: posixEnv });
    assert.equal(posixPaths.configPath.includes("\\"), false);
    assert.equal(posixPaths.profileRoot.includes("\\"), false);
    assert.ok(posixPaths.configPath.endsWith("/pi-agent-browser/config.json"));
    assert.ok(posixPaths.profileRoot.endsWith("/pi-agent-browser/profiles"));
  });
});

// ============================================================================
// 11. Bug f888d12: Persistence state machine model test (default vs on vs off)
// ============================================================================
test("property [bug f888d12]: persistence state machine matches reference model and never deletes profile data", async (t) => {
  const names = ["default", "work", "personal", "qa-1", "staging-2"];
  await forAll(30, 1010, (rng) =>
    Array.from({ length: rng.int(6, 14) }, () => ({
      op: rng.pick(["on", "off", "resolve", "status"]),
      name: rng.pick(names),
    })),
  (ops) => {
    const root = mkdtempSync(join(tmpdir(), "prop-psm-"));
    try {
      const env = process.platform === "win32" ? { LOCALAPPDATA: root } : { HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root };
      const { profileRoot } = getPersistencePaths({ env });
      let model = { state: "absent", name: "default" };
      const markers = [];

      for (const { op, name } of ops) {
        if (op === "on") {
          const res = enablePersistence(name, { env });
          model = { state: "on", name };
          const marker = join(res.profilePath, `m-${markers.length}`);
          writeFileSync(marker, "keep");
          markers.push(marker);
        } else if (op === "off") {
          const st = disablePersistence({ env });
          model = { state: "off", name: undefined };
          assert.deepEqual(st, { enabled: false, source: "none" });
        } else if (op === "resolve") {
          const expected = model.state === "off"
            ? { source: "none" }
            : { source: "config", profileName: model.name, profilePath: join(profileRoot, model.name) };
          assert.deepEqual(resolveBrowserProfile({ env }), expected);
        } else {
          const expected = model.state === "off"
            ? { enabled: false, source: "none" }
            : { enabled: true, source: "config", profileName: model.name };
          assert.deepEqual(getPersistenceStatus({ env }), expected);
        }
        for (const m of markers) assert.equal(existsSync(m), true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 12. Bug 6996bb3: QR TUI fallback never misleads when images unavailable/disabled
// ============================================================================
test("property [bug 6996bb3]: QR renderResult always includes saved path and respects terminal/Pi image settings", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const pi = createFakePi();
  mod.default(pi);
  const theme = { fg: (_c, s) => s };

  try {
    await forAll(80, 1011, (rng) => ({
      path: `/tmp/${rng.str("abc012_-", 3, 12)}.png`,
      cap: rng.pick([null, undefined, "kitty", "iterm2"]),
      showImages: rng.pick([true, false, undefined]),
    }), ({ path, cap, showImages }) => {
      globalThis.__piBrowserPropCaps = { images: cap };
      const rendered = pi.tool.renderResult(
        { content: [{ type: "text", text: "ok" }], details: { action: "qr", screenshotPath: path } },
        { expanded: false, isPartial: false },
        theme,
        showImages === undefined ? undefined : { showImages },
      ).args[0];

      assert.ok(rendered.includes(path));
      if (showImages === false) {
        assert.match(rendered, /disabled in Pi settings/);
        assert.doesNotMatch(rendered, /scan the image below/);
      } else if (!cap) {
        assert.match(rendered, /cannot display inline images/);
        assert.doesNotMatch(rendered, /scan the image below/);
      } else {
        assert.match(rendered, /scan the image below/);
      }
    });
  } finally {
    delete globalThis.__piBrowserPropCaps;
  }
});

// ============================================================================
// 13. Bug a463e7a: Missing CLI notifies UI iff hasUI and recovers immediately on install
// ============================================================================
test("property [bug a463e7a]: missing CLI reports visibly and recovers immediately once installed", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");
  const root = mkdtempSync(join(tmpdir(), "prop-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const cmds = ["open https://example.com", "snapshot -i", "get title", "screenshot", "qr", "--session s1 open about:blank"];
  await withEnv(root, async (binPath) => {
    await forAll(30, 1012, (rng) => ({ cmd: rng.pick(cmds), hasUI: rng.bool() }), async ({ cmd, hasUI }) => {
      rmSync(binPath, { force: true });
      const pi = createFakePi();
      mod.default(pi);
      const notes = [];
      const ctx = hasUI ? { hasUI: true, ui: { notify: (m, l) => notes.push({ m, l }) } } : { hasUI: false };

      const miss = await pi.tool.execute("m", { command: cmd }, undefined, undefined, ctx);
      assert.equal(miss.isError, true);
      assert.equal(miss.details.code, "agent-browser-not-found");
      assert.equal(pi.calls.length, 0);
      assert.equal(notes.length, hasUI ? 1 : 0);
      if (hasUI) assert.equal(notes[0].l, "error");

      writeFileSync(binPath, "fixture");
      const ok = await pi.tool.execute("r", { command: cmd }, undefined, undefined, ctx);
      assert.equal(ok.isError, undefined);
      assert.equal(pi.calls.length, 1);
    });
  });
});

// ============================================================================
// 14. Bug 961e720 + CX: Stateful model-based property test for sessions, isolation,
//     profile locking, keep, external sessions, global/batch close guards, & cleanup
// ============================================================================
test("property [bug 961e720]: stateful session lifecycle model preserves all isolation and cleanup invariants", async (t) => {
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");

  const aliases = [undefined, "a", "b"];
  const namespaces = [undefined, "ns1"];
  const profiles = ["work", "social", "off"];

  await forAll(35, 1013, (rng) => ({
    externalEnv: rng.pick([undefined, "", "   ", "ext-sess"]),
    steps: Array.from({ length: rng.int(10, 20) }, () => ({
      inst: rng.int(0, 1),
      op: rng.pick([
        "open", "snapshot", "keep", "close", "headed-close",
        "persist", "global-close", "batch-close", "session-list",
        "help", "fail-open", "settled", "shutdown", "concurrent-cleanup",
      ]),
      alias: rng.pick(aliases),
      ns: rng.pick(namespaces),
      prof: rng.pick(profiles),
    })),
  }), async ({ externalEnv, steps }) => {
    const root = mkdtempSync(join(tmpdir(), "prop-sess-"));
    try {
      await withEnv(root, async () => {
        const pis = [createFakePi(), createFakePi()];
        mod.default(pis[0]);
        mod.default(pis[1]);

        const { profileRoot } = getPersistencePaths();
        const normExt = externalEnv?.trim() || undefined;
        let currentProfile = join(profileRoot, "default");
        // Model per instance: Map<key, { cliName?, profilePath, owned, keep }>
        const models = [new Map(), new Map()];
        const seenNames = [new Set(), new Set()];

        const prefixOf = (ns, alias) => `${ns ? `--namespace ${ns} ` : ""}${alias ? `--session ${alias} ` : ""}`;

        for (const s of steps) {
          const pi = pis[s.inst];
          const model = models[s.inst];
          const ext = s.alias === undefined ? normExt : undefined;
          const key = JSON.stringify([s.ns, s.alias, ext]);
          const pfx = prefixOf(s.ns, s.alias);
          const beforeCalls = pi.calls.length;

          if (s.op === "persist") {
            if (s.prof === "off") {
              await pi.tool.execute("p", { command: "persist off" });
              currentProfile = undefined;
            } else {
              await pi.tool.execute("p", { command: `persist on ${s.prof}` });
              currentProfile = join(profileRoot, s.prof);
            }
            assert.equal(pi.calls.length, beforeCalls);
            continue;
          }

          if (s.op === "global-close") {
            const cmd = `${pfx}${s.inst ? "--headed EXIT --all" : "close --all"}`;
            const res = await pi.tool.execute("g", { command: cmd });
            assert.equal(res.isError, true);
            assert.equal(pi.calls.length, beforeCalls);
            continue;
          }

          if (s.op === "batch-close") {
            const cmd = `${pfx}${s.inst ? 'BATCH "open about:blank" "quit"' : 'batch "snapshot" "close --all"'}`;
            const res = await pi.tool.execute("b", { command: cmd });
            assert.equal(res.isError, true);
            assert.equal(pi.calls.length, beforeCalls);
            continue;
          }

          if (s.op === "session-list" || s.op === "help") {
            const cmd = s.op === "session-list" ? `${pfx}session list` : `${pfx}open --help`;
            await pi.tool.execute("h", { command: cmd });
            // Never adds a phantom session!
            assert.equal(pi.calls.length, beforeCalls + 1);
            continue;
          }

          if (s.op === "open" || s.op === "snapshot" || s.op === "fail-open") {
            pi.execResult = s.op === "fail-open"
              ? { code: 1, stdout: "", stderr: "boom", killed: true }
              : { code: 0, stdout: "ok", stderr: "" };
            const body = s.op === "snapshot" ? "snapshot -i" : "open about:blank";
            const res = await pi.tool.execute("o", { command: `${pfx}${body}` });
            assert.equal(res.isError, s.op === "fail-open" ? true : undefined);
            assert.equal(pi.calls.length, beforeCalls + 1);

            const args = pi.calls.at(-1).args;
            const cliName = args[args.indexOf("--session") + 1];
            const profIdx = args.indexOf("--profile");
            const usedProfile = profIdx >= 0 ? args[profIdx + 1] : undefined;

            if (!model.has(key)) {
              const owned = !ext;
              if (owned) {
                assert.match(cliName, /^pi-[0-9a-f]{20}$/);
                // Cross-instance isolation: never collides with other Pi instance's owned names!
                assert.equal(seenNames[1 - s.inst].has(cliName), false);
                seenNames[s.inst].add(cliName);
              } else {
                assert.equal(cliName, ext);
              }
              const busyInInstance = owned && Boolean(currentProfile) && [...model.values()].some((v) => v.profilePath === currentProfile);
              const assignedProfile = busyInInstance ? undefined : currentProfile;
              model.set(key, { cliName, profilePath: assignedProfile, owned, keep: false });
            }
            const entry = model.get(key);
            assert.equal(cliName, entry.cliName);
            assert.equal(usedProfile, entry.profilePath);
            // Mutual-exclusion invariant: no two owned sessions in the same Pi instance hold the same profilePath
            const ownedProfiles = [...model.values()].filter((v) => v.owned && v.profilePath).map((v) => v.profilePath);
            assert.equal(new Set(ownedProfiles).size, ownedProfiles.length);
            pi.execResult = { code: 0, stdout: "ok", stderr: "" };
            continue;
          }

          if (s.op === "keep") {
            const res = await pi.tool.execute("k", { command: `${pfx}keep` });
            assert.equal(pi.calls.length, beforeCalls);
            if (!model.has(key)) {
              assert.equal(res.isError, true);
            } else {
              assert.equal(res.isError, undefined);
              model.get(key).keep = true;
              assert.ok(res.content[0].text.includes(model.get(key).cliName));
            }
            continue;
          }

          if (s.op === "close" || s.op === "headed-close") {
            const body = s.op === "headed-close" ? "--headed close" : "close";
            const res = await pi.tool.execute("c", { command: `${pfx}${body}` });
            if (ext) {
              assert.equal(res.isError, true);
              assert.equal(pi.calls.length, beforeCalls);
            } else if (!model.has(key)) {
              assert.equal(res.isError, undefined);
              assert.equal(pi.calls.length, beforeCalls);
            } else {
              assert.equal(res.isError, undefined);
              assert.equal(pi.calls.length, beforeCalls + 1);
              const entry = model.get(key);
              const args = pi.calls.at(-1).args;
              assert.equal(args[args.indexOf("--session") + 1], entry.cliName);
              const profIdx = args.indexOf("--profile");
              assert.equal(profIdx >= 0 ? args[profIdx + 1] : undefined, entry.profilePath);
              model.delete(key);
            }
            continue;
          }

          if (s.op === "settled" || s.op === "shutdown" || s.op === "concurrent-cleanup") {
            const expectedClose = [...model.entries()].filter(([, v]) => v.owned && !v.keep);
            if (s.op === "concurrent-cleanup") {
              await Promise.all([
                pi.events.get("agent_settled")({}, {}),
                pi.events.get("session_shutdown")({}, {}),
              ]);
            } else {
              await pi.events.get(s.op === "settled" ? "agent_settled" : "session_shutdown")({}, {});
            }
            const newCalls = pi.calls.slice(beforeCalls);
            assert.equal(newCalls.length, expectedClose.length);
            const closedNames = new Set(newCalls.map((c) => c.args[c.args.indexOf("--session") + 1]));
            for (const [k, v] of expectedClose) {
              assert.equal(closedNames.has(v.cliName), true);
              model.delete(k);
            }
            // External sessions MUST NEVER be closed
            if (normExt) assert.equal(closedNames.has(normExt), false);
          }
        }
      }, { AGENT_BROWSER_SESSION: externalEnv });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 15. translateAgentBrowserCommand preserves non-QR and handles leading flags
// ============================================================================
test("property: translateAgentBrowserCommand only rewrites command-position qr", async () => {
  await forAll(200, 1014, (rng) => ({
    flags: Array.from({ length: rng.int(0, 3) }, () => rng.pick(["--headed", "--json", "--debug"])),
    cmd: rng.pick(["qr", "QR", "Qr", "open", "click", "screenshot", "fill"]),
    rest: Array.from({ length: rng.int(0, 3) }, () => rng.pick(["--full", "qr", "@e1", "https://example.com"])),
  }), ({ flags, cmd, rest }) => {
    const input = [...flags, cmd, ...rest];
    const out = translateAgentBrowserCommand(input);
    if (cmd.toLowerCase() === "qr") {
      assert.deepEqual(out, [...flags, "screenshot", ...rest]);
    } else {
      assert.deepEqual(out, input);
    }
  });
});

// ============================================================================
// 16. Cross-platform isProfileLocked decision-table property test
// ============================================================================
test("property: isProfileLocked accurately classifies live, stale, remote, malformed, and Win32 locks", async () => {
  await forAll(250, 1015, (rng) => ({
    platform: rng.pick(["darwin", "linux", "win32"]),
    host: `${rng.str("abc-01", 2, 10)}.local`,
    otherHost: `other-${rng.str("xyz-02", 2, 8)}.local`,
    pid: rng.int(1, 200000),
    alive: rng.bool(),
    sameHost: rng.bool(),
    hasSocket: rng.bool(),
    lockKind: rng.pick(["missing", "enotdir", "valid", "malformed", "zero-pid", "regular-file", "ebusy", "eperm"]),
  }), (s) => {
    const errFn = (code) => () => { const e = new Error(code); e.code = code; throw e; };
    if (s.platform === "win32") {
      const openFile = s.lockKind === "missing" ? errFn("ENOENT")
        : s.lockKind === "enotdir" ? errFn("ENOTDIR")
        : s.lockKind === "ebusy" ? errFn("EBUSY")
        : s.lockKind === "eperm" ? errFn("EPERM")
        : () => {};
      const expected = s.lockKind === "ebusy" || s.lockKind === "eperm";
      assert.equal(isProfileLocked("C:\\Users\\u\\profile", { platform: "win32", openFile }), expected);
      return;
    }

    const targetHost = s.sameHost ? s.host : s.otherHost;
    const readlink = s.lockKind === "missing" ? errFn("ENOENT")
      : s.lockKind === "enotdir" ? errFn("ENOTDIR")
      : s.lockKind === "regular-file" ? errFn("EINVAL")
      : s.lockKind === "ebusy" ? errFn("EBUSY")
      : s.lockKind === "eperm" ? errFn("EACCES")
      : s.lockKind === "malformed" ? () => "no-pid-here"
      : s.lockKind === "zero-pid" ? () => `${targetHost}-0`
      : () => `${targetHost}-${s.pid}`;
    const lstat = s.hasSocket ? () => ({}) : errFn("ENOENT");
    const actual = isProfileLocked("/tmp/prof", {
      platform: s.platform,
      hostname: s.host,
      readlink,
      lstat,
      isPidAlive: () => s.alive,
    });
    const expected = s.lockKind === "missing" || s.lockKind === "enotdir" ? false
      : s.lockKind !== "valid" ? true
      : s.sameHost ? s.alive
      : s.hasSocket;
    assert.equal(actual, expected);
  });
});

// ============================================================================
// 17. Multi-instance disk SingletonLock & TOCTOU race-recovery property test
// ============================================================================
test("property: concurrent Pi instances and --session aliases never fail on SingletonLock or leak empty daemons", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX SingletonLock symlink simulation");
  const mod = await loadExtensionModule();
  if (!mod) return t.skip("TypeScript execution unavailable");

  await forAll(25, 1016, (rng) => ({
    useNativeEnv: rng.bool(0.3),
    steps: Array.from({ length: rng.int(10, 18) }, () => ({
      inst: rng.int(0, 1),
      alias: rng.pick([undefined, "order-audit", "finance-lookup"]),
      op: rng.pick(["open", "snapshot", "close", "settled"]),
      hideDiskLockForRace: rng.bool(0.35),
    })),
  }), async ({ useNativeEnv, steps }) => {
    const root = mkdtempSync(join(tmpdir(), "prop-lockrace-"));
    try {
      const nativeSecret = join(root, "secret-native-profile-dir");
      await withEnv(root, async () => {
        // Simulated real Chrome daemon table: sessionName -> { profilePath?, hasBrowser }
        const daemons = new Map();
        const lockedProfiles = new Map(); // profilePath -> sessionName
        let hideDiskLock = false;
        const hostName = (await import("node:os")).hostname();

        const makeSimExec = () => (_cmd, args) => {
          const sIdx = args.indexOf("--session");
          const sName = args[sIdx + 1];
          const pIdx = args.indexOf("--profile");
          const clearsProfile = _cmd === "/usr/bin/env" && args[0] === "-u" && args[1] === "AGENT_BROWSER_PROFILE";
          const prof = pIdx >= 0 ? args[pIdx + 1] : clearsProfile ? undefined : process.env.AGENT_BROWSER_PROFILE;
          const isClose = args.at(-1) === "close";

          if (isClose) {
            const d = daemons.get(sName);
            if (d) {
              if (d.profilePath && lockedProfiles.get(d.profilePath) === sName) {
                lockedProfiles.delete(d.profilePath);
                rmSync(join(d.profilePath, "SingletonLock"), { force: true });
              }
              daemons.delete(sName);
            }
            return Promise.resolve({ code: 0, stdout: "closed", stderr: "" });
          }

          if (!daemons.has(sName)) {
            if (prof && lockedProfiles.has(prof)) {
              // Simulate agent-browser leaving an empty daemon behind when Chrome exits with code 21!
              daemons.set(sName, { profilePath: prof, hasBrowser: false });
              return Promise.resolve({
                code: 1,
                stdout: "",
                stderr: `✗ Auto-launch failed: Chrome exited early (exit code: 21)\nFailed to create ${prof}/SingletonLock: File exists (17)`,
              });
            }
            daemons.set(sName, { profilePath: prof, hasBrowser: true });
            if (prof) {
              lockedProfiles.set(prof, sName);
              mkdirSync(prof, { recursive: true });
              const lockFile = join(prof, "SingletonLock");
              rmSync(lockFile, { force: true });
              if (!hideDiskLock) symlinkSync(`${hostName}-${process.pid}`, lockFile);
            }
          }
          return Promise.resolve({ code: 0, stdout: "✓ Page\n  http://127.0.0.1:15173", stderr: "" });
        };

        const pis = [createFakePi(makeSimExec()), createFakePi(makeSimExec())];
        mod.default(pis[0]);
        mod.default(pis[1]);

        for (const step of steps) {
          const pi = pis[step.inst];
          const pfx = step.alias ? `--session ${step.alias} ` : "";
          hideDiskLock = step.hideDiskLockForRace;

          if (step.op === "settled") {
            await pi.events.get("agent_settled")({}, {});
            continue;
          }
          if (step.op === "close") {
            const res = await pi.tool.execute("c", { command: `${pfx}close` });
            assert.equal(res.isError, undefined);
            continue;
          }
          const notes = [];
          const ctx = { hasUI: true, ui: { notify: (m) => notes.push(m) } };
          const cmd = step.op === "open" ? `${pfx}open http://127.0.0.1:15173` : `${pfx}snapshot -i`;
          const res = await pi.tool.execute("r", { command: cmd }, undefined, undefined, ctx);
          assert.equal(res.isError, undefined);
          if (useNativeEnv) {
            assert.equal(res.content[0].text.includes(nativeSecret), false);
            for (const n of notes) assert.equal(n.includes(nativeSecret), false);
          }
          // Invariant: Zero empty (browserless) daemons left behind after any command completes!
          for (const [, d] of daemons) assert.equal(d.hasBrowser, true);
        }

        await pis[0].events.get("session_shutdown")({}, {});
        await pis[1].events.get("session_shutdown")({}, {});
        assert.equal(daemons.size, 0);
        assert.equal(lockedProfiles.size, 0);
      }, useNativeEnv ? { AGENT_BROWSER_PROFILE: nativeSecret } : {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
