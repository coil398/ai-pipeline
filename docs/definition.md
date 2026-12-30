# Workflow definition

A workflow is one `workflow.json` file with `id`, `inputs`, and an ordered `steps` array. Input paths and role paths are relative to the definition. The loader checks step IDs, artifact references, transition targets, input and role files, and component entry files at load time. Values in `exec.argv` are passed to the process and are not inferred to be file paths.

## Runtime inputs

`aip run workflow.json --run-id example --inputs inputs.json` replaces only the specified definition input IDs. The JSON file is an object mapping input IDs to path strings, for example `{"source": "./data/source.md"}`. These paths are relative to the JSON file, while unspecified inputs remain relative to the workflow definition. Unknown IDs, invalid mappings, and missing effective input files fail before the run starts. Replaced default paths need not exist.

Resolved input paths are saved in run state. `continue` and `rerun` reuse those paths without requiring the override JSON or the replaced default files.

## Execution and transitions

A new run starts with the first step in its pending set (`frontier`). An empty steps array completes immediately. A pending step can execute when its input artifact files exist and its `waitFor` condition is satisfied. Ready steps execute concurrently up to `--parallel` and gateway `maxParallel` limits. Steps writing the same artifact execute in separate batches.

Each completed `llm` or `exec` step activates the IDs in its optional `next` array. If `next` is omitted, it activates the following step in the steps array; the last step has no implicit successor. `next: []` ends a path. Activation is a set: multiple activations of an already pending step coalesce. An activation that arrives while a step is running is saved and causes another execution after the current one. Only activated steps execute. Artifact references transfer data and do not activate producers or consumers.

A step may specify `waitFor: ["left", "right"]`. After a successful prior execution, every listed step must have completed after that execution started. After a failed or interrupted execution, each listed step must have completed after this step's last successful completion; if it has never succeeded, each listed step must have completed at least once. An activated step remains pending until this condition and its artifact requirements are met. Completion sequence numbers in state record this ordering.

When the frontier is empty, the run is `completed`. If pending steps cannot execute because inputs or fresh completions are missing, it is `waiting-input`. An execution failure leaves the failed step pending and sets the run to `failed` with a reason. Other steps already executing in that batch finish and save their results.

## Step kinds

