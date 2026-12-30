import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { validateDefinition } from "../src/definition/load.js";

const cli = path.resolve("bin/aip.js");

// Each gateway prints its scripted replies in order, repeating the last one.
const replyScript = `
const fs = require("node:fs");
const [counter, ...replies] = process.argv.slice(1);
const calls = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
fs.writeFileSync(counter, String(calls + 1));
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(replies[Math.min(calls, replies.length - 1)]));
`;

async function setup(t, { accept, replies = {}, steps, inputs = {}, route = "r" }) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aip-accept-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dir = path.join(temp, "wf");
  await mkdir(dir);
  await writeFile(path.join(dir, "role.md"), "Respond.");
  for (const [id, value] of Object.entries(inputs)) await writeFile(path.join(dir, id), value);
  await writeFile(path.join(dir, "workflow.json"), JSON.stringify({
    id: "shape",
    inputs: Object.fromEntries(Object.keys(inputs).map((id) => [id, id])),
    steps: steps ?? [{ id: "write", kind: "llm", role: "role.md", route, output: "result", accept }],
  }));
  await writeFile(path.join(dir, "routes.json"), JSON.stringify({
    r: Object.keys(replies).map((gateway) => ({ gateway, model: "m" })),
  }));
  await writeFile(path.join(dir, "gateways.json"), JSON.stringify(Object.fromEntries(
    Object.entries(replies).map(([gateway, list]) => [gateway, {
      kind: "exec", argv: [process.execPath, "-e", replyScript, path.join(temp, `${gateway}.count`), ...list],
    }]),
  )));
  const runDir = path.join(temp, "runs", "run");
  const aip = (command, extra = []) => spawnSync(process.execPath, [cli,
    ...(command === "run" ? ["run", path.join(dir, "workflow.json")] : [command]),
    "--run-id", "run", "--runs-dir", path.join(temp, "runs"), ...extra,
  ], { encoding: "utf8", env: { ...process.env, AIP_COOLDOWN_PATH: path.join(temp, "cooldown.json") } });
  const read = (file) => readFile(path.join(runDir, file), "utf8");
  const json = async (file) => JSON.parse(await read(file));
  const calls = async (gateway) => Number(await readFile(path.join(temp, `${gateway}.count`), "utf8").catch(() => "0"));
  return { temp, runDir, aip, read, json, calls };
}
const attempt = "steps/write/v1/a1";

test("a rejected response is asked again on the same entry", async (t) => {
  const run = await setup(t, { accept: { json: true }, replies: { one: ["not json", '{"a":1}'], two: ["{}"] } });
  const result = run.aip("run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WARN llm_output_rejected run_id=run step_id=write gateway=one model=m reason=invalid_JSON/);
  assert.equal(await run.read("artifacts/result"), '{"a":1}');
  assert.equal(await run.read(`${attempt}/rejected-1.md`), "not json");
  assert.equal(await run.calls("one"), 2);
  assert.equal(await run.calls("two"), 0);
  assert.deepEqual((await run.json(`${attempt}/usage.json`)).tried.map((item) => item.result), ["rejected", "success"]);
});

test("two rejections advance to the next entry", async (t) => {
  const run = await setup(t, { accept: { pattern: "^DONE$" }, replies: { one: ["no"], two: ["text\nDONE\n"] } });
  const result = run.aip("run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await run.read("artifacts/result"), "text\nDONE\n");
  assert.equal(await run.calls("one"), 2);
  assert.equal(await run.calls("two"), 1);
  const usage = await run.json(`${attempt}/usage.json`);
  assert.equal(usage.gateway, "two");
  assert.deepEqual(usage.tried.map((item) => [item.gateway, item.result]), [["one", "rejected"], ["one", "rejected"], ["two", "success"]]);
});

test("the step fails with the reason and saved response when every entry is rejected", async (t) => {
  const run = await setup(t, { accept: { pattern: "^DONE$" }, replies: { one: ["no"], two: ["never"] } });
  const result = run.aip("run");
  assert.equal(result.status, 1, result.stderr);
  const state = await run.json("state.json");
  assert.equal(state.status, "failed");
  assert.ok(state.error.includes("pattern not matched: ^DONE$"), state.error);
  assert.ok(state.error.includes(path.join(run.runDir, attempt, "rejected-4.md")), state.error);
  assert.equal(await run.read(`${attempt}/rejected-4.md`), "never");
  assert.equal(state.artifacts.result, undefined);
  assert.equal((await readdir(path.join(run.runDir, attempt))).includes("output.md"), false);
  assert.equal((await run.json(`${attempt}/usage.json`)).tried.length, 4);
});

test("usage of rejected calls is added to the total", async (t) => {
  const { routeLlm } = await import("../src/llm/router.js");
  const temp = await mkdtemp(path.join(os.tmpdir(), "aip-accept-"));
  const prior = process.env.AIP_COOLDOWN_PATH;
  const priorFetch = globalThis.fetch;
  process.env.AIP_COOLDOWN_PATH = path.join(temp, "cooldown.json");
  t.after(async () => {
    globalThis.fetch = priorFetch;
    if (prior === undefined) delete process.env.AIP_COOLDOWN_PATH; else process.env.AIP_COOLDOWN_PATH = prior;
    await rm(temp, { recursive: true, force: true });
  });
  let calls = 0;
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => "application/json" },
    json: async () => ({ choices: [{ message: { content: ++calls === 1 ? "no" : "{}" } }], usage: { total_tokens: 5 } }) });
  const result = await routeLlm({ route: "r", prompt: "p", accept: { json: true },
    routes: { r: [{ gateway: "a", model: "m" }] }, gateways: { a: { kind: "openai-chat", baseUrl: "http://a" } } });
  assert.deepEqual(result.tried.map((item) => item.usage.totalTokens), [5, 5]);
});

