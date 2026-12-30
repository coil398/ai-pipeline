import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const cli = path.resolve("bin/aip.js");
const prepare = `
const fs = require("node:fs"), path = require("node:path");
const manifest = JSON.parse(fs.readFileSync(process.env.AIP_MANIFEST, "utf8"));
fs.mkdirSync(manifest.attachments);
fs.writeFileSync(path.join(manifest.attachments, "figure.txt"), "version " + manifest.version);
fs.writeFileSync(manifest.outputs.prompt, "open figure.txt");
`;
// Fails the first call as invalid JSON so that the second call shows the files survive a re-ask.
const reply = `
const fs = require("node:fs");
process.stdin.resume();
process.stdin.on("end", () => {
  const seen = fs.readFileSync("figure.txt", "utf8");
  const first = !fs.existsSync(process.argv[1]);
  fs.writeFileSync(process.argv[1], "called");
  process.stdout.write(first ? "not json" : JSON.stringify({ seen }));
});
`;
const prepareStep = { id: "prepare", kind: "exec", argv: [process.execPath, "-e", prepare], outputs: ["prompt"] };
const reviewStep = { id: "review", kind: "llm", role: "role.md", route: "r", inputs: ["prompt"], output: "result", accept: { json: true } };

async function setup(t, steps, inputs = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aip-attachments-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dir = path.join(temp, "wf");
  await mkdir(dir);
  await writeFile(path.join(dir, "role.md"), "Review.");
  for (const [id, value] of Object.entries(inputs)) await writeFile(path.join(dir, id), value);
  await writeFile(path.join(dir, "workflow.json"), JSON.stringify({
    id: "attach", inputs: Object.fromEntries(Object.keys(inputs).map((id) => [id, id])), steps,
  }));
  await writeFile(path.join(dir, "routes.json"), JSON.stringify({ r: [{ gateway: "g", model: "m" }] }));
  await writeFile(path.join(dir, "gateways.json"), JSON.stringify({
    g: { kind: "exec", argv: [process.execPath, "-e", reply, path.join(temp, "called")] },
  }));
  const aip = (...args) => spawnSync(process.execPath, [cli, ...args, "--run-id", "run", "--runs-dir", path.join(temp, "runs")], {
    encoding: "utf8", env: { ...process.env, AIP_COOLDOWN_PATH: path.join(temp, "cooldown.json") },
  });
  const result = async () => JSON.parse(await readFile(path.join(temp, "runs/run/artifacts/result"), "utf8"));
  return { aip, result, workflow: path.join(dir, "workflow.json") };
}

test("an llm step opens the files its prompt step attached, by name", async (t) => {
  const run = await setup(t, [prepareStep, reviewStep]);
  const first = run.aip("run", run.workflow);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(await run.result(), { seen: "version 1" });
  const again = run.aip("rerun", "--from", "prepare");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(await run.result(), { seen: "version 2" });
});

test("attachments reach llm steps inside a map", async (t) => {
  const run = await setup(t, [{
    id: "all", kind: "map", items: "items", itemArtifact: "item", output: "result", steps: [prepareStep, { ...reviewStep, output: "review" }],
  }], { items: "[1]" });
  const result = run.aip("run", run.workflow);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await run.result()).map((item) => JSON.parse(item)), [{ seen: "version 1" }]);
});
