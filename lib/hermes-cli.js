import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPromptWithPreamble, logSessionSpawn } from "./claude-cli.js";
import { assertRecipientNameAvailable } from "./antigravity.js";
import { formatExecError } from "./exec-utils.js";
import { DEFAULT_DEADDROP_DIR, ensureDirectory, formatLocalISO } from "./messages.js";
import { findBlockingPattern } from "./model-policy.js";
import { loadConfig, readConfigFromDisk, removeAgentConfig, saveConfig } from "./settings-server.js";

export const DEFAULT_HERMES_BLOCKED_MODELS = ["*sonnet*"];
export const DEFAULT_HERMES_MODEL = "anthropic/claude-haiku-5.5";
export const DEFAULT_HERMES_PROVIDER = "nous";
export const DEFAULT_HERMES_REASONING = "medium";
export const DEFAULT_HERMES_TOOLSETS = ["deaddrop"];
export const HERMES_MODEL_REGEX = /^[a-z0-9][a-z0-9._/:-]{0,99}$/;
export const HERMES_TIMEOUT_MS = 30 * 60 * 1000;
export const HERMES_WAKE_MAX_BUFFER = 10 * 1024 * 1024;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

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
 * Validates a Hermes model string against the allowed character set
 * and `agents.hermes.blocked_models` (defaulting to `["*sonnet*"]`).
 * Defaults to `agents.hermes.default_model` (`anthropic/claude-haiku-5.5`) when omitted.
 * Fails closed if `agents.hermes.blocked_models` is defined but not an array of non-empty strings.
 */
export function validateHermesModel(model, { config } = {}) {
  const hermesCfg = config?.agents?.hermes;
  const resolved = (model === undefined || model === null)
    ? (hermesCfg?.default_model === undefined ? DEFAULT_HERMES_MODEL : hermesCfg.default_model)
    : model;

  if (typeof resolved !== "string" || !HERMES_MODEL_REGEX.test(resolved)) {
    throw new Error(
      `Invalid model '${resolved}': must match ${HERMES_MODEL_REGEX}`
    );
  }

  const blocked = hermesCfg?.blocked_models === undefined
    ? DEFAULT_HERMES_BLOCKED_MODELS
    : hermesCfg.blocked_models;

  const matched = findBlockingPattern(resolved, blocked, "agents.hermes.blocked_models");
  if (matched) {
    throw new Error(
      `Model '${resolved}' is blocked by agents.hermes.blocked_models (matched '${matched}')`
    );
  }

  return resolved;
}

/**
 * Validates a Hermes provider string, defaulting to `agents.hermes.default_provider` (`nous`).
 */
export function validateHermesProvider(provider, { config } = {}) {
  const hermesCfg = config?.agents?.hermes;
  const raw = provider === undefined
    ? (hermesCfg?.default_provider === undefined ? DEFAULT_HERMES_PROVIDER : hermesCfg.default_provider)
    : provider;
  if (typeof raw !== "string" || !raw.trim() || raw.trim().startsWith("-") || /\s/.test(raw.trim())) {
    throw new Error(`Invalid Hermes provider '${raw}': must be a non-empty string not starting with '-'`);
  }
  return raw.trim();
}

/**
 * Validates a Hermes reasoning effort string, defaulting to `agents.hermes.default_reasoning` (`medium`).
 */
export function validateHermesReasoning(reasoning, { config } = {}) {
  const hermesCfg = config?.agents?.hermes;
  const raw = reasoning === undefined
    ? (hermesCfg?.default_reasoning === undefined ? DEFAULT_HERMES_REASONING : hermesCfg.default_reasoning)
    : reasoning;
  if (typeof raw !== "string" || !raw.trim() || raw.trim().startsWith("-") || /\s/.test(raw.trim())) {
    throw new Error(`Invalid Hermes reasoning '${raw}': must be a non-empty string not starting with '-'`);
  }
  return raw.trim();
}

