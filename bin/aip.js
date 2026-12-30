#!/usr/bin/env node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { loadDefinition } from "../src/definition/load.js";
import { initializeState, loadState, saveState } from "../src/engine/state.js";
import { schedule } from "../src/engine/scheduler.js";
import { acquireLease } from "../src/engine/lease.js";
import { fixtureGateway } from "../src/llm/gateways/fixture.js";
import { humanGateway } from "../src/llm/gateways/human.js";
import { routeLlm, validatePeakHours } from "../src/llm/router.js";
import { exists, readText } from "../src/io/files.js";
import { log } from "../src/io/log.js";

const process = /** @type {any} */ (globalThis).process;

const args = process.argv.slice(2);
function option(name, fallback = undefined) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
}
function usage() {
  console.log(
    "aip run <workflow.json> --run-id <id> [--inputs <file.json>] [--components <dir>] [--runs-dir <dir>] [--parallel <n>] [--llm <fixture-dir>|run:<run-id>] [--routes <path>] [--gateways <path>] [--fallbacks <path>]\naip continue --run-id <id> [--components <dir>] [--fallbacks <path>]\naip rerun --run-id <id> --from <step> [--components <dir>] [--fallbacks <path>]\naip status --run-id <id>\naip render --run-id <id>",
  );
}
async function main() {
  const command = args[0];
  if (!command) return usage();
  const runId = option("--run-id");
  if (!runId) throw new Error("--run-id is required");
  const runsDir = path.resolve(option("--runs-dir", "runs"));
  const runDir = path.join(runsDir, runId);
  const componentsOption = option("--components");
  if (args.includes("--components") && (!componentsOption || componentsOption.startsWith("--"))) {
    throw new Error("--components requires a directory");
  }
  const componentsDir = componentsOption ? path.resolve(componentsOption) : undefined;
  const parallel = Number(option("--parallel", "4"));
  if (
    !["status", "render"].includes(command) &&
    (!Number.isInteger(parallel) || parallel < 1)
  ) throw new Error("--parallel must be a positive integer");
  if (command === "status" || command === "render") {
    const state = await loadState(runDir);
    if (command === "status") console.log(JSON.stringify(state, null, 2));
    else console.log(renderState(state));
    return;
  }
  if (command === "run") {
    const inputsFile = option("--inputs");
    if (args.includes("--inputs") && (!inputsFile || inputsFile.startsWith("--"))) {
      throw new Error("--inputs requires a JSON file");
    }
    let overrides = {};
    if (inputsFile) {
      const file = path.resolve(inputsFile);
      const value = JSON.parse(await readText(file));
      if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.values(value).some((input) => typeof input !== "string")) {
        throw new Error("--inputs must contain an object mapping input ids to paths");
      }
      overrides = Object.fromEntries(Object.entries(value).map(([id, input]) =>
        [id, path.resolve(path.dirname(file), input)]));
    }
    const loaded = await loadDefinition(args[1], overrides, { componentsDir });
    if (inputsFile) log("INFO", "inputs_loaded", {
      run_id: runId, file: path.resolve(inputsFile), count: Object.keys(overrides).length,
    });
    const inputs = Object.fromEntries(
      await Promise.all(
        Object.entries(loaded.definition.inputs).map(async (
          [id, file],
        ) => [id, path.resolve(loaded.directory, file)]),
      ),
    );
    await mkdir(runDir, { recursive: true });
    if (await exists(path.join(runDir, "state.json"))) {
      throw new Error(`run already exists: ${runId}`);
    }
    return withLease(runDir, async () => {
      const state = await initializeState(
        runDir,
        loaded.definition,
        loaded.file,
        inputs,
      );
      await runLoaded(loaded, runDir, state, parallel);
    });
  }
  const initialState = await loadState(runDir);
  const loaded = await loadDefinition(initialState.definitionFile,
    Object.fromEntries(Object.entries(initialState.artifacts)
      .filter(([, artifact]) => artifact.producer === null)
      .map(([id, artifact]) => [id, artifact.path])),
    { componentsDir: componentsDir ?? initialState.componentsDir });
  if (command === "rerun") {
    const start = option("--from");
    const startIndex = loaded.definition.steps.findIndex((step) =>
      step.id === start
    );
    if (!start || startIndex < 0) throw new Error(`unknown step: ${start}`);
    return withLease(runDir, async () => {
      const state = await loadState(runDir, loaded.definition);
      state.frontier = [start];
      state.rerunFrom = start;
      state.rerunSequence = state.sequence ?? 0;
      state.rerunRequested = true;
      const reachable = new Set([start]);
      const downstream = new Set([start]);
      const pending = [start];
      while (pending.length) {
        const id = pending.pop();
        const step = loaded.definition.steps.find((item) => item.id === id);
        const index = loaded.definition.steps.indexOf(step);
        const next = step.kind === "decide"
          ? [...step.cases.map((item) => item.goto), ...(step.default ? [step.default] : [])]
          : step.next ?? (loaded.definition.steps[index + 1] ? [loaded.definition.steps[index + 1].id] : []);
        for (const target of next) if (!reachable.has(target)) { reachable.add(target); pending.push(target); }
      }
      const forwardPending = [start];
      while (forwardPending.length) {
        const id = forwardPending.pop();
        const step = loaded.definition.steps.find((item) => item.id === id);
        const index = loaded.definition.steps.indexOf(step);
        const next = step.kind === "decide"
          ? [...step.cases.filter((item) => item.max === undefined).map((item) => item.goto), ...(step.default ? [step.default] : [])]
          : step.next ?? (loaded.definition.steps[index + 1] ? [loaded.definition.steps[index + 1].id] : []);
        for (const target of next) if (!downstream.has(target)) { downstream.add(target); forwardPending.push(target); }
      }
      const waitsForUpstream = loaded.definition.steps.find((step) => step.id === start).waitFor?.length;
      state.rerunReachable = waitsForUpstream
        ? loaded.definition.steps.map((step) => step.id)
        : [...reachable];
      state.rerunDownstream = waitsForUpstream
        ? loaded.definition.steps.map((step) => step.id)
        : [...downstream];
      for (const step of loaded.definition.steps) {
        const record = state.steps[step.id];
        delete record.pendingSelection;
        delete record.reactivated;
        delete record.waitBaseline;
      }
      for (const step of loaded.definition.steps) {
        if (step.id !== start && step.waitFor?.length) {
          state.steps[step.id].waitBaseline = state.sequence ?? 0;
        }
      }
      for (const id of Object.keys(state.rounds)) state.rounds[id] = {};
      state.status = "running";
      delete state.error;
      await saveState(runDir, state);
      await runLoaded(loaded, runDir, state, parallel);
    });
  }
  if (command !== "continue") return usage();
  return withLease(runDir, async () => {
    const state = await loadState(runDir, loaded.definition);
    await runLoaded(loaded, runDir, state, parallel);
  });
}
async function runLoaded(loaded, runDir, state, parallel) {
  const componentsDir = option("--components");
  if (componentsDir) state.componentsDir = path.resolve(componentsDir);
  const resumeHuman = state.status === "waiting-human";
  const llmMode = option("--llm", state.llmMode ?? "router");
  state.llmMode = llmMode;
  await saveState(runDir, state);
  const definitionDir = path.dirname(loaded.file);
  const routesFile = path.resolve(
    option("--routes", state.llmConfig?.routesFile ?? path.join(definitionDir, "routes.json")),
  );
  const gatewaysFile = path.resolve(
    option("--gateways", state.llmConfig?.gatewaysFile ?? path.join(definitionDir, "gateways.json")),
  );
  const routes = await exists(routesFile)
    ? JSON.parse(await readText(routesFile))
    : {};
  const gateways = await exists(gatewaysFile)
    ? JSON.parse(await readText(gatewaysFile))
    : {};
  validatePeakHours(gateways);
  const fallbacksFile = path.resolve(
    option("--fallbacks", state.llmConfig?.fallbacksFile ?? path.join(definitionDir, "fallbacks.json")),
  );
  state.llmConfig = { routesFile, gatewaysFile, fallbacksFile };
  const fallbacks = await exists(fallbacksFile)
    ? JSON.parse(await readText(fallbacksFile))
    : {};
  if (!fallbacks || typeof fallbacks !== "object" || Array.isArray(fallbacks)) {
    throw new Error("fallbacks must be an object mapping gateway:model to arrays");
  }
  for (const [key, entries] of Object.entries(fallbacks)) {
    const separator = key.indexOf(":");
    if (separator < 1 || separator === key.length - 1) {
      throw new Error(`invalid fallback key: ${key}`);
    }
    if (!Array.isArray(entries)) throw new Error(`fallback ${key} must be an array`);
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        typeof entry.gateway !== "string" || !entry.gateway ||
        typeof entry.model !== "string" || !entry.model ||
        (entry.effort !== undefined && typeof entry.effort !== "string")) {
        throw new Error(`invalid fallback entry for ${key}`);
      }
      if (!Object.hasOwn(gateways, entry.gateway)) {
        throw new Error(`unknown gateway: ${entry.gateway}`);
      }
    }
  }
  for (const gateway of Object.values(gateways)) {
    if (gateway.kind === "openai-chat" && gateway.envFile) {
      gateway.envFile = path.resolve(path.dirname(gatewaysFile), gateway.envFile);
    }
  }
  let gateway;
  if (llmMode === "router") {
    gateway = async (context) => {
      if (context.step.route === "human") {
        return namedResult(
          await humanGateway({ ...context, resumeHuman }),
          "human",
        );
      }
      return routeLlm({
        route: context.step.route,
        prompt: context.prompt,
        routes,
        gateways,
        fallbacks,
        attemptDir: context.dir,
        attachments: context.attachments,
        accept: context.step.accept,
        runId: path.basename(context.runDir),
        stepId: context.step.id,
      });
    };
  } else if (llmMode.startsWith("run:")) {
    const source = path.join(
      path.resolve(option("--runs-dir", "runs")),
      llmMode.slice(4),
      "steps",
    );
    gateway = async ({ step, version, dir }) => {
      const relativeParts = path.relative(path.join(runDir, "steps"), dir).split(path.sep);
      for (let index = 0; index < relativeParts.length - 1; index++) {
        if (relativeParts[index] === "items" && /^\d+\.running$/.test(relativeParts[index + 1])) {
          relativeParts[index + 1] = relativeParts[index + 1].replace(/\.running$/, "");
        }
      }
      const relative = path.join(...relativeParts);
      const file = path.join(source, relative, "output.md");
      if (!await exists(file)) {
        throw new Error(`stopped: fixture-missing ${file}`);
      }
      return namedResult(await readText(file), "fixture");
    };
  } else if (llmMode === "human") {
    gateway = async (context) =>
      namedResult(await humanGateway({ ...context, resumeHuman }), "human");
  } else {
    const fixture = fixtureGateway(path.resolve(llmMode));
    gateway = async (context) => namedResult(await fixture(context), "fixture");
  }
  const started = Date.now();
  log("INFO", "run_start", {
    run_id: state.runId,
    workflow: loaded.definition.id,
    steps: loaded.definition.steps.length,
  });
  const result = await schedule({
    definition: loaded.definition,
    definitionDir: loaded.directory,
    runDir,
    state,
    gateway,
    parallel,
  });
  if (state.rerunRequested) {
    delete state.rerunRequested;
    await saveState(runDir, state);
  }
  log(result.status === "failed" ? "ERROR" : "INFO", "run_done", {
    run_id: state.runId,
    status: result.status,
    elapsed_ms: Date.now() - started,
  });
  if (result.error) {
    log("ERROR", "run_error", { run_id: state.runId, detail: result.error });
  }
  console.log(`${result.status} run_id=${state.runId}`);
  if (
    result.status === "failed" || result.status === "stopped: max-rounds" ||
    result.status.startsWith("stopped: fixture-missing")
  ) process.exitCode = 1;
}
function namedResult(text, gateway) {
  return {
    text,
    gateway,
    model: null,
    effort: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    tried: [{ gateway, result: "success" }],
  };
}
function renderState(state) {
  return [
    `Run ${state.runId}: ${state.status}`,
    ...Object.entries(state.steps).map(([id, value]) =>
      `- ${id}: ${value.status}${value.selected ? ` -> ${value.selected}` : ""}`
    ),
    ...Object.entries(state.rounds).flatMap(([id, counts]) =>
      Object.entries(counts).map(([index, count]) => `- ${id} case=${index} round=${count}`)
    ),
  ].join("\n");
}
async function withLease(runDir, action) {
  const release = await acquireLease(path.join(runDir, "run.lease"));
  try {
    await action();
  } finally {
    await release();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
