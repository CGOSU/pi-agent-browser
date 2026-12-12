import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentBrowserInstallHint,
  resolveAgentBrowser,
} from "../extensions/agent-browser-cli.js";
import { getPersistencePaths } from "../extensions/persistence.js";

test("resolves an agent-browser executable from PATH", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-browser-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "agent-browser");
  writeFileSync(executable, "fixture");

  assert.deepEqual(resolveAgentBrowser({ env: { PATH: dir } }), {
    command: executable,
    args: [],
  });
});

test("resolves the target executable behind the Windows npm shim", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-browser-cli win-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shim = join(dir, "agent-browser.cmd");
  const target = join(dir, "node_modules", "agent-browser", "bin", "agent-browser-win32-x64.exe");
  mkdirSync(join(dir, "node_modules", "agent-browser", "bin"), { recursive: true });
  writeFileSync(target, "fixture");
  const env = { PATH: [join(dir, "missing"), dir].join(";") };
  for (const prefix of ["%~dp0", "%~dp0\\"]) {
    writeFileSync(shim, `@echo off\n"${prefix}node_modules\\agent-browser\\bin\\agent-browser-win32-x64.exe" %*\n`);
    assert.deepEqual(resolveAgentBrowser({ platform: "win32", env }), {
      command: target,
      args: [],
    });
  }
});

test("command guards distinguish option values, actions and literal text", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("requires TypeScript support");
  const root = mkdtempSync(join(tmpdir(), "pi-browser-guards-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withBrowserEnvironment(root, async () => {
    const pi = createFakePi();
    extension(pi);
    for (const cmd of ["qr", "qr --full", '--user-agent "two words" QR', "-- qr",
      '--session a batch --bail "open about:blank" "--cdp 9222 qr"']) {
      const result = await runBrowserTool(pi, cmd);
      assert.match(result.content[0].text, /cannot safely crop/i, cmd);
      assert.equal(result.isError, true);
      assert.equal(result.content.length, 1);
    }
    for (const cmd of ["--cdp 9222 close --all", "--session a -- quit --all",
      '--user-agent agent batch "--user-agent test exit"', "--user-agent x quit"]) {
      assert.equal((await runBrowserTool(pi, cmd)).isError, true, cmd);
    }
    assert.equal(pi.calls.length, 0);
    for (const cmd of ['--user-agent close fill @e1 "qr"', 'fill @e1 batch close',
      'batch "fill @e1 qr" "fill @e2 close"', "fill @e1 -- --session close"]) {
      await runBrowserTool(pi, cmd);
    }
    assert.equal(pi.calls.length, 4);
    assert.deepEqual(pi.calls.at(-1).args.slice(-3), ["--", "--session", "close"]);
  }, { AGENT_BROWSER_SESSION: "external" });
});

test("returns a manual installation hint without installing anything", () => {
  assert.match(agentBrowserInstallHint("win32"), /npm install -g agent-browser/);
  assert.match(agentBrowserInstallHint("linux"), /agent-browser install/);
});

const extensionMocks = {
  "@mariozechner/pi-coding-agent":
    'export const DEFAULT_MAX_BYTES = 1000; export const DEFAULT_MAX_LINES = 100; export const formatSize = () => "size"; export const truncateHead = (content) => ({ content, truncated: false, outputLines: 1, totalLines: 1, outputBytes: content.length, totalBytes: content.length });',
  "@mariozechner/pi-tui": 'export class Text { constructor(...args) { this.args = args; } }',
  "@sinclair/typebox": 'export const Type = { Object: () => ({}), String: () => ({}) };',
};
let browserExtensionPromise;

async function loadBrowserExtension() {
  if (!process.features?.typescript) return undefined;
  if (!browserExtensionPromise) {
    const loader = `const mockedSources = ${JSON.stringify(extensionMocks)}; export function resolve(specifier, context, nextResolve) { const source = mockedSources[specifier]; if (source) return { url: \"data:text/javascript,\" + encodeURIComponent(source), shortCircuit: true }; return nextResolve(specifier, context); }`;
    register(`data:text/javascript,${encodeURIComponent(loader)}`, { parentURL: import.meta.url });
    browserExtensionPromise = import(new URL(`../extensions/index.ts?test=${Date.now()}`, import.meta.url).href)
      .then((module) => module.default);
  }
  return browserExtensionPromise;
}

