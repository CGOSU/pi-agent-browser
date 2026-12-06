import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentBrowserInstallHint,
  resolveAgentBrowser,
  resolveAgentBrowserPath,
  translateAgentBrowserCommand,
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
  assert.equal(resolveAgentBrowserPath({ env: { PATH: dir } }), executable);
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

test("maps the QR command to an inline screenshot", () => {
  assert.deepEqual(translateAgentBrowserCommand(["qr", "--full"]), ["screenshot", "--full"]);
  assert.deepEqual(translateAgentBrowserCommand(["open", "https://example.com"]), ["open", "https://example.com"]);
});

test("returns a manual installation hint without installing anything", () => {
  assert.match(agentBrowserInstallHint("win32"), /npm install -g agent-browser/);
  assert.match(agentBrowserInstallHint("linux"), /agent-browser install/);
});

const extensionMocks = {
  "@mariozechner/pi-coding-agent":
    'export const DEFAULT_MAX_BYTES = 1000; export const DEFAULT_MAX_LINES = 100; export const formatSize = () => "size"; export const truncateHead = (content) => ({ content, truncated: false, outputLines: 1, totalLines: 1, outputBytes: content.length, totalBytes: content.length });',
  "@mariozechner/pi-tui": 'export function getCapabilities() { return globalThis.__piBrowserTestCapabilities ?? { images: null }; } export class Text { constructor(...args) { this.args = args; } }',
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

test("returns the QR image and its saved path", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-qr-"));
  try {
    await withBrowserEnvironment(root, async () => {
      const screenshotPath = join(root, "qr.png");
      writeFileSync(screenshotPath, "png");
      const agentBrowserExtension = await loadBrowserExtension();
      const pi = createFakePi();
      pi.execResult = { code: 0, stdout: `Screenshot saved to ${screenshotPath}`, stderr: "" };
      agentBrowserExtension(pi);

      const result = await runBrowserTool(pi, "qr");
      assert.ok(result.content[0].text.includes(`Saved: ${screenshotPath}`));
      assert.equal(result.content[1].type, "image");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renders a usable QR fallback when the terminal cannot display images", async (t) => {
  if (!process.features?.typescript) {
    t.skip("Node runtime cannot load TypeScript extensions directly");
    return;
  }

  const agentBrowserExtension = await loadBrowserExtension();
  const pi = createFakePi();
  agentBrowserExtension(pi);
  globalThis.__piBrowserTestCapabilities = { images: null };

  try {
    const rendered = pi.tool.renderResult(
      {
        content: [
          { type: "text", text: "QR code returned inline. Scan the image." },
          { type: "image", data: "cG5n", mimeType: "image/png" },
        ],
        details: { action: "qr", screenshotPath: "qr.png" }
      },
      { expanded: false, isPartial: false },
      { fg: (_color, text) => text },
      { showImages: true },
    );

    assert.match(rendered.args[0], /QR code saved: qr\.png/);
    assert.match(rendered.args[0], /cannot display inline images/);
  } finally {
    delete globalThis.__piBrowserTestCapabilities;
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
      await runBrowserTool(pi, "qr --full");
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
