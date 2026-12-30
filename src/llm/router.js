import os from "node:os";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { openaiChat } from "./gateways/openai-chat.js";
import { execGateway } from "./gateways/exec.js";
import { atomicJson, exists, readJson } from "../io/files.js";
import { acquireLease } from "../engine/lease.js";
import { log } from "../io/log.js";
import { checkAccept, recordRejected } from "./accept.js";

const DEFAULT_COOLDOWN = 60 * 60 * 1000;
const activeCalls = new Map();
const cooldownPath = () =>
  process.env.AIP_COOLDOWN_PATH ??
    path.join(os.homedir(), ".cache", "ai-pipeline", "cooldown.json");

/** @param {{route:string,prompt:string,routes:Record<string,Array<{gateway:string,model:string,effort?:string}>>,gateways:Record<string,any>,attemptDir?:string,attachments?:string[],accept?:{json?:true,pattern?:string},runId?:string,stepId?:string}} options */
export async function routeLlm({ route, prompt, routes, gateways, fallbacks = {}, attemptDir, attachments, accept, runId, stepId, now = () => Date.now() }) {
  const routeEntries = routes[route];
  let entries = routeEntries?.length
    ? expandRouteEntries(routeEntries, fallbacks)
    : routeEntries;
  if (!entries?.length) throw new Error(`unknown route: ${route}`);
  const originalEntries = entries;
  const callTime = now();
  const reordered = entries.filter((entry) => !isPeak(gateways[entry.gateway]?.peakHours, callTime))
    .concat(entries.filter((entry) => isPeak(gateways[entry.gateway]?.peakHours, callTime)));
  if (reordered[0] !== originalEntries[0]) {
    log("INFO", "route_offpeak_order", {
      route,
      gateways: reordered.map((entry) => entry.gateway).join(","),
    });
  }
  entries = reordered;
  const tried = [];
  const transientEntries = new Set();
  let lastTransientError;
  const rejections = new Map();
  let rejectedCount = 0;
  for (;;) {
    const cooldowns = await loadCooldowns();
    const available = entries.filter((entry) =>
      (cooldowns[entry.gateway] ?? 0) <= Date.now() &&
      !transientEntries.has(entryKey(entry))
    );
    if (!available.length) {
      const cooling = entries.filter((entry) => (cooldowns[entry.gateway] ?? 0) > Date.now());
      if (!cooling.length && lastTransientError) {
        lastTransientError.tried = tried;
        throw lastTransientError;
      }
      const next = Math.min(
        ...cooling.map((entry) => cooldowns[entry.gateway]),
      );
      const waitMs = Math.max(0, next - Date.now());
      log("WARN", "route_wait", {
        route,
        cooldowns: entries.map((entry) =>
          `${entry.gateway}=${new Date(cooldowns[entry.gateway] ?? 0).toISOString()}`
        ).join(","),
        waitMs,
      });
      await delay(waitMs);
      continue;
    }
    const queue = [...available];
    while (queue.length) {
      const entry = queue.shift();
      const gateway = gateways[entry.gateway];
      if (!gateway) throw new Error(`unknown gateway: ${entry.gateway}`);
      try {
        const invoke = async () => {
          const latest = await loadCooldowns();
          if ((latest[entry.gateway] ?? 0) > Date.now()) {
            const skipped = new Error("gateway entered cooldown while waiting");
            skipped.kind = "cooldown";
            throw skipped;
          }
          try {
            return await (gateway.kind === "openai-chat"
              ? openaiChat(gateway, { ...entry, prompt })
              : gateway.kind === "exec"
              ? execGateway(gateway, { ...entry, prompt, attemptDir, attachments })
              : Promise.reject(new Error(`unsupported gateway kind: ${gateway.kind}`)));
          } catch (error) {
            if (error.kind === "limit") {
              const duration = error.retryAfterMs ?? gateway.cooldownMs ?? DEFAULT_COOLDOWN;
              const file = cooldownPath();
              await mkdir(path.dirname(file), { recursive: true });
              const release = await acquireCooldownLease(`${file}.lease`);
              try {
                const latest = await loadCooldowns();
                latest[entry.gateway] = Math.max(
                  latest[entry.gateway] ?? 0,
                  Date.now() + duration,
                );
                await atomicJson(file, latest);
                error.cooldownUntil = latest[entry.gateway];
              } finally {
                await release();
              }
            }
            throw error;
          }
        };
        const result = gateway.kind === "openai-chat"
          ? await withParallel(
            entry.gateway,
            gateway.maxParallel,
            invoke,
          )
          : gateway.kind === "exec"
          ? await withParallel(
            entry.gateway,
            gateway.maxParallel,
            invoke,
          )
          : (() => {
            throw new Error(`unsupported gateway kind: ${gateway.kind}`);
          })();
        const reason = accept ? checkAccept(accept, result.text).reason : undefined;
        if (reason) {
          const file = await recordRejected({
            dir: attemptDir, number: ++rejectedCount, response: result.text, reason,
            runId, stepId, gateway: entry.gateway, model: entry.model,
          });
          tried.push({
            gateway: entry.gateway,
            model: entry.model,
            effort: entry.effort,
            result: "rejected",
            error: reason,
            ...(result.usage ? { usage: result.usage } : {}),
          });
          const key = entryKey(entry);
          rejections.set(key, (rejections.get(key) ?? 0) + 1);
          if (rejections.get(key) < 2) {
            queue.unshift(entry);
          } else {
            transientEntries.add(key);
            lastTransientError = Object.assign(new Error(
              `response does not match accept: ${reason}${file ? `; saved to ${file}` : ""}`,
            ), { kind: "transient" });
          }
          continue;
        }
        tried.push({
          gateway: entry.gateway,
          model: entry.model,
          effort: entry.effort,
          result: "success",
          ...(result.usage ? { usage: result.usage } : {}),
        });
        return {
          ...result,
          gateway: entry.gateway,
          model: entry.model,
          effort: entry.effort,
          tried,
        };
      } catch (error) {
        if (error.kind === "cooldown") continue;
        if (error.kind === "transient") {
          transientEntries.add(entryKey(entry));
          lastTransientError = error;
          tried.push({
            gateway: entry.gateway,
            model: entry.model,
            effort: entry.effort,
            result: "transient",
            error: error.message,
            ...(error.usage ? { usage: error.usage } : {}),
          });
          log("WARN", "gateway_transient", {
            gateway: entry.gateway,
            model: entry.model,
            error: error.message,
          });
          continue;
        }
        if (error.kind !== "limit") {
          tried.push({
            gateway: entry.gateway,
            model: entry.model,
            effort: entry.effort,
            result: "failed",
            error: error.message,
            ...(error.usage ? { usage: error.usage } : {}),
          });
          error.tried = tried;
          throw error;
        }
        log("WARN", "gateway_limited", {
          gateway: entry.gateway,
          model: entry.model,
          cooldownUntil: new Date(error.cooldownUntil).toISOString(),
        });
        tried.push({
          gateway: entry.gateway,
          model: entry.model,
          effort: entry.effort,
          result: "limit",
          retryAfterMs: error.retryAfterMs,
          ...(error.usage ? { usage: error.usage } : {}),
        });
      }
    }
  }
}