function createFakePi() {
  const calls = [];
  const events = new Map();
  const pi = {
    calls,
    events,
    tool: undefined,
    execResult: { code: 0, stdout: "ok", stderr: "" },
    registerTool(tool) {
      this.tool = tool;
    },
    on(event, handler) {
      events.set(event, handler);
    },
    exec(command, args, options) {
      calls.push({ command, args, options });
      return Promise.resolve(this.execResult);
    },
  };
  return pi;
}

async function runBrowserTool(pi, command) {
  return pi.tool.execute("test-call", { command }, undefined, undefined, undefined);
}

function ownedSessionArgs(call, profilePath) {
  const name = call.args[call.args.indexOf("--session") + 1];
  assert.match(name, /^pi-.+/);
  return [...(profilePath ? ["--profile", profilePath] : []), "--session", name];
}

async function withBrowserEnvironment(root, callback, extra = {}) {
  const keys = [
    "PATH",
    "LOCALAPPDATA",
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "AGENT_BROWSER_PROFILE",
    "AGENT_BROWSER_SESSION",
    "AGENT_BROWSER_NAMESPACE",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const executableName = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
  writeFileSync(join(root, executableName), "fixture");

  process.env.PATH = root;
  if (process.platform === "win32") {
    process.env.LOCALAPPDATA = root;
    delete process.env.HOME;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.HOME = root;
    process.env.XDG_CONFIG_HOME = join(root, "config");
    process.env.XDG_DATA_HOME = join(root, "data");
    delete process.env.LOCALAPPDATA;
  }
  for (const key of ["AGENT_BROWSER_PROFILE", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_NAMESPACE"]) {
    if (extra[key] === undefined) delete process.env[key];
    else process.env[key] = extra[key];
  }

  try {
    return await callback();
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("reports missing CLI visibly and permits retry after installation", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-missing-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const executable = join(root, process.platform === "win32" ? "agent-browser.exe" : "agent-browser");
      rmSync(executable);
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      agentBrowserExtension(pi);
      const notifications = [];
      const ctx = { hasUI: true, ui: { notify: (message, level) => notifications.push({ message, level }) } };

      const result = await pi.tool.execute("missing", { command: "open https://example.com" }, undefined, undefined, ctx);
      assert.equal(result.isError, true);
      assert.equal(result.details.code, "agent-browser-not-found");
      assert.match(result.content[0].text, /not found in PATH/);
      assert.match(result.content[0].text, /npm install -g agent-browser && agent-browser install/);
      assert.deepEqual(notifications, [{ message: result.content[0].text, level: "error" }]);
      const rendered = pi.tool.renderResult(result, { expanded: false }, { fg: (_color, text) => text });
      assert.equal(rendered.args[0], result.content[0].text);

      const headless = await pi.tool.execute("headless", { command: "snapshot -i" }, undefined, undefined, { hasUI: false });
      assert.equal(headless.isError, true);
      assert.equal(headless.details.code, "agent-browser-not-found");
      assert.equal(pi.calls.length, 0);

      writeFileSync(executable, "fixture");
      const retried = await runBrowserTool(pi, "open https://example.com");
      assert.equal(retried.isError, undefined);
      assert.equal(retried.content[0].text, "ok");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renders screenshot paths and read failures", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-image-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const screenshotPath = join(root, "shot.png");
      writeFileSync(screenshotPath, "png");
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      pi.execResult = { code: 0, stdout: `Screenshot saved to ${screenshotPath}`, stderr: "" };
      agentBrowserExtension(pi);

      const render = result => pi.tool.renderResult(result, {}, { fg: (_, text) => text }).args[0];
      const result = await runBrowserTool(pi, "screenshot");
      assert.ok(render(result).includes(screenshotPath));
      assert.equal(result.content[1].type, "image");
      rmSync(screenshotPath);
      const missing = await runBrowserTool(pi, "screenshot");
      assert.match(render(missing), /could not read file/);
      assert.equal(missing.content.length, 1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uses the default profile when persistence has not been configured", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-default-routing-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      agentBrowserExtension(pi);
      const profilePath = join(getPersistencePaths().profileRoot, "default");

      await runBrowserTool(pi, "open https://example.com");
      assert.deepEqual(pi.calls[0].args, [...ownedSessionArgs(pi.calls[0], profilePath), "open", "https://example.com"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("routes browser commands and shutdown through one named profile", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-routing-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      agentBrowserExtension(pi);
      const paths = getPersistencePaths();
      const profilePath = join(paths.profileRoot, "work");

      const enabled = await runBrowserTool(pi, "persist on work");
      assert.equal(enabled.isError, undefined);
      await pi.events.get("session_shutdown")({}, {});
      assert.equal(pi.calls.length, 0);

      await runBrowserTool(pi, "open https://example.com");
      await runBrowserTool(pi, "screenshot --full");
      const session = ownedSessionArgs(pi.calls[0], profilePath);
      assert.deepEqual(pi.calls[0].args, [...session, "open", "https://example.com"]);
      assert.deepEqual(pi.calls[1].args, [...session, "screenshot", "--full"]);

      const override = await runBrowserTool(pi, "--profile other open https://example.com");
      assert.equal(override.isError, true);
      assert.equal(pi.calls.length, 2);

      await pi.events.get("session_shutdown")({}, {});
      assert.deepEqual(pi.calls[2].args, [...session, "close"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applies profile changes after close and leaves native profile overrides untouched", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-switching-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      agentBrowserExtension(pi);
      const paths = getPersistencePaths();
      const workPath = join(paths.profileRoot, "work");
      const socialPath = join(paths.profileRoot, "social");

      await runBrowserTool(pi, "persist on work");
      await runBrowserTool(pi, "open https://example.com");
      await runBrowserTool(pi, "persist on social");
      await runBrowserTool(pi, "screenshot");
      assert.equal(pi.calls[1].args[1], workPath);

      await runBrowserTool(pi, "close");
      await runBrowserTool(pi, "open https://example.com");
      assert.deepEqual(pi.calls[3].args, [...ownedSessionArgs(pi.calls[3], socialPath), "open", "https://example.com"]);
      await runBrowserTool(pi, "close");
      await runBrowserTool(pi, "persist off");
      await runBrowserTool(pi, "open https://example.com");
      assert.deepEqual(pi.calls[5].args, [...ownedSessionArgs(pi.calls[5]), "open", "https://example.com"]);

      const nativePath = join(root, "native-profile");
      await withBrowserEnvironment(root, async () => {
        const nativePi = createFakePi();
        agentBrowserExtension(nativePi);
        const status = await runBrowserTool(nativePi, "persist status");
        assert.equal(status.content[0].text.includes(nativePath), false);
        await runBrowserTool(nativePi, "open https://example.com");
        assert.deepEqual(nativePi.calls[0].args, [...ownedSessionArgs(nativePi.calls[0], nativePath), "open", "https://example.com"]);
      }, { AGENT_BROWSER_PROFILE: nativePath });

    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function withBrowserSessions(t, callback, extra) {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("Node runtime cannot load TypeScript extensions directly");
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-sessions-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const pi = createFakePi();
      extension(pi);
      await callback(pi, extension);
    }, extra);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("URL reads clean up only their own CLI daemon without claiming a profile or alias", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    const url = "https://example.test/docs";
    const alias = "--namespace docs --session preview";
    for (const command of [`read ${url}`, `read --timeout 3000 --filter topic ${url} --outline`, "read example.test/docs --llms index"]) {
      const result = await runBrowserTool(pi, `${alias} ${command}`);
      assert.equal(result.details.action, "read");
      assert.equal(result.details.profileFallback, undefined);
      const [read, close] = pi.calls.splice(0);
      const route = ["--namespace", "docs", ...ownedSessionArgs(read)];
      assert.deepEqual(read.args, [...route, ...command.split(" ")]);
      assert.deepEqual(close.args, [...route, "close"]);
      assert.equal((await runBrowserTool(pi, `${alias} keep`)).isError, true);
    }
    await runBrowserTool(pi, `${alias} open about:blank`);
    const route = pi.calls[0].args.slice(0, -2);
    assert.ok(route.includes("--profile"));
    await runBrowserTool(pi, `${alias} read ${url}`);
    assert.notEqual(pi.calls[1].args.at(-3), route.at(-1));
    assert.deepEqual(pi.calls[2].args, [...pi.calls[1].args.slice(0, -2), "close"]);
    for (const command of ["read", `read --filter ${url}`, "read --llms full --timeout 5000", "read --outline", `batch --bail 'read ${url}'`]) {
      await runBrowserTool(pi, `${alias} ${command}`);
      assert.deepEqual(pi.calls.at(-1).args.slice(0, route.length), route);
    }
    await pi.events.get("agent_settled")({}, {});
    assert.deepEqual(pi.calls.at(-1).args, [...route, "close"]);
  });
});

test("failed URL reads never replay, borrow an external session or inherit native profile", { skip: process.platform === "win32" }, async (t) => {
  await withBrowserSessions(t, async (pi) => {
    const command = "read https://example.test";
    assert.equal((await runBrowserTool(pi, `--profile forbidden ${command}`)).details.error, "profile-override");
    const exec = pi.exec.bind(pi);
    pi.exec = (...args) => {
      pi.execResult = pi.calls.length ? { code: 0, stdout: "", stderr: "" }
        : { code: 1, stdout: "", stderr: "Auto-launch failed: Chrome exited early (exit code: 21)" };
      return exec(...args);
    };
    const result = await runBrowserTool(pi, command);
    assert.equal(result.isError, true);
    assert.equal(result.details.profileFallback, undefined);
    await pi.events.get("session_shutdown")({}, {});
    assert.equal(pi.calls.length, 2);
    for (const call of pi.calls) {
      assert.equal(call.command, "/usr/bin/env");
      assert.deepEqual(call.args.slice(0, 2), ["-u", "AGENT_BROWSER_PROFILE"]);
      assert.ok(!call.args.includes("external") && !call.args.includes("--profile"));
    }
    assert.deepEqual(pi.calls[1].args, [...pi.calls[0].args.slice(0, -2), "close"]);
    assert.equal(process.env.AGENT_BROWSER_PROFILE, "native");
  }, { AGENT_BROWSER_PROFILE: "native", AGENT_BROWSER_SESSION: "external" });
});

test("interrupted URL reads retry failed daemon cleanup without exposing a keepable session", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    const controller = new AbortController();
    const warnings = [];
    const ctx = { hasUI: true, ui: { notify: message => warnings.push(message) } };
    pi.execResult = { code: 1, killed: true, stdout: "", stderr: "" };
    const result = await pi.tool.execute("probe", { command: "read https://example.test" }, controller.signal, undefined, ctx);
    assert.equal(result.details.error, "interrupted");
    assert.equal(pi.calls[0].options.signal, controller.signal);
    assert.equal(pi.calls[1].options.signal, undefined);
    assert.equal(warnings.length, 1);
    assert.equal((await runBrowserTool(pi, "keep")).isError, true);
    pi.execResult = { code: 0, stdout: "", stderr: "" };
    await pi.events.get("agent_settled")({}, ctx);
    await pi.events.get("session_shutdown")({}, ctx);
    const close = [...pi.calls[0].args.slice(0, -2), "close"];
    assert.deepEqual(pi.calls.slice(1).map(call => call.args), [close, close]);
  });
});

test("isolates named sessions across Pi instances and closes each with its original profile", async (t) => {
  await withBrowserSessions(t, async (pi, extension) => {
    const { profileRoot } = getPersistencePaths();
    await runBrowserTool(pi, "--session preview open about:blank");
    await runBrowserTool(pi, "persist on work");
    await runBrowserTool(pi, "open about:blank");
    await runBrowserTool(pi, "--session=preview snapshot -i");
    const preview = ownedSessionArgs(pi.calls[0], join(profileRoot, "default"));
    const work = ownedSessionArgs(pi.calls[1], join(profileRoot, "work"));
    assert.notEqual(preview.at(-1), work.at(-1));
    assert.deepEqual(pi.calls[0].args, [...preview, "open", "about:blank"]);
    assert.deepEqual(pi.calls[1].args, [...work, "open", "about:blank"]);
    assert.deepEqual(pi.calls[2].args, [...preview, "snapshot", "-i"]);

    const other = createFakePi();
    extension(other);
    await runBrowserTool(other, "persist off");
    await runBrowserTool(other, "--session preview open about:blank");
    assert.notEqual(ownedSessionArgs(other.calls[0]).at(-1), preview.at(-1));

    await pi.events.get("agent_settled")({}, {});
    assert.deepEqual(new Set(pi.calls.slice(3).map(call => call.args)), new Set([
      [...preview, "close"], [...work, "close"],
    ]));
    await pi.events.get("session_shutdown")({}, {});
    assert.equal(pi.calls.length, 5);
    assert.equal(other.calls.length, 1);
  });
});

test("leaves borrowed and kept sessions open and rejects close --all", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    await runBrowserTool(pi, "persist off");
    await runBrowserTool(pi, "snapshot -i");
    assert.deepEqual(pi.calls[0].args, ["--session", "external", "snapshot", "-i"]);
    await runBrowserTool(pi, "--session preview open about:blank");
    const preview = ownedSessionArgs(pi.calls[1]);
    const keep = await runBrowserTool(pi, "--session preview keep");
    assert.equal(keep.isError, undefined);
    assert.ok(keep.content[0].text.includes(preview.at(-1)));
    assert.equal((await runBrowserTool(pi, "--session preview close --all")).isError, true);
    assert.equal((await runBrowserTool(pi, "--json quit --all")).isError, true);
    assert.equal((await runBrowserTool(pi, 'batch "snapshot" "exit --all"')).isError, true);
    assert.equal((await runBrowserTool(pi, "close")).isError, true);

    await pi.events.get("agent_settled")({}, {});
    await pi.events.get("session_shutdown")({}, {});
    assert.equal(pi.calls.length, 2);
  }, { AGENT_BROWSER_SESSION: "external" });
});

test("explicit close releases a kept session without retaining later browsers", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    await runBrowserTool(pi, "persist off");
    await runBrowserTool(pi, "open about:blank");
    const kept = ownedSessionArgs(pi.calls[0]);
    await runBrowserTool(pi, "keep");
    await pi.events.get("agent_settled")({}, {});
    assert.equal(pi.calls.length, 1);
    await runBrowserTool(pi, "close");
    assert.deepEqual(pi.calls[1].args, [...kept, "close"]);
    await runBrowserTool(pi, "open about:blank");
    const next = ownedSessionArgs(pi.calls[2]);
    await pi.events.get("agent_settled")({}, {});
    assert.deepEqual(pi.calls[3].args, [...next, "close"]);
  });
});

