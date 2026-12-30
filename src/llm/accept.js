import path from "node:path";
import { writeFile } from "node:fs/promises";
import { log } from "../io/log.js";

/**
 * Checks a response against a step's `accept`. `text` is the content to keep:
 * with `json`, a response that is one ```json fence is reduced to its body.
 * @param {{json?: true, pattern?: string}} accept @param {string} response
 * @returns {{text: string, reason?: string}}
 */
export function checkAccept(accept, response) {
  let text = response;
  if (accept.json) {
    text = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(response.trim())?.[1] ?? response;
    try {
      JSON.parse(text.trim());
    } catch (error) {
      return { text, reason: `invalid JSON: ${error.message}` };
    }
  }
  if (accept.pattern !== undefined && !new RegExp(accept.pattern, "mu").test(text)) {
    return { text, reason: `pattern not matched: ${accept.pattern}` };
  }
  return { text };
}

/**
 * Keeps a rejected response as `rejected-<number>.md` in the attempt directory and logs it.
 * @returns {Promise<string|undefined>} the saved path
 */
export async function recordRejected({ dir, number, response, reason, runId, stepId, gateway, model }) {
  const file = dir ? path.join(dir, `rejected-${number}.md`) : undefined;
  if (file) await writeFile(file, response);
  log("WARN", "llm_output_rejected", { run_id: runId, step_id: stepId, gateway, model, reason });
  return file;
}