- `llm`: `role`, `route`, ordered `inputs`, and one text `output`. The engine builds a prompt from the role text, then `# Inputs` with one `## <artifact id>` section per input, then `# Output` and the output id.
- `exec`: exactly one of `argv` or `component`, plus `inputs` and `outputs`. The process receives `AIP_MANIFEST`, a JSON file containing run and step ids, version, input paths with previous versions, output paths, and `attachments`, a directory path for files that accompany the outputs (see [Attachments](#attachments)).
- `decide`: `source`, `cases` containing `when` arrays, `goto` IDs, and an optional positive integer `max`, plus an optional `default` ID. A decide-level `max` is rejected. Text values are read from a `## VERDICT` section or a `VERDICT:` line. An optional `field` reads a dotted JSON field instead. Cases are evaluated in order; the first matching case activates its `goto`. Without a match, `default` is activated. If neither applies, the run fails with a reason. A decide uses only `goto` / `default` for transitions; its `next` is ignored.

### Attachments

An `exec` step that prepares a prompt can hand files such as images to the `llm` step that reads the prompt. It creates the directory named by `attachments` in its manifest and writes the files directly in it, without subdirectories. When an `llm` step reads any output of that step and runs on an `exec` gateway, the files appear under the same names in the process's working directory, so the prompt names them without a path. Two input artifacts must not attach the same file name. `openai-chat`, fixture, and human responses do not receive the files.

### Response shape (`accept`)

An `llm` step, including one inside a `map`, may declare the shape its response must have. Without `accept`, any response is published.

```json
{
  "id": "extract",
  "kind": "llm",
  "role": "roles/extractor.md",
  "route": "default",
  "inputs": ["source"],
  "output": "records",
  "accept": { "json": true }
}
```

- `"json": true`: the response, without surrounding whitespace, must parse as JSON. If the whole response is a single ```` ```json ```` fence, the content of the fence is checked and is what gets published. Nothing else is rewritten or repaired.
- `"pattern": "<regular expression>"`: the response must match `new RegExp(pattern, "mu")`, so `^` and `$` match at line boundaries. With `json`, the pattern is applied to the content that would be published.

At least one of the two is required, and both may be given. Unknown keys, a `json` value other than `true`, a non-string or invalid pattern, an empty object, and `accept` on another step kind are rejected when the definition is loaded.

A rejected response is never published. It is kept as `rejected-<n>.md` in the step attempt directory and logged as WARN `llm_output_rejected` with the run, step, gateway, model, and reason. A routed call asks the same route entry once more with the same prompt; after a second mismatch it advances to the next entry, as for a transient failure. When no entry is left, the step fails with the JSON parse error or the pattern and the path of the last rejected response. `usage.json` includes the rejected calls, with outcome `rejected`.

Fixture, human, and run-replay responses are checked in the same way but cannot be asked again, so a mismatch fails the step immediately. A rejected human response is moved from `output.md` to `rejected-1.md`; `continue` then starts a new attempt version that waits for a new `output.md`.

### Map steps

A `map` step reads JSON from its `items` artifact, which must contain an array. For each element it runs the ordered inner `steps` with that element available under `itemArtifact`, then writes the last inner step's text output as the corresponding element of a JSON array at `output`. Inner steps may be `llm` or `exec`; they cannot define workflow transitions or joins. Outer workflow inputs are visible to inner steps, and inner outputs can be passed to later inner steps. `maxConcurrency` optionally limits item concurrency; otherwise `--parallel` is used. A failed map item fails the map step. Each item runs under `<index>.running`; after all inner steps succeed, that directory is renamed to `<index>`. On retry, only completed item directories are reused, and leftover `.running` directories are removed before retrying.

```json
{
  "id": "summarize-items",
  "inputs": { "items": "items.json" },
  "steps": [{
    "id": "summarize",
    "kind": "map",
    "items": "items",
    "itemArtifact": "item",
    "output": "summaries",
    "steps": [{
      "id": "one-summary",
      "kind": "llm",
      "role": "roles/summarizer.md",
      "route": "default",
      "inputs": ["item"],
      "output": "summary"
    }]
  }]
}
```

Selecting a case with `max` increments `rounds[<step id>][<zero-based case index>]` when the decision and its selected frontier are saved. A saved pending selection lets a resumed decision finish without counting that selection twice. Before a selection would exceed that case's `max`, the engine stops with `stopped: max-rounds`, leaving the decide pending and its count unchanged. Cases without `max` and the default transition are not counted. Saved numeric decision counts from older states are discarded on load; case counts start at zero. All transitions use the same activation rules, including transitions to a previously executed step. Repeated execution creates a new version; each artifact's current value is the most recent write.

```json
{
  "id": "commands",
  "inputs": {},
  "steps": [
    { "id": "start", "kind": "exec", "argv": ["node", "-e", ""], "outputs": [], "next": ["left", "right"] },
    { "id": "left", "kind": "exec", "argv": ["node", "-e", ""], "outputs": [], "next": ["join"] },
    { "id": "right", "kind": "exec", "argv": ["node", "-e", ""], "outputs": [], "next": ["join"] },
    { "id": "join", "kind": "exec", "argv": ["node", "-e", ""], "outputs": [], "waitFor": ["left", "right"], "next": [] }
  ]
}
```

## Run files and resumption

A run directory is `<runs-dir>/<run-id>`. It stores `state.json`, a `run.lease` file while a CLI operation owns the run, step versions under `steps/<step>/v<N>/a1/`, and current artifact files under `artifacts/<id>`. Step attempt directories contain prompt/output files for LLM steps, `usage.json` for LLM attempts, and a `manifest.json` plus `stderr.log` for exec steps. Exec stderr is appended as it arrives; an exec failure includes its last 500 characters and the `stderr.log` path in its reason. All declared outputs must exist before an exec publishes any of them as current artifacts. A map stores per-item work under its step version. Each non-map step execution attempt gets a new version, except that continuing a human-waiting attempt keeps its existing version. A failed or interrupted map reuses its current version when retried. State saves the workflow path, resolved input paths, frontier, rounds, artifacts, execution counts (`steps[id].attempts`), and completion sequence numbers as steps finish. Concurrent state writes are serialized.

`continue` resumes the saved frontier, retrying failed or interrupted work, without clearing saved scheduling markers. `rerun --from <step>` replaces the frontier with that single step, resets every case's count to zero, and clears `pendingSelection`, `reactivated`, and `waitBaseline` from that step onward. Both preserve current artifacts and past step versions. A rerun retains `waitFor` completion history and must satisfy the same fresh-completion rule.

Fixture mode reads `--llm fixtures/<set>` from `<set>/<step>/v<N>.md`, falling back to `<set>/<step>.md`. `--llm run:<run-id>` reads the corresponding step/version from another run. Human mode writes the prompt and sets `waiting-human` until `output.md` exists in the attempt directory; continue consumes that response in the same version.

## LLM routes and gateways

Each workflow directory may contain `routes.json`, `gateways.json`, and optionally `fallbacks.json`; `run`, `continue`, and `rerun` accept `--routes <path>`, `--gateways <path>`, and `--fallbacks <path>` to override them. If `fallbacks.json` is absent, no alternates are added. A route name maps to an ordered array of `{gateway, model, effort}` entries. `fallbacks.json` maps `<gateway>:<model>` keys to ordered arrays of `{gateway, model, effort?}` entries, for example:

```json
{
  "opencode-go:deepseek-v4.1-flash": [
    { "gateway": "commandcode", "model": "deepseek/deepseek-v4.1-flash" },
    { "gateway": "ollama", "model": "deepseek-v4.1-flash" }
  ]
}
```

For every route entry, its configured alternates are inserted immediately after it. Expansion is one level deep, duplicate gateway/model/effort entries keep their first position, and an alternate without `effort` inherits the originating route entry's effort. Limit and transient communication errors advance to the next entry; transient failures include openai-chat network interruptions, request and idle stream timeouts, empty responses, HTTP 408, HTTP 5xx, and exec process timeouts. Fallback entries must reference configured gateways. Any gateway kind may declare `peakHours` as an array of `{days, start, end}` windows, for example `[{"days":[1,2,3,4,5],"start":"01:00","end":"04:00"}]`. `days` uses UTC weekdays (`0` Sunday through `6` Saturday), and `start` and `end` are UTC `HH:MM` values with an inclusive start and exclusive end. When `end` is at or before `start`, the window crosses midnight and `days` identifies the weekday on which it starts. At each `routeLlm` call, after fallback expansion, entries using gateways currently in peak hours move behind off-peak entries and entries without `peakHours`; each group retains its configured order. This ordering leaves all-peak and all-off-peak lists unchanged. A changed first entry emits INFO `route_offpeak_order` with the route and reordered gateway sequence. The shape of `peakHours` is validated once at startup. `openai-chat` gateways use `{kind, baseUrl, apiKeyEnv, envFile?, headers?, maxParallel?, cooldownMs?, timeoutMs?, idleTimeoutMs?}`. `timeoutMs` aborts the request and classifies the timeout as transient. `idleTimeoutMs` defaults to `300000` ms and aborts a request if response headers or the next stream chunk do not arrive in time; `0` disables this timeout. `exec` gateways use `{kind, argv, outputFile?, limitPatterns?, maxParallel?, cooldownMs?, timeoutMs?}`; `{model}`, `{effort}`, and `{workdir}` are expanded in argv, and the prompt is sent on stdin. Each exec process runs in a freshly cleared `work/` directory under its LLM step attempt directory (`steps/<step>/v<N>/a<M>/work/`). If `timeoutMs` is set and expires, the process receives SIGTERM followed by SIGKILL after 10 seconds and the timeout is classified as transient; without it, the process has no time limit. If `outputFile` names a non-empty file in that directory, its contents become the LLM output; otherwise stdout is used. A route named `human` uses the human input flow. `envFile` is used only when the named process environment variable is empty; relative paths are resolved from `gateways.json`. Headers are string values and `{requestId}` is replaced for each request.

A 429, 402, or matching CLI limit pattern cools down that gateway and tries the next currently available entry in route order. The router checks the latest cooldown immediately before sending a request, including after waiting for a gateway parallel slot. Cooldown updates are merged under a `<cooldown-file>.lease` lock; a lease held by a dead process on the same host can be reclaimed. Transient failures write a WARN `gateway_transient` record and try the next entry without setting a cooldown; each entry is tried at most once per route call for transient failures. If all entries are cooling down, the router waits until the earliest cooldown expires and writes a WARN `route_wait` log with the route, each gateway's cooldown expiry, and the wait duration in milliseconds. A limit response writes a WARN `gateway_limited` log with the gateway, model, and cooldown expiry. Cooldowns are stored in `~/.cache/ai-pipeline/cooldown.json`, or `AIP_COOLDOWN_PATH`. `Retry-After` takes precedence over gateway `cooldownMs`, then a 60 minute default. Other errors fail the step. Each LLM attempt writes `usage.json` with token counts and route outcomes, including usage received from failed calls; gateways without token accounting record zero counts.

## Components

An `exec` step specifies exactly one of `argv` or `component`, with the same `inputs` and `outputs` in either form. A component is a directory named by the step's `component` (letters, digits, underscores, and hyphens), containing a `run.mjs` entry. The engine starts that entry with its Node.js executable in the workflow directory and passes the regular `AIP_MANIFEST`. The component reads the manifest's input paths and writes its output paths. It has no engine hooks or validation interface.

Set the workflow's `components` directory relative to `workflow.json`, or pass `--components <dir>` relative to the CLI working directory to override it. The CLI override is saved with the run and reused by `continue` and `rerun`; either command can override it again.

```json
{
  "id": "transform",
  "components": "../../components",
  "inputs": { "source": "source.md" },
  "steps": [
    { "id": "convert", "kind": "exec", "component": "convert-table", "inputs": ["source"], "outputs": ["table"] }
  ]
}
```