test("keeps namespace routing through cleanup and rejects ambiguous session options", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    await runBrowserTool(pi, "persist off");
    assert.equal((await runBrowserTool(pi, "--session a open about:blank --session b")).isError, true);
    assert.equal((await runBrowserTool(pi, "keep")).isError, true);
    await runBrowserTool(pi, "session list");
    await pi.events.get("agent_settled")({}, {});
    assert.equal(pi.calls.length, 1);
    await runBrowserTool(pi, "open about:blank --namespace staging --session preview");
    const route = ["--namespace", "staging", ...ownedSessionArgs(pi.calls[1])];
    await runBrowserTool(pi, "--namespace staging --session preview close --help");
    await pi.events.get("session_shutdown")({}, {});
    assert.deepEqual(pi.calls[3].args, [...route, "close"]);
  });
});

test("cleans up an interrupted command and retries failed closes during shutdown", async (t) => {
  await withBrowserSessions(t, async (pi) => {
    await runBrowserTool(pi, "persist off");
    pi.execResult = { code: 0, stdout: "", stderr: "", killed: true };
    assert.equal((await runBrowserTool(pi, "open about:blank")).isError, true);
    pi.execResult = { code: 1, stdout: "", stderr: "close failed" };
    const close = [...ownedSessionArgs(pi.calls[0]), "close"];
    assert.equal((await runBrowserTool(pi, "close")).isError, true);
    const warnings = [];
    await pi.events.get("agent_settled")({}, { hasUI: true, ui: { notify: (message) => warnings.push(message) } });
    assert.ok(warnings[0].includes(close[1]));
    pi.execResult = { code: 0, stdout: "ok", stderr: "" };
    await pi.events.get("session_shutdown")({}, {});
    assert.deepEqual(pi.calls.slice(1).map(call => call.args), [close, close, close]);
  });
});

