// Run in a disposable POSIX Pi RPC process with TEST_CHROME set to the local executable.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import register from "../extensions/index.ts";

export default function (pi) {
  let browser, settle;
  register({
    on(event, handler) {
      if (event === "agent_settled") settle = handler;
      pi.on(event, handler);
    },
    exec: (...args) => pi.exec(...args),
    registerTool(tool) { browser = tool; pi.registerTool(tool); },
  });
  pi.on("session_start", async (_, ctx) => {
    assert(process.env.TEST_CHROME && existsSync(process.env.TEST_CHROME), "Set TEST_CHROME to a local Chrome executable");
    const root = mkdtempSync("/tmp/pi-read-");
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AGENT_BROWSER_")) delete process.env[key];
    }
    const marker = join(root, "launches"), executable = join(root, "chrome");
    writeFileSync(executable, '#!/bin/sh\necho launch >> "$HOME/launches"\nexec "$TEST_CHROME" "$@"\n', { mode: 0o700 });
    Object.assign(process.env, { HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root,
      AGENT_BROWSER_SOCKET_DIR: root, AGENT_BROWSER_PROFILE: join(root, "profile"), AGENT_BROWSER_EXECUTABLE_PATH: executable });
    const server = createServer((req, res) => {
      if (req.url === "/failure") {
        res.writeHead(503).end("unavailable");
      } else if (req.url === "/identity") {
        res.setHeader("Content-Type", "text/plain");
        res.end(req.headers.cookie?.includes("demo=active") ? "signed in" : "guest");
      } else if (req.url === "/page") {
        res.setHeader("Set-Cookie", "demo=active; Path=/; HttpOnly");
        res.setHeader("Content-Type", "text/html");
        const buttons = Array.from({ length: 60 }, (_, i) => `<button>Item ${i}</button>`).join("");
        res.end(`<main>original</main><script>document.querySelector("main").textContent="rendered marker"</script>
          ${buttons}<section id="actions"><button onclick="this.textContent='Saved'">Save</button></section>`);
      } else {
        res.setHeader("Content-Type", "text/markdown");
        res.end("# Local docs\n\n## Example\n\nHTTP marker\n");
      }
    });
    const run = async (command) => {
      const result = await browser.execute("probe", { command }, undefined, undefined, ctx);
      const text = result.content[0].text;
      assert(!result.isError, text);
      return text;
    };
    const sessions = async () => {
      const list = await pi.exec("agent-browser", ["session", "list", "--json"]);
      assert.equal(list.code, 0, list.stderr);
      return JSON.parse(list.stdout).data.sessions;
    };
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      assert.deepEqual(await sessions(), []);
      const start = performance.now();
      assert.match(await run(`read ${origin}/docs`), /HTTP marker/);
      console.log("HTTP read ms", Math.round(performance.now() - start));
      assert.match(await run(`read --outline ${origin}/docs --filter Example`), /Example/);
      const failure = await browser.execute("probe", { command: `read ${origin}/failure --raw` }, undefined, undefined, ctx);
      assert.equal(failure.isError, true, failure.content[0].text);
      assert.deepEqual(await sessions(), []);
      assert(!existsSync(marker) && !existsSync(process.env.AGENT_BROWSER_PROFILE));
      console.log("HTTP text and filtered outline: no Chrome launch, profile or remaining daemon");
      const cold = performance.now();
      await run(`open ${origin}/docs`);
      assert.match(await run("read"), /HTTP marker/);
      console.log("Cold open + read ms", Math.round(performance.now() - cold));
      await run(`open ${origin}/page`);
      assert.match(await run("read"), /rendered marker/);
      const active = await sessions();
      assert.equal(active.length, 1);
      assert.match(await run(`read ${origin}/docs`), /HTTP marker/);
      assert.deepEqual(await sessions(), active);
      assert.match(await run("read"), /rendered marker/);
      const snapshot = "snapshot -i --delta";
      const initial = await run(snapshot);
      assert.match(initial, /Item 59/);
      const unchanged = await run(snapshot);
      assert.match(unchanged, /unchanged/);
      await run("click #actions>button");
      const changed = await run(snapshot);
      assert.match(changed, /Saved/);
      assert.doesNotMatch(changed, /Item 59/);
      const full = await run(`${snapshot} --full`);
      assert.match(full, /Item 59/);
      assert.match(full, /Saved/);
      const scoped = await run("snapshot -i -s #actions");
      assert.match(scoped, /Saved/);
      assert.doesNotMatch(scoped, /Item 59/);
      console.log("Snapshot bytes (initial, unchanged, changed, full, scoped)",
        [initial, unchanged, changed, full, scoped].map(value => Buffer.byteLength(value)), unchanged, changed);
      assert.equal(readFileSync(marker, "utf8"), "launch\n");
      console.log("Rendered DOM preserved across HTTP read; one Chrome launch");
      const shot = await browser.execute("probe", { command: `screenshot ${root}/page.png` }, undefined, undefined, ctx);
      assert.equal(shot.content[1]?.type, "image", shot.content[0].text);
      if (process.env.TEST_SCREENSHOT) {
        writeFileSync(process.env.TEST_SCREENSHOT, Buffer.from(shot.content[1].data, "base64"), { flag: "wx" });
      }
      assert.match(await run(`read ${origin}/identity --raw`), /guest/);
      await Promise.all([run(`open ${origin}/identity`), run(`--session second open ${origin}/identity`)]);
      assert.match(await run("get text body"), /signed in/);
      assert.match(await run("--session second get text body"), /guest/);
      assert.equal((await sessions()).length, 2);
      console.log("Synthetic login isolated across concurrent sessions and HTTP reads");
    } catch (error) {
      process.exitCode = 1;
      console.error(error);
    } finally {
      server.close();
      try {
        await settle({}, ctx);
        assert.deepEqual(await sessions(), []);
        rmSync(root, { recursive: true });
        console.log("Closed browser, no sessions remain");
      } catch (error) {
        process.exitCode = 1;
        console.error(error);
      }
      ctx.shutdown();
    }
  });
}