/**
 * Validates `agents.hermes.toolsets` (defaulting to `["deaddrop"]`).
 * Fails closed if not a non-empty array of safe toolset names (rejects `all`, `*`, and leading `-`).
 */
export function validateHermesToolsets(toolsets, { config } = {}) {
  const hermesCfg = config?.agents?.hermes;
  const raw = toolsets === undefined
    ? (hermesCfg?.toolsets === undefined ? DEFAULT_HERMES_TOOLSETS : hermesCfg.toolsets)
    : toolsets;

  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("agents.hermes.toolsets must be a non-empty array of strings");
  }

  const normalized = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("agents.hermes.toolsets must be a non-empty array of strings");
    }
    const trimmed = item.trim();
    if (trimmed.startsWith("-")) {
      throw new Error(`Invalid toolset '${trimmed}': must not start with '-'`);
    }
    if (trimmed.includes(",") || /\s/.test(trimmed)) {
      throw new Error(`Invalid toolset '${trimmed}': must be a single toolset name`);
    }
    if (trimmed.toLowerCase() === "all" || trimmed === "*") {
      throw new Error(`Toolset '${trimmed}' is not allowed: unattended Hermes sessions must use an explicit restricted toolset list`);
    }
    normalized.push(trimmed);
  }
  return normalized;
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
 * Builds argv for `hermes -z <prompt> --in <folder> -m <model> --provider <provider> --reasoning <reasoning> -t <toolsets> [--usage-file <path>]`.
 * Never passes --yolo, --accept-hooks, --ignore-rules, or --ignore-user-config.
 */
export function buildHermesStartArgs({ fullPrompt, folder, model, provider, reasoning, toolsets, usageFile }) {
  const args = ["-z", fullPrompt, "--in", folder];
  if (model) {
    args.push("-m", model);
  }
  if (provider) {
    args.push("--provider", provider);
  }
  if (reasoning) {
    args.push("--reasoning", reasoning);
  }
  if (Array.isArray(toolsets) && toolsets.length > 0) {
    args.push("-t", toolsets.join(","));
  }
  if (usageFile) {
    args.push("--usage-file", usageFile);
  }
  return args;
}

/**
 * Builds argv for `hermes --resume <sessionId> -z <nudge> [-m <model>] [--provider <provider>] [--reasoning <reasoning>] [-t <toolsets>]`.
 */
export function buildHermesResumeArgs({ sessionId, nudge, model, provider, reasoning, toolsets }) {
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.trim().startsWith("-")) {
    throw new Error(`Invalid sessionId '${sessionId}': must not be empty or start with '-'`);
  }
  const args = ["--resume", sessionId.trim(), "-z", nudge];
  if (model) {
    args.push("-m", model);
  }
  if (provider) {
    args.push("--provider", provider);
  }
  if (reasoning) {
    args.push("--reasoning", reasoning);
  }
  if (Array.isArray(toolsets) && toolsets.length > 0) {
    args.push("-t", toolsets.join(","));
  }
  return args;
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

function releaseHermesReservation(deaddropDir, registerName) {
  if (!registerName) return;
  try {
    const onDisk = readConfigFromDisk(deaddropDir);
    const existing = onDisk.status === "ok" ? onDisk.config?.agents?.[registerName] : null;
    if (existing && existing.wake_method === "hermes" && existing.session_id === null) {
      removeAgentConfig(deaddropDir, registerName);
    }
  } catch {
    // Best-effort cleanup of reservation.
  }
}