test("falls back to an isolated temporary profile when the persistent profile is already locked", async (t) => {
  await withBrowserSessions(t, async (pi, extension) => {
    const { profileRoot } = getPersistencePaths();
    const financePath = join(profileRoot, "finance-order-lookup");
    await runBrowserTool(pi, "persist on finance-order-lookup");

    const notes = [];
    const ctx = { hasUI: true, ui: { notify: (message, level) => notes.push({ message, level }) } };

    // First session claims the persistent profile
    const first = await pi.tool.execute("c1", { command: "open http://127.0.0.1:15173/finance" }, undefined, undefined, ctx);
    assert.equal(first.isError, undefined);
    assert.equal(first.details.profileFallback, undefined);
    const s1 = ownedSessionArgs(pi.calls[0], financePath);
    assert.deepEqual(pi.calls[0].args, [...s1, "open", "http://127.0.0.1:15173/finance"]);
    assert.equal(notes.length, 0);

    // Concurrent --session alias automatically falls back instead of crashing on SingletonLock
    const second = await pi.tool.execute("c2", { command: "--session order-action-audit-trace open http://127.0.0.1:15173" }, undefined, undefined, ctx);
    assert.equal(second.isError, undefined);
    assert.equal(second.details.profileFallback, true);
    assert.match(second.content[0].text, /finance-order-lookup.*temporary isolated profile/);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].level, "warning");
    const s2 = ownedSessionArgs(pi.calls[1]);
    assert.equal(pi.calls[1].args.includes("--profile"), false);
    assert.deepEqual(pi.calls[1].args, [...s2, "open", "http://127.0.0.1:15173"]);

    // Subsequent commands on the fallback session stay ephemeral without repeating warnings, and still forbid --profile overrides
    const snap = await pi.tool.execute("c3", { command: "--session order-action-audit-trace snapshot -i" }, undefined, undefined, ctx);
    assert.equal(snap.isError, undefined);
    assert.equal(snap.details.profileFallback, undefined);
    assert.doesNotMatch(snap.content[0].text, /temporary isolated profile/);
    assert.equal(notes.length, 1);
    assert.deepEqual(pi.calls[2].args, [...s2, "snapshot", "-i"]);

    const override = await runBrowserTool(pi, "--session order-action-audit-trace --profile custom snapshot -i");
    assert.equal(override.isError, true);
    assert.equal(override.details.error, "profile-override");

    // OS-level SingletonLock from another live process also triggers safe fallback without leaking AGENT_BROWSER_PROFILE path
    if (process.platform !== "win32") {
      const nativeDir = mkdtempSync(join(tmpdir(), "pi-native-locked-"));
      t.after(() => rmSync(nativeDir, { recursive: true, force: true }));
      symlinkSync(`${hostname()}-${process.pid}`, join(nativeDir, "SingletonLock"));
      await withBrowserEnvironment(nativeDir, async () => {
        const otherPi = createFakePi();
        extension(otherPi);
        const otherNotes = [];
        const res = await otherPi.tool.execute(
          "ext-lock",
          { command: "--session audit open http://127.0.0.1:15173" },
          undefined,
          undefined,
          { hasUI: true, ui: { notify: (m) => otherNotes.push(m) } },
        );
        assert.equal(res.isError, undefined);
        assert.equal(res.details.profileFallback, true);
        assert.equal(otherPi.calls[0].args.includes("--profile"), false);
        assert.equal(res.content[0].text.includes(nativeDir), false);
        assert.equal(otherNotes[0].includes(nativeDir), false);
        otherPi.execResult = { code: 1, stdout: "", stderr: "✗ Command 2: failed" };
        const failed = await runBrowserTool(otherPi, "--session failed batch --bail 'get title' 'bad'");
        assert.equal(failed.isError, true);
        assert.equal(failed.details.profileFallback, true);
        assert.match(failed.content[0].text, /Command 2: failed.*temporary isolated/s);
        assert(!JSON.stringify(failed).includes(nativeDir));
        assert.equal(process.env.AGENT_BROWSER_PROFILE, nativeDir);
      }, { AGENT_BROWSER_PROFILE: nativeDir });
    }

    // Once the first session closes, a new session can use the persistent profile again
    await runBrowserTool(pi, "close");
    await runBrowserTool(pi, "--session next-task open http://127.0.0.1:15173/next");
    const s3 = ownedSessionArgs(pi.calls[4], financePath);
    assert.deepEqual(pi.calls[4].args, [...s3, "open", "http://127.0.0.1:15173/next"]);
  });
});

