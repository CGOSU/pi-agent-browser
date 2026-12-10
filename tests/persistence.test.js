import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

function localEnv(root) {
  return process.platform === "win32"
    ? { LOCALAPPDATA: root }
    : { HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root };
}

test("builds separate Windows config and local profile paths", () => {
  const paths = getPersistencePaths({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
  });

  assert.equal(paths.configPath, "C:\\Users\\alice\\AppData\\Local\\pi-agent-browser\\config.json");
  assert.equal(paths.profileRoot, "C:\\Users\\alice\\AppData\\Local\\pi-agent-browser\\profiles");
});

test("builds XDG config and data paths on POSIX", () => {
  const paths = getPersistencePaths({
    platform: "linux",
    env: {
      HOME: "/home/alice",
      XDG_CONFIG_HOME: "/config",
      XDG_DATA_HOME: "/data",
    },
  });

  assert.equal(paths.configPath, "/config/pi-agent-browser/config.json");
  assert.equal(paths.profileRoot, "/data/pi-agent-browser/profiles");
});

test("rejects unsafe profile names", () => {
  for (const name of ["", " ", " Work", "work ", "../work", "work/name", "work\\name", ".", "..", "A", "a_b", "a--b", "a-"]) {
    assert.throws(() => validateProfileName(name), /Profile name must be/);
  }

  assert.equal(validateProfileName("work-1"), "work-1");
});

test("defaults to the named default profile when no config exists", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-default-"));
  const env = localEnv(root);
  try {
    const profilePath = join(root, "pi-agent-browser", "profiles", "default");
    assert.deepEqual(resolveBrowserProfile({ env }), {
      source: "config",
      profileName: "default",
      profilePath,
    });
    assert.deepEqual(getPersistenceStatus({ env }), {
      enabled: true,
      source: "config",
      profileName: "default",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enables and disables a named profile without deleting its data", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-persistence-"));
  const env = localEnv(root);
  try {
    const enabled = enablePersistence("work", { env });
    assert.equal(existsSync(enabled.profilePath), true);
    assert.deepEqual(getPersistenceStatus({ env }), {
      enabled: true,
      source: "config",
      profileName: "work",
    });
    assert.equal(readFileSync(getPersistencePaths({ env }).configPath, "utf8"), '{"profile":"work"}\n');

    writeFileSync(join(enabled.profilePath, "session-marker"), "kept");
    disablePersistence({ env });

    assert.equal(existsSync(join(enabled.profilePath, "session-marker")), true);
    assert.deepEqual(getPersistenceStatus({ env }), {
      enabled: false,
      source: "none",
    });
    assert.deepEqual(readPersistenceConfig({ env }), { profile: undefined });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native AGENT_BROWSER_PROFILE overrides the named profile without leaking its path in status", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-native-profile-"));
  const configuredEnv = localEnv(root);
  const nativePath = join(root, "native-profile");
  try {
    enablePersistence("work", { env: configuredEnv });
    const env = { ...configuredEnv, AGENT_BROWSER_PROFILE: nativePath };

    assert.deepEqual(resolveBrowserProfile({ env }), {
      source: "environment",
      profilePath: nativePath,
    });
    const status = getPersistenceStatus({ env });
    assert.deepEqual(status, { enabled: true, source: "environment" });
    assert.equal(JSON.stringify(status).includes(nativePath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reports a corrupted persistence config instead of silently resetting it", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-corrupt-config-"));
  const env = localEnv(root);
  try {
    const configPath = getPersistencePaths({ env }).configPath;
    const configDir = join(root, "pi-agent-browser");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, '{"profile":"../secret"}');

    assert.throws(
      () => readPersistenceConfig({ env }),
      /Invalid pi-agent-browser persistence config/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detects active Chrome profile locks and ignores stale crash locks across platforms", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-browser-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(isProfileLocked(""), false);
  assert.equal(isProfileLocked(join(root, "missing")), false);

  if (process.platform !== "win32") {
    const liveDir = join(root, "live");
    mkdirSync(liveDir);
    symlinkSync(`${hostname()}-${process.pid}`, join(liveDir, "SingletonLock"));
    assert.equal(existsSync(join(liveDir, "SingletonLock")), false);
    assert.equal(isProfileLocked(liveDir), true);

    const staleDir = join(root, "stale");
    mkdirSync(staleDir);
    symlinkSync(`${hostname()}-999999`, join(staleDir, "SingletonLock"));
    assert.equal(isProfileLocked(staleDir, { isPidAlive: () => false }), false);

    const remoteDir = join(root, "remote");
    mkdirSync(remoteDir);
    symlinkSync("other-host.local-4242", join(remoteDir, "SingletonLock"));
    assert.equal(isProfileLocked(remoteDir, { hostname: "my-host.local" }), false);
    symlinkSync("/tmp/nonexistent-chrome.sock", join(remoteDir, "SingletonSocket"));
    assert.equal(isProfileLocked(remoteDir, { hostname: "my-host.local" }), true);

    const fileLockDir = join(root, "regular-file");
    mkdirSync(fileLockDir);
    writeFileSync(join(fileLockDir, "SingletonLock"), "not-a-symlink");
    assert.equal(isProfileLocked(fileLockDir), true);
  }

  const errWith = (code) => () => { const e = new Error(code); e.code = code; throw e; };
  assert.equal(isProfileLocked("C:\\profiles\\work", { platform: "win32", openFile: errWith("ENOENT") }), false);
  assert.equal(isProfileLocked("C:\\profiles\\work", { platform: "win32", openFile: () => {} }), false);
  assert.equal(isProfileLocked("C:\\profiles\\work", { platform: "win32", openFile: errWith("EBUSY") }), true);
  assert.equal(isProfileLocked("C:\\profiles\\work", { platform: "win32", openFile: errWith("EPERM") }), true);
});