function finalizeHermesSession({
  deaddropDir,
  usageFile,
  registerName,
  sender,
  folder,
  model,
  provider,
  reasoning,
  toolsets,
  pid,
  prompt,
  err,
  timedOut = false
}) {
  const sessionId = readSessionIdFromUsageFile(usageFile);
  try {
    if (usageFile && fs.existsSync(usageFile)) fs.unlinkSync(usageFile);
  } catch {
    // Best-effort cleanup of temp usage file.
  }

  let registeredAs = null;
  let registerError = null;

  if (sessionId) {
    if (registerName) {
      try {
        saveConfig(deaddropDir, {
          [registerName]: {
            wake_on_mail: true,
            wake_method: "hermes",
            session_id: sessionId,
            pending_pid: null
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
        status: "completed",
        from: sender,
        folder,
        model,
        provider,
        reasoning,
        toolsets,
        usage_file: usageFile,
        session_id: sessionId,
        pid,
        register_as: registeredAs,
        prompt
      }
    });
  } else {
    releaseHermesReservation(deaddropDir, registerName);
    const failureDetail = err ? formatExecError(err, "", "") : "no session_id in usage file";
    console.error(
      `[Dead Drop] Hermes session (PID: ${pid ?? "unknown"}) exited without a session_id (${failureDetail}). Skipping registration.`
    );
    logSessionSpawn({
      deaddropDir,
      entry: {
        time: formatLocalISO(new Date()),
        launcher: "hermes",
        status: "failed",
        from: sender,
        folder,
        model,
        provider,
        reasoning,
        toolsets,
        usage_file: usageFile,
        session_id: null,
        pid,
        register_as: null,
        failed: true,
        ...(timedOut ? { timed_out: true } : {}),
        error: failureDetail,
        prompt
      }
    });
  }

  return { sessionId, registeredAs, registerError, err: err || null, timedOut };
}

/**
 * Reconciles any `status: "pending"` Hermes entries in `.sessions.jsonl` whose PID has exited
 * (e.g. after an MCP server restart). Returns the number of entries reconciled.
 */
export function reconcilePendingHermesSessions({ deaddropDir = DEFAULT_DEADDROP_DIR } = {}) {
  const sessionsLogPath = path.join(deaddropDir, ".sessions.jsonl");
  if (!fs.existsSync(sessionsLogPath)) return 0;

  let lines;
  try {
    lines = fs.readFileSync(sessionsLogPath, "utf8").split("\n").filter((l) => l.trim());
  } catch {
    return 0;
  }

  const entries = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Ignore malformed lines.
    }
  }

  const finalizedUsageFiles = new Set();
  for (const entry of entries) {
    if (entry.launcher === "hermes" && entry.usage_file && entry.status !== "pending") {
      finalizedUsageFiles.add(entry.usage_file);
    }
  }

  let reconciled = 0;
  for (const entry of entries) {
    if (entry.launcher !== "hermes" || entry.status !== "pending" || !entry.usage_file) {
      continue;
    }
    if (finalizedUsageFiles.has(entry.usage_file)) {
      continue;
    }
    if (isPidAlive(entry.pid)) {
      continue;
    }
    finalizeHermesSession({
      deaddropDir,
      usageFile: entry.usage_file,
      registerName: entry.register_as || null,
      sender: entry.from || "unknown",
      folder: entry.folder || null,
      model: entry.model || null,
      provider: entry.provider || null,
      reasoning: entry.reasoning || null,
      toolsets: entry.toolsets || null,
      pid: entry.pid ?? null,
      prompt: entry.prompt || null,
      err: null
    });
    finalizedUsageFiles.add(entry.usage_file);
    reconciled++;
  }

  return reconciled;
}

/**
 * Starts a Hermes session asynchronously as a detached child process (`stdio: "ignore"`)
 * and returns immediately with `{ status: "started", pid, usageFile, folder, model, provider, reasoning, toolsets, register_as }`.
 * Writes a pending entry to `.sessions.jsonl` at start; when the child exits (or on reconciliation),
 * reads `session_id` from `usageFile`, optionally registers the recipient in `.config.json`,
 * and logs completion to `.sessions.jsonl`.
 */