test("a native profile lock never redirects or cleans up an external session", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("requires TypeScript support");
  const root = mkdtempSync(join(tmpdir(), "pi-browser-external-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withBrowserEnvironment(root, async () => {
    const pi = createFakePi();
    extension(pi);
    pi.execResult = { code: 1, stdout: "", stderr: "✗ Auto-launch failed: Chrome exited early (exit code: 21)" };
    const result = await runBrowserTool(pi, "snapshot");
    assert.equal(result.isError, true);
    assert.equal(result.details.profileFallback, undefined);
    await pi.events.get("agent_settled")({}, {});
    await pi.events.get("session_shutdown")({}, {});
    assert.deepEqual(pi.calls.map(c => c.args), [["--profile", root, "--session", "external", "snapshot"]]);
  }, { AGENT_BROWSER_PROFILE: root, AGENT_BROWSER_SESSION: "external" });
});

test("batch feedback trusts structured results only and avoids argument copies", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("requires TypeScript support");
  const root = mkdtempSync(join(tmpdir(), "pi-browser-feedback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withBrowserEnvironment(root, async () => {
    const pi = createFakePi();
    extension(pi);
    const command = 'batch --bail "fill @e1 SECRET" "wait #missing"';
    const stdout = JSON.stringify([
      { command: ["fill", "@e1", "SECRET"], success: true, result: { text: "page" } },
      { command: ["wait", "#missing"], success: false, error: "Wait timed out after 900ms" },
    ]);
    for (const [extra, error] of [
      [{}, "timeout"], [{ killed: true }, "interrupted"], [{ truncated: true }, "output-limit"],
      [{ stdout: "✓ SECRET", stderr: "✗ Command 2: Unknown command: SECRET" }, "cli"],
      [{ stdout: "bad SECRET", aborted: true }, "cancelled"],
      [{ stdout: '[{"command":["fill","SECRET"]' }, "cli"],
    ]) {
      pi.execResult = { code: 1, stdout, stderr: "", ...extra };
      const result = await pi.tool.execute("id", { command }, extra.aborted ? AbortSignal.abort() : undefined);
      assert.equal(result.isError, true);
      assert.equal(result.details.error, error);
      assert.equal(result.details.exitCode, 1);
      assert.doesNotMatch(JSON.stringify(result), /SECRET/);
      if (error === "timeout") {
        assert.equal(result.details.failedStep, 2);
        assert.equal(result.details.completed, 1);
        assert.match(result.content[0].text, /Wait timed out.*page/s);
      } else {
        assert.equal(result.details.completed, undefined);
        assert.match(result.content[0].text, /unknown/i);
      }
    }
    for (const cmd of ["fill @e1 SECRET", "open https://example.invalid/SECRET"]) {
      pi.execResult = { code: 1, stdout: "", stderr: "Invalid argument: " + cmd };
      assert.doesNotMatch(JSON.stringify(await runBrowserTool(pi, cmd)), /SECRET/);
    }
    pi.execResult = { code: 0, stdout: "page", stderr: "" };
    assert.equal((await runBrowserTool(pi, command)).details.command, undefined);
    const theme = { fg: (_, text) => text, bold: text => text };
    assert.equal(pi.tool.renderCall({ command }, theme).args[0], "browser batch");
    pi.execResult.stdout = JSON.stringify([
      { command: ["open", "https://example.invalid/SECRET"], success: true, result: { title: "Home", url: "https://example.invalid/SECRET" } },
      { command: ["snapshot"], success: true, result: { snapshot: "Page content" } },
    ]);
    const success = await runBrowserTool(pi, 'batch --bail "open https://example.invalid/SECRET" "snapshot"');
    assert.equal(success.content[0].text, "Home\nPage content");
    assert.doesNotMatch(JSON.stringify(success), /SECRET/);
  });
});

