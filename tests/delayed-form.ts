// Run only in a disposable Pi RPC process (see README).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register from "../extensions/index.ts";

export default function (pi) {
  let browser;
  register({
    on: (...args) => pi.on(...args),
    exec: (...args) => pi.exec(...args),
    registerTool(tool) { browser = tool; pi.registerTool(tool); },
  });
  pi.on("session_start", async (_, ctx) => {
    const root = mkdtempSync(join(tmpdir(), "pi-form-"));
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AGENT_BROWSER_")) delete process.env[key];
    }
    Object.assign(process.env, { XDG_CONFIG_HOME: root, XDG_DATA_HOME: root,
      AGENT_BROWSER_PROFILE: join(root, "profile"), AGENT_BROWSER_DEFAULT_TIMEOUT: "2400" });
    const submissions = new Map<string, number>();
    const server = createServer((req, res) => {
      const path = req.url!;
      if (req.method === "POST") {
        submissions.set(path, (submissions.get(path) ?? 0) + 1);
        setTimeout(() => res.end(`receipt:${path}`), path.endsWith("slow") ? 1200 : 100);
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<form><button>Save</button></form><div id="result">old</div>
        <script>document.forms[0].onsubmit = async event => {
          event.preventDefault();
          const reply = await fetch(location.pathname, {method:'POST'});
          result.textContent = await reply.text();
          if (!location.pathname.endsWith('missing')) result.className = 'saved';
        }</script>`);
    });
    const run = command => browser.execute("form", { command }, undefined, undefined, ctx);
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      for (const batch of [false, true]) {
        for (const scenario of ["normal", "missing", "slow"]) {
          const path = `/${batch ? "batch" : "split"}/${scenario}`;
          const setup = await run(`batch --bail "open ${origin}${path}" "snapshot -i"`);
          assert(!setup.isError, setup.content[0].text);
          const wait = batch && scenario !== "slow" ? "wait .saved --timeout 700" : "wait .saved";
          const steps = ["click button", wait, "get text #result"];
          const start = performance.now();
          let calls = 0, reply;
          for (const command of batch ? [`batch --bail "${steps.join('" "')}"`] : steps) {
            calls++;
            reply = await run(command);
            if (reply.isError) break;
          }
          const ms = Math.round(performance.now() - start);
          if (scenario === "missing") {
            assert(reply.isError && reply.details.error === "timeout", reply.content[0].text);
            if (batch) assert.equal(reply.details.failedStep, 2);
            calls++;
            reply = await run("get text #result"); // verify without another click
          }
          assert(!reply.isError && reply.content[0].text.includes(`receipt:${path}`), reply.content[0].text);
          assert.equal(submissions.get(path), 1);
          console.log({ path, calls, ms, totalMs: Math.round(performance.now() - start), posts: submissions.get(path), receipt: reply.content[0].text });
        }
      }
    } catch (error) {
      process.exitCode = 1;
      console.error(error);
    } finally {
      server.close();
      try {
        const closed = await run("close");
        assert(!closed.isError, closed.content[0].text);
        rmSync(root, { recursive: true });
        console.log("Closed browser and removed temporary profile");
      } catch (error) {
        process.exitCode = 1;
        console.error(error);
      }
      ctx.shutdown();
    }
  });
}