export function startHermesSession({
  folder,
  prompt,
  model,
  register_as,
  from,
  deaddropDir = DEFAULT_DEADDROP_DIR,
  config,
  spawnFn = spawn,
  timeoutMs = HERMES_TIMEOUT_MS,
  onExit
} = {}) {
  reconcilePendingHermesSessions({ deaddropDir });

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
  const resolvedProvider = validateHermesProvider(undefined, { config: activeConfig });
  const resolvedReasoning = validateHermesReasoning(undefined, { config: activeConfig });
  const resolvedToolsets = validateHermesToolsets(undefined, { config: activeConfig });
  const hermesPath = resolveHermesExecutable({ config: activeConfig });

  const sender = from || "unknown";
  const promptWithIdentity = registerName
    ? `${prompt}\n\n[Dead Drop Identity] Your Dead Drop recipient name is "${registerName}". When reading or replying to mail for this session, pass for: "${registerName}" to read_messages and from: "${registerName}" to send_message.`
    : prompt;
  const fullPrompt = buildPromptWithPreamble({ prompt: promptWithIdentity, from: sender });
  const usageFile = path.join(
    os.tmpdir(),
    `deaddrop-hermes-usage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  );
  const args = buildHermesStartArgs({
    fullPrompt,
    folder: resolvedFolder,
    model: resolvedModel,
    provider: resolvedProvider,
    reasoning: resolvedReasoning,
    toolsets: resolvedToolsets,
    usageFile
  });

  const child = spawnFn(hermesPath, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, HERMES_SESSION_SOURCE: "cli" }
  });
  const pid = child?.pid ?? null;

  if (registerName) {
    saveConfig(deaddropDir, {
      [registerName]: {
        wake_on_mail: false,
        wake_method: "hermes",
        session_id: null,
        pending_pid: pid
      }
    });
  }

  logSessionSpawn({
    deaddropDir,
    entry: {
      time: formatLocalISO(new Date()),
      launcher: "hermes",
      status: "pending",
      from: sender,
      folder: resolvedFolder,
      model: resolvedModel,
      provider: resolvedProvider,
      reasoning: resolvedReasoning,
      toolsets: resolvedToolsets,
      usage_file: usageFile,
      pid,
      register_as: registerName,
      prompt: fullPrompt
    }
  });

  let finalized = false;
  let watchdog = null;
  const handleDone = (err, { timedOut = false } = {}) => {
    if (finalized) return;
    finalized = true;
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    const result = finalizeHermesSession({
      deaddropDir,
      usageFile,
      registerName,
      sender,
      folder: resolvedFolder,
      model: resolvedModel,
      provider: resolvedProvider,
      reasoning: resolvedReasoning,
      toolsets: resolvedToolsets,
      pid,
      prompt: fullPrompt,
      err,
      timedOut
    });
    if (typeof onExit === "function") {
      onExit(result);
    }
  };

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && Number.isInteger(pid) && pid > 0) {
    watchdog = setTimeout(() => {
      console.error(`[Dead Drop] Hermes session (PID: ${pid}) timed out after ${timeoutMs}ms; killing PID ${pid}.`);
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Process may have already exited.
      }
      handleDone(new Error(`Timed out after ${timeoutMs}ms`), { timedOut: true });
    }, timeoutMs);
    if (typeof watchdog.unref === "function") {
      watchdog.unref();
    }
  }

  if (typeof child?.on === "function") {
    child.on("error", (err) => handleDone(err));
    child.on("exit", (code, signal) => {
      const exitErr = (code !== 0 && code !== null) || signal
        ? new Error(`Process exited with code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}`)
        : null;
      handleDone(exitErr);
    });
  }

  if (typeof child?.unref === "function") {
    child.unref();
  }

  return {
    status: "started",
    pid,
    usageFile,
    folder: resolvedFolder,
    model: resolvedModel,
    provider: resolvedProvider,
    reasoning: resolvedReasoning,
    toolsets: resolvedToolsets,
    register_as: registerName
  };
}

function getHermesWakeLockPath(sessionId, deaddropDir = DEFAULT_DEADDROP_DIR) {
  const safeId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(deaddropDir, `.hermes-wake-${safeId}.lock`);
}

function readWakeLockPid(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return Number.isInteger(parsed?.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

function acquireHermesWakeLock(sessionId, deaddropDir = DEFAULT_DEADDROP_DIR) {
  ensureDirectory(deaddropDir);
  const lockPath = getHermesWakeLockPath(sessionId, deaddropDir);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({
          pid: process.pid,
          sessionId,
          startedAt: new Date().toISOString()
        }));
      } finally {
        fs.closeSync(fd);
      }
      return lockPath;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existingPid = readWakeLockPid(lockPath);
      if (isPidAlive(existingPid)) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another process may have already removed or replaced it.
      }
    }
  }
  return null;
}

function releaseHermesWakeLock(lockPath) {
  if (!lockPath) return;
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {
    // Best-effort lock cleanup.
  }
}

/**
 * Returns true if a `--resume` wake lock is currently active for `sessionId` in `deaddropDir`.
 * Cleans up stale locks left by dead PIDs.
 */
export function isHermesWakeActive(sessionId, { deaddropDir = DEFAULT_DEADDROP_DIR } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return false;
  const lockPath = getHermesWakeLockPath(sessionId.trim(), deaddropDir);
  if (!fs.existsSync(lockPath)) return false;
  const pid = readWakeLockPid(lockPath);
  if (isPidAlive(pid)) return true;
  releaseHermesWakeLock(lockPath);
  return false;
}

/**
 * Wakes a registered Hermes session via `hermes --resume <sessionId> -z "<nudge>"`
 * with the configured model, provider, reasoning, and toolsets.
 * Uses a lock file in `deaddropDir` so two processes cannot run `--resume` on the same session at once.
 */
export function wakeViaHermes({
  config,
  agentConfig,
  to,
  from,
  filename,
  deaddropDir = DEFAULT_DEADDROP_DIR,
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

  const activeConfig = config || loadConfig(deaddropDir);

  let hermesPath;
  let resolvedModel;
  let resolvedProvider;
  let resolvedReasoning;
  let resolvedToolsets;
  try {
    hermesPath = resolveHermesExecutable({ agentConfig, config: activeConfig });
    resolvedModel = validateHermesModel(null, { config: activeConfig });
    resolvedProvider = validateHermesProvider(undefined, { config: activeConfig });
    resolvedReasoning = validateHermesReasoning(undefined, { config: activeConfig });
    resolvedToolsets = validateHermesToolsets(undefined, { config: activeConfig });
  } catch (err) {
    console.error(`[Dead Drop] Warning: ${err.message}`);
    return Promise.resolve({ woke: false, reason: err.message });
  }

  const lockPath = acquireHermesWakeLock(sessionId, deaddropDir);
  if (!lockPath) {
    const reason = `Wake already in progress for Hermes session '${sessionId}'`;
    console.error(`[Dead Drop] Skipping wake for '${to}': ${reason}.`);
    return Promise.resolve({ woke: false, reason });
  }

  const wakeText = `New Dead Drop mail for '${to}' from ${from}: ${filename}. Read it with read_messages using for: "${to}", and reply with send_message using from: "${to}".`;
  const args = buildHermesResumeArgs({
    sessionId,
    nudge: wakeText,
    model: resolvedModel,
    provider: resolvedProvider,
    reasoning: resolvedReasoning,
    toolsets: resolvedToolsets
  });

  let child;
  try {
    child = execFileFn(
      hermesPath,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: HERMES_WAKE_MAX_BUFFER,
        env: { ...process.env, HERMES_SESSION_SOURCE: "cli" }
      },
      (err, stdout, stderr) => {
        releaseHermesWakeLock(lockPath);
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
  } catch (err) {
    releaseHermesWakeLock(lockPath);
    console.error(`[Dead Drop] Warning: failed to spawn hermes --resume for '${to}': ${err.message}`);
    return Promise.resolve({ woke: false, reason: err.message });
  }

  if (typeof child?.unref === "function") {
    child.unref();
  }

  console.error(`[Dead Drop] Started Hermes wake for '${to}' (session ${sessionId}, PID: ${child?.pid ?? "unknown"})`);
  return Promise.resolve({ woke: true, sessionId, pid: child?.pid ?? null });
}