test("partial batch output and ambiguous failures never trigger a replay or lose the session", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("requires TypeScript support");
  const root = mkdtempSync(join(tmpdir(), "pi-browser-replay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withBrowserEnvironment(root, async () => {
    const launch = "✗ Auto-launch failed: Chrome exited early (exit code: 21)";
    for (const failure of [
      { stdout: "✓ SingletonLock", stderr: "✗ Command 3: Unknown command" },
      { stdout: "✓ submitted", stderr: launch },
      { stdout: JSON.stringify([
        { command: ["open", "about:blank"], success: true, result: {} },
        { command: ["get", "title"], success: false, result: null, error: launch },
      ]), stderr: "" },
      { stderr: "✗ Command 2: Auto-launch failed: ProcessSingleton" },
      { stderr: "exit code: 21" },
      { stderr: launch, killed: true },
      { stderr: launch, aborted: true },
    ]) {
      const pi = createFakePi();
      extension(pi);
      pi.execResult = { code: 1, stdout: "", ...failure };
      const signal = failure.aborted ? AbortSignal.abort() : undefined;
      const result = await pi.tool.execute("id", { command: 'batch --bail "open about:blank" "get title" "invalid"' }, signal);
      assert.equal(result.isError, true);
      assert.equal(pi.calls.length, 1);
      pi.execResult = { code: 0, stdout: "ok", stderr: "" };
      await runBrowserTool(pi, "close");
      assert.deepEqual(pi.calls[1].args, [...pi.calls[0].args.slice(0, -6), "close"]);
    }
  });
});

