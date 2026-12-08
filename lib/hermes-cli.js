import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPromptWithPreamble, logSessionSpawn } from "./claude-cli.js";
import { assertRecipientNameAvailable } from "./antigravity.js";
import { formatExecError } from "./exec-utils.js";
import { DEFAULT_DEADDROP_DIR, formatLocalISO } from "./messages.js";
import { findBlockingPattern } from "./model-policy.js";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "./settings-server.js";

export const DEFAULT_HERMES_BLOCKED_MODELS = ["*sonnet*"];
export const HERMES_MODEL_REGEX = /^[a-z0-9][a-z0-9._/:-]{0,99}$/;
export const HERMES_TIMEOUT_MS = 30 * 60 * 1000;

const activeHermesWakes = new Set();

/**
 * Resolves the `hermes` CLI executable.
 * Precedence:
 *   1. env.DEADDROP_HERMES_PATH
 *   2. agentConfig.cli_path / agentConfig.hermes_path (or config.agents.hermes.*)
 *   3. `hermes` found on env.PATH
 *   4. `~/.local/bin/hermes`
 */
export function resolveHermesExecutable({
  agentConfig,
  config,
  env = process.env,
  homeDir = os.homedir(),
  pathExistsFn = fs.existsSync,
  accessSyncFn = fs.accessSync
} = {}) {
  const checkCandidate = (candidate, label) => {
    const trimmed = candidate.trim();
    if (trimmed.startsWith("-")) {
      throw new Error(`Invalid ${label} '${trimmed}': must not start with '-'`);
    }
    return trimmed;
  };

  if (env.DEADDROP_HERMES_PATH && env.DEADDROP_HERMES_PATH.trim()) {
    return checkCandidate(env.DEADDROP_HERMES_PATH, "DEADDROP_HERMES_PATH");
  }

  const resolvedAgentConfig = agentConfig || config?.agents?.hermes;
  const configuredPath = resolvedAgentConfig?.cli_path || resolvedAgentConfig?.hermes_path;
  if (configuredPath && typeof configuredPath === "string" && configuredPath.trim()) {
    return checkCandidate(configuredPath, "agents.hermes.cli_path");
  }

  const isExecutable = (candidate) => {
    try {
      if (!pathExistsFn(candidate)) return false;
      if (accessSyncFn) accessSyncFn(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "hermes");
    if (isExecutable(candidate)) return candidate;
  }

  const localBin = path.join(homeDir, ".local", "bin", "hermes");
  if (isExecutable(localBin)) return localBin;

  throw new Error(
    "Hermes CLI executable not found.\n" +
    "Searched: DEADDROP_HERMES_PATH, agents.hermes.cli_path, PATH, and ~/.local/bin/hermes\n" +
    "Please ensure Hermes is installed or set DEADDROP_HERMES_PATH in your environment."
  );
}

/**
 * Validates an optional Hermes model string against the allowed character set
 * and `agents.hermes.blocked_models` (defaulting to `["*sonnet*"]`).
 * Returns null if `model` is omitted so Hermes uses its own default.
 */
export function validateHermesModel(model, { config } = {}) {
  if (model === undefined || model === null) return null;
  if (typeof model !== "string" || !HERMES_MODEL_REGEX.test(model)) {
    throw new Error(
      `Invalid model '${model}': must match ${HERMES_MODEL_REGEX}`
    );
  }

  const hermesCfg = config?.agents?.hermes;
  const blocked = Array.isArray(hermesCfg?.blocked_models)
    ? hermesCfg.blocked_models
    : DEFAULT_HERMES_BLOCKED_MODELS;

  const matched = findBlockingPattern(model, blocked, "agents.hermes.blocked_models");
  if (matched) {
    throw new Error(
      `Model '${model}' is blocked by agents.hermes.blocked_models (matched '${matched}')`
    );
  }

  return model;
}

/**
 * Validates a folder path for `hermes --in DIR`.
 */
export function validateHermesFolder(folder) {
  if (!folder || typeof folder !== "string" || !folder.trim()) {
    throw new Error("Missing required parameter: 'folder'");
  }
  const trimmed = folder.trim();
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid folder '${trimmed}': must not start with '-'`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`Invalid folder '${trimmed}': must be an absolute path`);
  }
  if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    throw new Error(`Folder does not exist or is not a directory: '${trimmed}'`);
  }
  return trimmed;
}

/**
 * Builds argv for `hermes -z <prompt> --in <folder> [-m <model>] [--usage-file <path>]`.
 * Never passes --yolo, --accept-hooks, --ignore-rules, or --ignore-user-config.
 */
export function buildHermesStartArgs({ fullPrompt, folder, model, usageFile }) {
  const args = ["-z", fullPrompt, "--in", folder];
  if (model) {
    args.push("-m", model);
  }
  if (usageFile) {
    args.push("--usage-file", usageFile);
  }
  return args;
}

/**
 * Builds argv for `hermes --resume <sessionId> -z <nudge>`.
 */
export function buildHermesResumeArgs({ sessionId, nudge }) {
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.trim().startsWith("-")) {
    throw new Error(`Invalid sessionId '${sessionId}': must not be empty or start with '-'`);
  }
  return ["--resume", sessionId.trim(), "-z", nudge];
}

/**
 * Extracts `session_id` from a Hermes `--usage-file` JSON file.
 * Returns null if the file is missing, invalid, or has no non-empty session_id.
 */
export function readSessionIdFromUsageFile(usageFile) {
  try {
    const raw = fs.readFileSync(usageFile, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.session_id === "string" && parsed.session_id.trim()) {
      return parsed.session_id.trim();
    }
  } catch {
    // Missing or unreadable usage file means no session_id was recorded.
  }
  return null;
}

/**
 * Starts a Hermes session asynchronously as a detached child process and
 * returns immediately with `{ status: "started", pid, usageFile, folder, model, register_as }`.
 * When the child exits, reads `session_id` from `usageFile`, optionally registers
 * the recipient in `.config.json`, and appends an entry to `.sessions.jsonl`.
 */
export function startHermesSession({
  folder,
  prompt,
  model,
  register_as,
  from,
  deaddropDir = DEFAULT_DEADDROP_DIR,
  config,
  execFileFn = execFile,
  timeoutMs = HERMES_TIMEOUT_MS,
  onExit
} = {}) {
  const resolvedFolder = validateHermesFolder(folder);
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Missing required parameter: 'prompt'");
  }

  let registerName = null;
  if (register_as !== undefined && register_as !== null) {
    registerName = typeof register_as === "string" ? register_as.trim() : register_as;
    assertRecipientNameAvailable(registerName, { deaddropDir });
  }

  const activeConfig = config || loadConfig(deaddropDir);
  const resolvedModel = validateHermesModel(model, { config: activeConfig });
  const hermesPath = resolveHermesExecutable({ config: activeConfig });

  const sender = from || "unknown";
  const fullPrompt = buildPromptWithPreamble({ prompt, from: sender });
  const usageFile = path.join(
    os.tmpdir(),
    `deaddrop-hermes-usage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  );
  const args = buildHermesStartArgs({
    fullPrompt,
    folder: resolvedFolder,
    model: resolvedModel,
    usageFile
  });

  const child = execFileFn(
    hermesPath,
    args,
    { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
    (err, stdout, stderr) => {
      const sessionId = readSessionIdFromUsageFile(usageFile);
      try {
        if (fs.existsSync(usageFile)) fs.unlinkSync(usageFile);
      } catch {
        // Best-effort cleanup of temp usage file.
      }

      let registeredAs = null;
      let registerError = null;
      const pid = child?.pid ?? null;

      if (sessionId) {
        if (registerName) {
          try {
            assertRecipientNameAvailable(registerName, { deaddropDir });
            saveConfig(deaddropDir, {
              [registerName]: {
                wake_on_mail: true,
                wake_method: "hermes",
                session_id: sessionId
              }
            });
            registeredAs = registerName;
          } catch (regErr) {
            registerError = regErr.message;
            console.error(`[Dead Drop] Failed to register Hermes recipient '${registerName}': ${regErr.message}`);
          }
        }

        logSessionSpawn({
          deaddropDir,
          entry: {
            time: formatLocalISO(new Date()),
            launcher: "hermes",
            from: sender,
            folder: resolvedFolder,
            model: resolvedModel,
            session_id: sessionId,
            pid,
            register_as: registeredAs,
            prompt: fullPrompt
          }
        });
      } else {
        const failureDetail = err ? formatExecError(err, stdout, stderr) : "no session_id in usage file";
        console.error(
          `[Dead Drop] Hermes session (PID: ${pid ?? "unknown"}) exited without a session_id (${failureDetail}). Skipping registration.`
        );
        logSessionSpawn({
          deaddropDir,
          entry: {
            time: formatLocalISO(new Date()),
            launcher: "hermes",
            from: sender,
            folder: resolvedFolder,
            model: resolvedModel,
            session_id: null,
            pid,
            register_as: null,
            failed: true,
            error: failureDetail,
            prompt: fullPrompt
          }
        });
      }

      if (typeof onExit === "function") {
        onExit({ sessionId, registeredAs, registerError, err });
      }
    }
  );

  if (typeof child?.unref === "function") {
    child.unref();
  }

  return {
    status: "started",
    pid: child?.pid ?? null,
    usageFile,
    folder: resolvedFolder,
    model: resolvedModel,
    register_as: registerName
  };
}

/**
 * Returns true if a `--resume` wake is currently running for `sessionId`.
 */
export function isHermesWakeActive(sessionId) {
  return activeHermesWakes.has(sessionId);
}

/**
 * Wakes a registered Hermes session via `hermes --resume <sessionId> -z "<nudge>"`
 * (fire-and-forget). Never runs two `--resume` calls on the same session at once.
 */
export function wakeViaHermes({
  config,
  agentConfig,
  to,
  from,
  filename,
  execFileFn = execFile,
  timeoutMs = HERMES_TIMEOUT_MS,
  onExit
} = {}) {
  const rawId = agentConfig?.session_id;
  if (!rawId || typeof rawId !== "string" || !rawId.trim() || rawId.trim().startsWith("-")) {
    console.error(`[Dead Drop] Warning: session_id is missing or invalid for Hermes agent '${to}'. Skipping wake-up.`);
    return Promise.resolve({ woke: false, reason: `session_id missing or invalid for agent '${to}'` });
  }
  const sessionId = rawId.trim();

  if (activeHermesWakes.has(sessionId)) {
    const reason = `Wake already in progress for Hermes session '${sessionId}'`;
    console.error(`[Dead Drop] Skipping wake for '${to}': ${reason}.`);
    return Promise.resolve({ woke: false, reason });
  }

  let hermesPath;
  try {
    hermesPath = resolveHermesExecutable({ agentConfig, config });
  } catch (err) {
    console.error(`[Dead Drop] Warning: ${err.message}`);
    return Promise.resolve({ woke: false, reason: err.message });
  }

  const wakeText = `New Dead Drop mail from ${from}: ${filename}. Read it with read_messages.`;
  const args = buildHermesResumeArgs({ sessionId, nudge: wakeText });

  activeHermesWakes.add(sessionId);
  const child = execFileFn(
    hermesPath,
    args,
    { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
    (err, stdout, stderr) => {
      activeHermesWakes.delete(sessionId);
      if (err) {
        console.error(
          `[Dead Drop] Warning: hermes --resume failed for '${to}' (${sessionId}): ${formatExecError(err, stdout, stderr)}`
        );
      } else {
        console.error(`[Dead Drop] Hermes wake completed for '${to}' (${sessionId})`);
      }
      if (typeof onExit === "function") {
        onExit({ err, stdout, stderr });
      }
    }
  );

  if (typeof child?.unref === "function") {
    child.unref();
  }

  console.error(`[Dead Drop] Started Hermes wake for '${to}' (session ${sessionId}, PID: ${child?.pid ?? "unknown"})`);
  return Promise.resolve({ woke: true, sessionId, pid: child?.pid ?? null });
}