test("a single json fence is removed, and other wrapping is rejected", async (t) => {
  const run = await setup(t, { accept: { json: true }, replies: { one: ['\n```json\n{"a": 1}\n```\n'] } });
  assert.equal(run.aip("run").status, 0);
  assert.equal(await run.read("artifacts/result"), '{"a": 1}');
  assert.equal(await run.read(`${attempt}/output.md`), '{"a": 1}');
  const { checkAccept } = await import("../src/llm/accept.js");
  for (const response of ['Here:\n```json\n{}\n```', '```json\n{}\n```\n```json\n{}\n```', '```\n{}\n```']) {
    assert.match(checkAccept({ json: true }, response).reason, /^invalid JSON: /);
  }
  assert.equal(checkAccept({ pattern: "x" }, '```json\nx\n```').text, '```json\nx\n```');
  assert.equal(checkAccept({ json: true, pattern: '"a"' }, '{"b":1}').reason, 'pattern not matched: "a"');
});

test("map inner llm steps are checked", async (t) => {
  const steps = [{ id: "each", kind: "map", items: "items", itemArtifact: "item", output: "results", maxConcurrency: 1,
    steps: [{ id: "one-item", kind: "llm", role: "role.md", route: "r", inputs: ["item"], output: "value", accept: { json: true } }] }];
  const run = await setup(t, { steps, inputs: { items: "[1]" }, replies: { one: ["bad", "```json\n2\n```"] } });
  const result = run.aip("run");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await run.json("artifacts/results"), ["2"]);
  assert.equal(await run.read("steps/each/v1/items/0/one-item/a1/rejected-1.md"), "bad");
});

test("fixture and replayed responses fail without being asked again", async (t) => {
  const run = await setup(t, { accept: { json: true } });
  const fixtures = path.join(run.temp, "fixtures");
  await mkdir(fixtures);
  await writeFile(path.join(fixtures, "write.md"), "nope");
  const result = run.aip("run", ["--llm", fixtures]);
  assert.equal(result.status, 1, result.stderr);
  const state = await run.json("state.json");
  assert.match(state.error, /response does not match accept: invalid JSON: .*rejected-1\.md/);
  assert.equal(state.artifacts.result, undefined);
  assert.equal((await run.json(`${attempt}/usage.json`)).tried[0].result, "rejected");

  await mkdir(path.join(run.temp, "runs/source/steps/write/v2/a1"), { recursive: true });
  await writeFile(path.join(run.temp, "runs/source/steps/write/v2/a1/output.md"), "still not");
  assert.equal(run.aip("continue", ["--llm", "run:source"]).status, 1);
  assert.equal(await run.read("steps/write/v2/a1/rejected-1.md"), "still not");
});

test("a rejected human input fails, is moved aside, and can be answered again", async (t) => {
  const run = await setup(t, { accept: { json: true }, route: "human" });
  run.aip("run");
  await writeFile(path.join(run.runDir, attempt, "output.md"), "oops");
  assert.equal(run.aip("continue").status, 1);
  const state = await run.json("state.json");
  assert.ok(state.error.includes(`human input ${path.join(run.runDir, attempt, "output.md")} does not match accept`), state.error);
  assert.equal(await run.read(`${attempt}/rejected-1.md`), "oops");
  run.aip("continue");
  assert.equal((await run.json("state.json")).status, "waiting-human");
  await writeFile(path.join(run.runDir, "steps/write/v2/a1/output.md"), "[]");
  assert.equal(run.aip("continue").status, 0);
  assert.equal(await run.read("artifacts/result"), "[]");
});

test("invalid accept definitions are rejected at load time", () => {
  const llm = (accept) => ({ id: "s", kind: "llm", role: "r", route: "r", output: "o", accept });
  const validate = (step) => validateDefinition({ id: "w", inputs: {}, steps: [step] });
  for (const accept of [{}, null, [], "json", { json: false }, { pattern: 1 }, { other: true }]) {
    assert.throws(() => validate(llm(accept)), /invalid accept for s/, JSON.stringify(accept));
  }
  assert.throws(() => validate(llm({ pattern: "(" })), /invalid accept pattern for s: /);
  assert.throws(() => validate({ id: "s", kind: "exec", argv: ["true"], outputs: [], accept: { json: true } }), /only allowed on llm steps: s/);
  const map = { id: "m", kind: "map", items: "items", itemArtifact: "item", output: "o",
    steps: [{ id: "i", kind: "exec", argv: ["true"], outputs: [], accept: { json: true } }] };
  assert.throws(() => validateDefinition({ id: "w", inputs: { items: "x" }, steps: [map] }), /only allowed on llm steps: i/);
  validate(llm({ json: true, pattern: "^x$" }));
});

test("steps without accept publish any response unchanged", async (t) => {
  const run = await setup(t, { replies: { one: ["```json\nbroken\n```"] } });
  assert.equal(run.aip("run").status, 0);
  assert.equal(await run.read("artifacts/result"), "```json\nbroken\n```");
  assert.equal(await run.calls("one"), 1);
});