test("failed launch cleanup retains the original CLI identity across alias reuse", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("requires TypeScript support");
  const root = mkdtempSync(join(tmpdir(), "pi-browser-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await withBrowserEnvironment(root, async () => {
    for (const mode of ["nonzero", "killed", "throw", "batch"]) {
      const pi = createFakePi();
      extension(pi);
      const warnings = [];
      const ctx = { hasUI: true, ui: { notify: (msg) => warnings.push(msg) } };
      const command = mode === "batch" ? '--namespace test --session a batch --bail "open about:blank"'
        : "--namespace test --session a open about:blank";
      const tail = mode === "batch" ? 4 : 2;
      pi.exec = async (_, args) => {
        pi.calls.push(args);
        if (pi.calls.length === 1 && mode === "batch") return { code: 1, stderr: "", stdout: JSON.stringify([
          { command: ["open", "about:blank"], success: false, result: null, error: "Auto-launch failed: Chrome exited early (exit code: 21)" },
        ]) };
        if (pi.calls.length === 1) return { code: 1, stdout: "", stderr: "✗ Auto-launch failed: " +
          (mode === "throw" ? "missing browser" : "Chrome exited early (exit code: 21)") };
        if (pi.calls.length === 2) {
          if (mode === "throw") throw new Error("close failed");
          return mode === "killed" ? { code: 0, killed: true } : { code: 1 };
        }
        return { code: 0, stdout: "ok", stderr: "" };
      };
      const result = await pi.tool.execute("id", { command }, undefined, undefined, ctx);
      if (mode === "throw") {
        assert.equal(result.isError, true);
        await runBrowserTool(pi, command);
      } else assert.equal(result.details.profileFallback, true);
      await runBrowserTool(pi, "--namespace test --session a keep");
      await pi.events.get("agent_settled")({}, ctx);
      assert.deepEqual(pi.calls[3], [...pi.calls[0].slice(0, -tail), "close"]);
      assert.ok(warnings.some((msg) => msg.includes(pi.calls[0].at(-tail - 1))));
      await runBrowserTool(pi, "--namespace test --session a close");
      assert.deepEqual(pi.calls[4], [...pi.calls[2].slice(0, -tail), "close"]);
      await pi.events.get("session_shutdown")({}, ctx);
      assert.equal(pi.calls.length, 5);
    }
  });
});

