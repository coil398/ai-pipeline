import { spawn } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** @param {{argv:string[],limitPatterns?:string[],timeoutMs?:number,outputFile?:string}} gateway @param {{model:string,effort?:string,prompt:string,attemptDir?:string,attachments?:string[]}} request */
export async function execGateway(gateway, request) {
  const temporaryAttemptDir = request.attemptDir
    ? undefined
    : await mkdtemp(path.join(os.tmpdir(), "aip-exec-"));
  const attemptDir = request.attemptDir ?? temporaryAttemptDir;
  const workdir = path.resolve(attemptDir, "work");
  await rm(workdir, { recursive: true, force: true });
  await mkdir(workdir, { recursive: true });
  for (const dir of request.attachments ?? []) {
    for (const name of await readdir(dir)) await link(path.join(dir, name), path.join(workdir, name));
  }
  const argv = gateway.argv.map((value) =>
    value.replaceAll("{model}", request.model).replaceAll(
      "{effort}",
      request.effort ?? "",
    ).replaceAll("{workdir}", workdir)
  );
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: workdir,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let stdinError;
      let timedOut = false;
      let killTimer;
      const timeoutTimer = gateway.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        }, gateway.timeoutMs);
      const clearTimers = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
      };
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.stdin.on("error", (error) => {
        // A child that exits before consuming stdin closes the pipe. Its exit
        // status and output still determine whether this is a gateway limit.
        if (error.code !== "EPIPE") stdinError = error;
      });
      child.on("error", (error) => {
        clearTimers();
        reject(error);
      });
      child.on("close", async (code) => {
        clearTimers();
        if (timedOut) {
          const error = /** @type {any} */ (new Error(
            `exec gateway timed out after ${gateway.timeoutMs}ms`,
          ));
          error.kind = "transient";
          return reject(error);
        }
        const output = `${stdout}\n${stderr}`;
        if (code !== 0 &&
          (gateway.limitPatterns ?? []).some((pattern) =>
            output.toLowerCase().includes(pattern.toLowerCase())
          )
        ) {
          const error = /** @type {any} */ (new Error(
            "limit: CLI output matched limitPatterns",
          ));
          error.kind = "limit";
          return reject(error);
        }
        if (code !== 0) {
          return reject(new Error(`exec gateway exited ${code}: ${stderr}`));
        }
        if (stdinError) return reject(stdinError);
        let text = stdout;
        if (gateway.outputFile) {
          try {
            const fileText = await readFile(
              path.resolve(workdir, gateway.outputFile),
              "utf8",
            );
            if (fileText.trim().length > 0) text = fileText;
          } catch (error) {
            if (error.code !== "ENOENT") return reject(error);
          }
        }
        if (!text.trim()) {
          const error = /** @type {any} */ (new Error("empty response"));
          error.kind = "transient";
          return reject(error);
        }
        resolve({
          text,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        });
      });
      child.stdin.end(request.prompt);
    });
  } finally {
    if (temporaryAttemptDir) {
      await rm(temporaryAttemptDir, { recursive: true, force: true });
    }
  }
}