function entryKey(entry) {
  return JSON.stringify([entry.gateway, entry.model, entry.effort]);
}

export function isPeak(peakHours, dateOrMillis) {
  if (!peakHours?.length) return false;
  const date = dateOrMillis instanceof Date ? dateOrMillis : new Date(dateOrMillis);
  const day = date.getUTCDay();
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  return peakHours.some(({ days, start, end }) => {
    const startMinute = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
    const endMinute = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
    return startMinute < endMinute
      ? days.includes(day) && minute >= startMinute && minute < endMinute
      : minute >= startMinute && days.includes(day) || minute < endMinute && days.includes((day + 6) % 7);
  });
}

export function validatePeakHours(gateways) {
  for (const [name, gateway] of Object.entries(gateways)) {
    if (gateway.peakHours === undefined) continue;
    if (!Array.isArray(gateway.peakHours)) throw new Error(`gateway ${name} peakHours must be an array`);
    for (const window of gateway.peakHours) {
      if (!window || typeof window !== "object" || Array.isArray(window) ||
        !Array.isArray(window.days) ||
        window.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
        !validUtcTime(window.start) || !validUtcTime(window.end)) {
        throw new Error(`invalid peakHours for gateway ${name}`);
      }
    }
  }
}

function validUtcTime(value) {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function expandRouteEntries(entries, fallbacks) {
  const expanded = [];
  const seen = new Set();
  for (const entry of entries) {
    const alternatives = fallbacks[`${entry.gateway}:${entry.model}`] ?? [];
    for (const candidate of [entry, ...alternatives.map((alternative) => ({
      ...alternative,
      effort: alternative.effort ?? entry.effort,
    }))]) {
      const key = JSON.stringify([candidate.gateway, candidate.model, candidate.effort]);
      if (!seen.has(key)) {
        seen.add(key);
        expanded.push(candidate);
      }
    }
  }
  return expanded;
}
async function loadCooldowns() {
  const file = cooldownPath();
  return await exists(file) ? readJson(file) : {};
}
async function acquireCooldownLease(file) {
  for (;;) {
    try {
      return await acquireLease(file);
    } catch (error) {
      if (!error.message.startsWith("run is leased:")) throw error;
      await delay(10);
    }
  }
}
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withParallel(id, limit, action) {
  if (!limit || limit < 1) return action();
  const current = activeCalls.get(id) ?? { count: 0, waiting: [] };
  if (current.count >= limit) {
    await new Promise((resolve) => current.waiting.push(resolve));
  }
  current.count += 1;
  activeCalls.set(id, current);
  try {
    return await action();
  } finally {
    current.count -= 1;
    current.waiting.shift()?.();
  }
}