test("recovers from TOCTOU SingletonLock launch races and cleans up failed auto-launch daemons", async (t) => {
  const extension = await loadBrowserExtension();
  if (!extension) return t.skip("Node runtime cannot load TypeScript extensions directly");
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await withBrowserEnvironment(root, async () => {
    const { profileRoot } = getPersistencePaths();
    const defaultProfile = join(profileRoot, "default");
    const calls = [];
    let mode = "race-once";
    const pi = {
      calls,
      events: new Map(),
      tool: undefined,
      registerTool(tool) { this.tool = tool; },
      on(event, handler) { this.events.set(event, handler); },
      exec(command, args, options) {
        calls.push({ command, args, options });
        if (mode === "race-once" && args.includes("--profile") && args.includes("open")) {
          mode = "ok";
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "✗ Auto-launch failed: Chrome exited early (exit code: 21) without writing DevToolsActivePort\nSingletonLock: File exists (17)",
          });
        }
        if (mode === "fatal-launch" && args.includes("open")) {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "✗ Auto-launch failed: Chrome binary missing shared library",
          });
        }
        return Promise.resolve({ code: 0, stdout: "opened", stderr: "" });
      },
    };
    extension(pi);

    const raced = await runBrowserTool(pi, "--session race open http://127.0.0.1:15173");
    assert.equal(raced.isError, undefined);
    assert.equal(raced.details.profileFallback, true);
    assert.equal(calls.length, 3);
    const failedSession = ownedSessionArgs(calls[0], defaultProfile);
    assert.deepEqual(calls[0].args, [...failedSession, "open", "http://127.0.0.1:15173"]);
    assert.deepEqual(calls[1].args, [...failedSession, "close"]);
    const recoveredSession = ownedSessionArgs(calls[2]);
    assert.notEqual(recoveredSession.at(-1), failedSession.at(-1));
    assert.equal(calls[2].args.includes("--profile"), false);
    assert.deepEqual(calls[2].args, [...recoveredSession, "open", "http://127.0.0.1:15173"]);

    await runBrowserTool(pi, "--session race close");
    assert.deepEqual(calls[3].args, [...recoveredSession, "close"]);

    // Non-lock Auto-launch failure closes the empty daemon immediately and drops the dead session entry
    mode = "fatal-launch";
    const fatal = await runBrowserTool(pi, "--session broken open http://127.0.0.1:15173");
    assert.equal(fatal.isError, true);
    const brokenSession = ownedSessionArgs(calls[4], defaultProfile);
    assert.deepEqual(calls[5].args, [...brokenSession, "close"]);
    await pi.events.get("agent_settled")({}, {});
    assert.equal(calls.length, 6);
  });
});
