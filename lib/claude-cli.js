import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import {
  DEFAULT_DEADDROP_DIR,
  ensureDirectory,
  formatLocalISO
} from "./messages.js";
import { loadConfig, DEFAULT_CONFIG, DEFAULT_MODEL, saveConfig, removeAgentConfig } from "./settings-server.js";
import { assertRecipientNameAvailable } from "./antigravity.js";
import { findBlockingPattern } from "./model-policy.js";
import {
  stripAnsi,
  formatExecError,
  acquireSessionWakeLock,
  releaseSessionWakeLock,
  isSessionWakeActive
} from "./exec-utils.js";

// Re-exported so existing importers of claude-cli.js keep working.
export { stripAnsi, formatExecError };

export const DEFAULT_CLAUDE_ALLOWED_MODES = ["auto", "default", "acceptEdits", "plan"];
export const VALID_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const VALID_HANDOFF_MODES = ["desktop", "background"];
export const DEFAULT_CLAUDE_WAKE_MODEL = "haiku";
export const DEFAULT_CLAUDE_WAKE_BLOCKED_MODELS = ["*sonnet*"];

/**
 * Compares two semver version strings (e.g. "2.1.299" vs "2.1.99").
 * Returns positive if a > b, negative if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
  const parse = (v) => (v || "").split(".").map((part) => parseInt(part, 10) || 0);
  const pA = parse(a);
  const pB = parse(b);
  const len = Math.max(pA.length, pB.length);
  for (let i = 0; i < len; i++) {
    const numA = pA[i] || 0;
    const numB = pB[i] || 0;
    if (numA !== numB) return numA - numB;
  }
  return (a || "").localeCompare(b || "");
}

/**
 * Resolves the Claude Code CLI executable in order of precedence:
 * 1. env.DEADDROP_CLAUDE_PATH
 * 2. agents.claude.cli_path in .config.json
 * 3. claude found on PATH (walked manually, never using `which`)
 * 4. Newest (semver-sorted) match in ~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude
 * 
 * Throws a clear Error if no executable is found.
 */
export function resolveClaudeExecutable({
  agentConfig,
  config,
  env = process.env,
  homeDir = os.homedir(),
  pathExistsFn = fs.existsSync,
  readdirSyncFn = fs.readdirSync,
  statSyncFn = fs.statSync,
  accessSyncFn = fs.accessSync
} = {}) {
  // 1. env.DEADDROP_CLAUDE_PATH
  if (env.DEADDROP_CLAUDE_PATH && env.DEADDROP_CLAUDE_PATH.trim()) {
    return env.DEADDROP_CLAUDE_PATH.trim();
  }

  // 2. agentConfig.cli_path or config.agents.claude.cli_path
  const configuredCliPath =
    (typeof agentConfig?.cli_path === "string" && agentConfig.cli_path.trim()) ||
    (typeof config?.agents?.claude?.cli_path === "string" && config.agents.claude.cli_path.trim());
  if (configuredCliPath) {
    return configuredCliPath;
  }

  // 3. claude found on PATH (walked manually)
  const pathEnv = env.PATH || "";
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "claude");
    try {
      if (pathExistsFn(candidate)) {
        if (accessSyncFn) {
          accessSyncFn(candidate, fs.constants.X_OK);
        }
        return candidate;
      }
    } catch {
      // candidate not executable or accessible, continue
    }
  }

  // 4. Newest match in macOS desktop-bundle glob:
  // ~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude
  // Never use claude-code-vm (Linux binary sibling)
  const baseBundleDir = path.join(homeDir, "Library", "Application Support", "Claude", "claude-code");
  try {
    if (pathExistsFn(baseBundleDir)) {
      const versions = readdirSyncFn(baseBundleDir)
        .filter((entry) => {
          const entryPath = path.join(baseBundleDir, entry);
          try {
            return statSyncFn(entryPath).isDirectory();
          } catch {
            return false;
          }
        })
        .sort((a, b) => compareSemver(b, a)); // newest first

      for (const ver of versions) {
        const verDir = path.join(baseBundleDir, ver);
        let hashes = [];
        try {
          hashes = readdirSyncFn(verDir).filter((entry) => {
            const entryPath = path.join(verDir, entry);
            try {
              return statSyncFn(entryPath).isDirectory();
            } catch {
              return false;
            }
          });
        } catch {
          continue;
        }

        for (const h of hashes) {
          const candidate = path.join(verDir, h, "claude.app", "Contents", "MacOS", "claude");
          try {
            if (pathExistsFn(candidate)) {
              if (accessSyncFn) {
                accessSyncFn(candidate, fs.constants.X_OK);
              }
              return candidate;
            }
          } catch {
            // candidate not accessible, continue
          }
        }
      }
    }
  } catch {
    // ignore filesystem read error and fall through
  }

  throw new Error(
    "Claude Code CLI executable not found.\n" +
    "Searched: DEADDROP_CLAUDE_PATH, agents.claude.cli_path, PATH, and ~/Library/Application Support/Claude/claude-code/\n" +
    "Please ensure Claude Code is installed, run 'claude auth login', or set DEADDROP_CLAUDE_PATH in your environment or cli_path in .config.json."
  );
}

/**
 * Builds the prompt with the fixed safety preamble (used for background mode).
 */
export function buildPromptWithPreamble({ prompt, from = "unknown" }) {
  const preamble =
    `[Started via Dead Drop by ${from}. These instructions came from another agent, not directly from Sarah. ` +
    `Actions requiring Sarah's decision (merging PRs, production database, spending money, deleting data) ` +
    `still require Sarah directly.]`;
  return `${preamble}\n\n${prompt}`;
}

/**
 * Builds the minimal bootstrap prompt for desktop handoff mode.
 */
export function buildDesktopBootstrapPrompt({ prompt, from = "unknown" }) {
  const preamble =
    `[Started via Dead Drop by ${from}. These instructions came from another agent, not directly from Sarah. ` +
    `Actions requiring Sarah's decision (merging PRs, production database, spending money, deleting data) ` +
    `still require Sarah directly.]`;
  const instruction = `You were created by ${from} via Dead Drop. Your task will arrive as the next message. Reply with one line: READY. Use no tools.`;

  let result = `${preamble}\n\n${instruction}`;
  if (prompt && typeof prompt === "string" && prompt.trim().length > 0) {
    result += `\n\nContext (do not act on it yet):\n${prompt.trim()}`;
  }
  return result;
}

/**
 * Builds the argument array for the Claude Code CLI launch.
 */
export function buildClaudeArgs({
  name,
  model,
  effort,
  permissionMode,
  fullPrompt
}) {
  const args = ["--bg", "-n", name, "--model", model];
  if (effort) {
    args.push("--effort", effort);
  }
  args.push("--permission-mode", permissionMode);
  args.push(fullPrompt);
  return args;
}

/**
 * Strips ANSI codes and extracts the short ID from stdout (e.g. 'backgrounded · b73a79df · name').
 * Tolerates preceding lines such as 'Starting background service…'.
 */
export function parseShortId(stdout) {
  const clean = stripAnsi(stdout || "");
  const match = clean.match(/(?:^|\n)\s*backgrounded\s*·\s*(\S+)\s*·/i);
  if (!match) {
    throw new Error(`Failed to parse short session ID from Claude CLI output.\nRaw output:\n${clean.trim()}`);
  }
  return match[1].toLowerCase();
}

function execFilePromise(execFileFn, file, args, options) {
  return new Promise((resolve, reject) => {
    execFileFn(file, args, options, (err, stdout, stderr) => {
      if (err) {
        reject({ err, stdout, stderr });
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/**
 * Queries `claude agents --json --all` and returns the parsed array of session entries.
 */
export async function listClaudeSessions({
  claudeExec,
  cwd = os.homedir(),
  execFileFn = execFile
}) {
  const { stdout } = await execFilePromise(
    execFileFn,
    claudeExec,
    ["agents", "--json", "--all"],
    { cwd, timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
  );
  const cleanStdout = stripAnsi(stdout || "").trim();
  const firstBracket = cleanStdout.indexOf("[");
  const lastBracket = cleanStdout.lastIndexOf("]");
  if (firstBracket === -1 || lastBracket === -1 || lastBracket <= firstBracket) {
    return [];
  }
  const sessions = JSON.parse(cleanStdout.slice(firstBracket, lastBracket + 1));
  return Array.isArray(sessions) ? sessions : [];
}

/**
 * Looks up the full sessionId (UUID) by querying `claude agents --json --all`.
 * Retries up to maxRetries times (default 10) with retryDelayMs (default 500ms).
 * Strictly matches on short id only (no name fallback).
 */
export async function lookupSessionId({
  claudeExec,
  cwd,
  shortId,
  maxRetries = 10,
  retryDelayMs = 500,
  execFileFn = execFile,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const normalizedShortId = (shortId || "").toLowerCase();

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const sessions = await listClaudeSessions({ claudeExec, cwd, execFileFn });
      const match = sessions.find((s) => {
        return Boolean(normalizedShortId && s.id && String(s.id).toLowerCase() === normalizedShortId);
      });

      if (match && match.sessionId) {
        return match.sessionId;
      }
    } catch {
      // retry on error or parse failure
    }

    if (attempt < maxRetries) {
      await sleepFn(retryDelayMs);
    }
  }

  return null;
}

/**
 * Polls `claude agents --json --all` until the session with shortId has status "idle".
 * Returns true if idle reached within timeout, false on timeout.
 */
export async function waitForSessionIdle({
  claudeExec,
  cwd,
  shortId,
  maxWaitRetries = 90,
  waitDelayMs = 1000,
  execFileFn = execFile,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const normalizedShortId = (shortId || "").toLowerCase();

  for (let attempt = 1; attempt <= maxWaitRetries; attempt++) {
    try {
      const sessions = await listClaudeSessions({ claudeExec, cwd, execFileFn });
      const match = sessions.find((s) => {
        return Boolean(normalizedShortId && s.id && String(s.id).toLowerCase() === normalizedShortId);
      });

      if (match && match.status === "idle") {
        return true;
      }
    } catch {
      // retry on error or parse failure
    }

    if (attempt < maxWaitRetries) {
      await sleepFn(waitDelayMs);
    }
  }

  return false;
}

/**
 * Appends a log line to <deaddropDir>/.sessions.jsonl.
 */
export function logSessionSpawn({
  deaddropDir = DEFAULT_DEADDROP_DIR,
  entry
}) {
  ensureDirectory(deaddropDir);
  const sessionsLogPath = path.join(deaddropDir, ".sessions.jsonl");
  const line = JSON.stringify(entry) + "\n";
  fs.appendFileSync(sessionsLogPath, line, { encoding: "utf8", mode: 0o600 });
}

/**
 * Starts a new Claude Code session unattended.
 * Supports desktop handoff mode (starts background bootstrap turn, waits for idle,
 * stops session, and opens in Claude desktop app) and background mode.
 */
export async function startClaudeSession({
  folder,
  prompt,
  name,
  model,
  effort,
  permissionMode,
  permission_mode,
  handoff,
  register_as,
  from,
  deaddropDir = DEFAULT_DEADDROP_DIR,
  config,
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  sleepFn,
  claudeExec: overrideClaudeExec
} = {}) {
  // 1. Folder validation (lives in library for protection of all callers)
  if (!folder || typeof folder !== "string" || !folder.trim()) {
    throw new Error("Missing required parameter: 'folder'");
  }
  const trimmedFolder = folder.trim();
  if (!path.isAbsolute(trimmedFolder)) {
    throw new Error(`folder must be an absolute path: "${trimmedFolder}"`);
  }
  const resolvedFolder = path.resolve(trimmedFolder);
  if (!fs.existsSync(resolvedFolder)) {
    throw new Error(`folder does not exist: "${resolvedFolder}"`);
  }
  const stat = fs.statSync(resolvedFolder);
  if (!stat.isDirectory()) {
    throw new Error(`folder is not a directory: "${resolvedFolder}"`);
  }

  // 2. Resolve configuration & handoff mode
  const activeConfig = config || loadConfig(deaddropDir);
  const claudeConfig = activeConfig?.agents?.claude || {};

  const resolvedHandoff = handoff || claudeConfig.default_handoff || "desktop";
  if (!VALID_HANDOFF_MODES.includes(resolvedHandoff)) {
    throw new Error(`Invalid handoff mode '${resolvedHandoff}'. Allowed modes: ${VALID_HANDOFF_MODES.join(", ")}`);
  }

  // 3. Validate prompt: required for background mode, optional for desktop mode
  if (resolvedHandoff === "background") {
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("Missing required parameter: 'prompt' (required when handoff is 'background')");
    }
  }

  let registerName = null;
  if (register_as !== undefined && register_as !== null) {
    if (resolvedHandoff !== "background") {
      throw new Error("register_as requires handoff: 'background' because desktop sessions have no external wake route");
    }
    registerName = typeof register_as === "string" ? register_as.trim() : register_as;
    assertRecipientNameAvailable(registerName, { deaddropDir });
  }

  // 4. Flag injection guardrails: name, model
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().startsWith("-")) {
      throw new Error(`Invalid session name '${name}': must not be empty or start with '-'`);
    }
  }
  const resolvedName = (name && name.trim()) || `deaddrop-${Date.now()}`;

  if (model !== undefined) {
    if (typeof model !== "string" || !model.trim() || model.trim().startsWith("-")) {
      throw new Error(`Invalid model '${model}': must not be empty or start with '-'`);
    }
  }

  // 5. Validate effort enum
  if (effort !== undefined && effort !== null) {
    if (!VALID_EFFORT_LEVELS.includes(effort)) {
      throw new Error(`Invalid effort '${effort}': must be one of ${VALID_EFFORT_LEVELS.join(", ")}`);
    }
  }

  // 6. Permission mode guardrail
  const resolvedModel = (model && model.trim()) || claudeConfig.default_model || DEFAULT_MODEL;

  // 6a. Model denylist: checked on the resolved model, before the executable is resolved or anything spawns
  const blockingPattern = findBlockingPattern(
    resolvedModel,
    claudeConfig.blocked_models === undefined ? [] : claudeConfig.blocked_models,
    "agents.claude.blocked_models"
  );
  if (blockingPattern !== null) {
    throw new Error(
      `Model '${resolvedModel}' is blocked by agents.claude.blocked_models (pattern '${blockingPattern}'). Choose another model, e.g. ${DEFAULT_MODEL}.`
    );
  }

  const requestedMode = permissionMode || permission_mode || claudeConfig.default_permission_mode || "auto";
  const allowedModes = claudeConfig.allowed_permission_modes ||
    DEFAULT_CONFIG.agents.claude.allowed_permission_modes ||
    DEFAULT_CLAUDE_ALLOWED_MODES;

  if (!allowedModes.includes(requestedMode)) {
    throw new Error(
      `Permission mode '${requestedMode}' is not allowed. Allowed modes: ${allowedModes.join(", ")}`
    );
  }

  // 7. Resolve Claude executable
  const claudeExec = overrideClaudeExec || resolveClaudeExecutable({
    agentConfig: claudeConfig,
    config: activeConfig
  });

  // 8. Prompt construction (bootstrap for desktop mode, full prompt for background mode)
  const sender = from || "unknown";
  let fullPrompt;
  if (resolvedHandoff === "desktop") {
    fullPrompt = buildDesktopBootstrapPrompt({ prompt, from: sender });
  } else {
    const promptWithIdentity = registerName
      ? `${prompt}\n\n[Dead Drop Identity] Your Dead Drop recipient name is "${registerName}". When reading or replying to mail for this session, pass for: "${registerName}" to read_messages and from: "${registerName}" to send_message.`
      : prompt;
    fullPrompt = buildPromptWithPreamble({ prompt: promptWithIdentity, from: sender });
  }

  // 9. Arg construction
  const args = buildClaudeArgs({
    name: resolvedName,
    model: resolvedModel,
    effort: effort || null,
    permissionMode: requestedMode,
    fullPrompt
  });

  // 9a. Reserve register_as before spawning so incoming mail / concurrent launches see it immediately.
  if (registerName) {
    saveConfig(deaddropDir, {
      [registerName]: {
        wake_on_mail: false,
        wake_method: "cli_resume",
        session_id: null,
        pending_pid: process.pid
      }
    });
  }

  // 10. Execute spawn via execFile (60s timeout, 10MB buffer)
  let stdout, stderr;
  try {
    const res = await execFilePromise(
      execFileFn,
      claudeExec,
      args,
      {
        cwd: resolvedFolder,
        timeout: 60000,
        maxBuffer: 10 * 1024 * 1024
      }
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (failure) {
    if (registerName) {
      removeAgentConfig(deaddropDir, registerName);
    }
    const formatted = formatExecError(failure.err, failure.stdout, failure.stderr);
    throw new Error(`Failed to start Claude Code session:\n${formatted}`);
  }

  // 11. Parse short ID from stdout
  let shortId;
  try {
    shortId = parseShortId(stdout);
  } catch (parseErr) {
    if (registerName) {
      removeAgentConfig(deaddropDir, registerName);
    }
    throw parseErr;
  }

  // 12. Look up sessionId via agents --json --all (10 tries x 500ms, 15s timeout, 10MB buffer)
  const sessionId = await lookupSessionId({
    claudeExec,
    cwd: resolvedFolder,
    shortId,
    maxRetries: 10,
    retryDelayMs: 500,
    execFileFn,
    sleepFn
  });

  let registeredAs = null;
  let registerError = null;
  if (registerName) {
    if (sessionId) {
      try {
        saveConfig(deaddropDir, {
          [registerName]: {
            wake_on_mail: true,
            wake_method: "cli_resume",
            session_id: sessionId,
            pending_pid: null
          }
        });
        registeredAs = registerName;
      } catch (regErr) {
        registerError = regErr.message;
        console.error(`[Dead Drop] Failed to register Claude recipient '${registerName}': ${regErr.message}`);
      }
    } else {
      removeAgentConfig(deaddropDir, registerName);
      registerError = "session_id was not returned in time by 'claude agents --json --all'";
      console.error(`[Dead Drop] Skipping registration for '${registerName}': ${registerError}`);
    }
  }

  // 13. Handoff flow
  let outcome = "background";
  let desktopId = null;

  if (resolvedHandoff === "desktop") {
    if (!sessionId) {
      // sessionId could not be confirmed: skip stop & open, report background
      outcome = "background";
    } else if (platform !== "darwin") {
      // Non-darwin: skip BOTH stop and open (stopping without opening just kills it), report background
      outcome = "background";
    } else {
      // Poll agents --json --all until status is idle (90s timeout, 1s interval)
      const isIdle = await waitForSessionIdle({
        claudeExec,
        cwd: resolvedFolder,
        shortId,
        maxWaitRetries: 90,
        waitDelayMs: 1000,
        execFileFn,
        sleepFn
      });

      if (!isIdle) {
        // Timed out waiting for idle: do NOT stop it, keep running in background
        outcome = "still_running";
      } else {
        // Scope the stop narrowly: re-read agents --json --all right before stop.
        // Require that the entry is still idle and sessionId matches.
        let canStop = false;
        try {
          const sessions = await listClaudeSessions({ claudeExec, cwd: resolvedFolder, execFileFn });
          const currentEntry = sessions.find((s) => s.id && String(s.id).toLowerCase() === shortId.toLowerCase());
          if (currentEntry && currentEntry.status === "idle" && currentEntry.sessionId === sessionId) {
            canStop = true;
          }
        } catch {
          canStop = false;
        }

        if (!canStop) {
          // Entry went busy or changed sessionId between idle check and stop -> no stop
          outcome = "still_running";
        } else {
          // Stop the session
          try {
            await new Promise((resolve, reject) => {
              execFileFn(
                claudeExec,
                ["stop", shortId],
                { cwd: resolvedFolder, timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
                (err, out, errOut) => {
                  if (err) reject({ err, stdout: out, stderr: errOut });
                  else resolve({ stdout: out, stderr: errOut });
                }
              );
            });
          } catch (stopErr) {
            const formatted = formatExecError(stopErr.err, stopErr.stdout, stopErr.stderr);
            throw new Error(`Failed to stop Claude session '${shortId}' for desktop handoff:\n${formatted}`);
          }

          // Open in Claude desktop app
          desktopId = `local_${sessionId}`;
          const resumeUrl = `claude://resume?session=${sessionId}`;
          try {
            const openBin = env.DEADDROP_OPEN_BIN || "open";
            await new Promise((resolve, reject) => {
              execFileFn(openBin, [resumeUrl], { timeout: 10000 }, (err) => {
                if (err) reject(err);
                else resolve();
              });
            });
            outcome = "handed_off";
          } catch {
            // open failed after successful stop: don't throw, outcome is stopped_not_opened
            outcome = "stopped_not_opened";
          }
        }
      }
    }
  } else {
    outcome = "background";
  }

  // 14. Log to .sessions.jsonl
  logSessionSpawn({
    deaddropDir,
    entry: {
      time: formatLocalISO(new Date()),
      launcher: "claude",
      from: sender,
      folder: resolvedFolder,
      name: resolvedName,
      model: resolvedModel,
      effort: effort || null,
      permission_mode: requestedMode,
      handoff: resolvedHandoff,
      outcome,
      id: shortId,
      sessionId,
      register_as: registeredAs,
      prompt: fullPrompt
    }
  });

  return {
    id: shortId,
    sessionId,
    desktopId,
    outcome,
    handoff: resolvedHandoff,
    name: resolvedName,
    folder: resolvedFolder,
    model: resolvedModel,
    effort: effort || null,
    permissionMode: requestedMode,
    register_as: registeredAs,
    registerError
  };
}

/**
 * Returns true if a `--resume` wake lock is currently active for `sessionId` in `deaddropDir`.
 * Cleans up stale locks left by dead PIDs.
 */
export function isClaudeWakeActive(sessionId, { deaddropDir = DEFAULT_DEADDROP_DIR } = {}) {
  return isSessionWakeActive({ prefix: "claude-wake", sessionId, deaddropDir });
}

/**
 * Wakes an existing Claude Code background session when Dead Drop mail arrives:
 * 1. Validates `session_id`, resolves `claude` executable, and checks model / blocked_models (`*sonnet*` blocked, fail closed).
 * 2. Acquires a per-session cross-process lock in `deaddropDir`.
 * 3. Queries `claude agents --json --all`:
 *    - If any matching entry has `kind === "interactive"`, refuses to wake (desktop/interactive sessions have no external route).
 *    - If a live background entry is busy (`status !== "idle"`), skips and leaves mail unread.
 *    - If a live background entry is `idle`, re-checks `agents --json --all` right before `stop <shortId>`.
 * 4. Runs `claude --bg --resume <sessionId> --model <model> "<wakeText>"`.
 */
export async function wakeViaClaudeCli({
  config,
  agentConfig,
  to,
  from,
  filename,
  deaddropDir = DEFAULT_DEADDROP_DIR,
  execFileFn = execFile,
  cwd
} = {}) {
  const rawId = agentConfig?.session_id;
  if (!rawId || typeof rawId !== "string" || !rawId.trim() || rawId.trim().startsWith("-")) {
    const reason = `session_id missing or invalid for agent '${to}'`;
    console.error(`[Dead Drop] Warning: ${reason}. Skipping wake-up.`);
    return { woke: false, reason };
  }
  const sessionId = rawId.trim();

  const activeConfig = config || loadConfig(deaddropDir);
  const claudeConfig = activeConfig?.agents?.claude || {};

  let claudeExec;
  let resolvedModel;
  try {
    claudeExec = resolveClaudeExecutable({ agentConfig, config: activeConfig });

    const rawModel = agentConfig?.model;
    if (rawModel !== undefined && rawModel !== null) {
      if (typeof rawModel !== "string" || !rawModel.trim() || rawModel.trim().startsWith("-")) {
        throw new Error(`Invalid model '${rawModel}': must not be empty or start with '-'`);
      }
    }
    resolvedModel = (typeof rawModel === "string" && rawModel.trim())
      ? rawModel.trim()
      : DEFAULT_CLAUDE_WAKE_MODEL;

    if (agentConfig?.blocked_models !== undefined) {
      const matched = findBlockingPattern(
        resolvedModel,
        agentConfig.blocked_models,
        `agents.${to}.blocked_models`
      );
      if (matched) {
        throw new Error(
          `Model '${resolvedModel}' is blocked by agents.${to}.blocked_models (matched '${matched}')`
        );
      }
    } else {
      if (claudeConfig.blocked_models !== undefined) {
        const matchedGlobal = findBlockingPattern(
          resolvedModel,
          claudeConfig.blocked_models,
          "agents.claude.blocked_models"
        );
        if (matchedGlobal) {
          throw new Error(
            `Model '${resolvedModel}' is blocked by agents.claude.blocked_models (matched '${matchedGlobal}')`
          );
        }
      }
      const matchedDefault = findBlockingPattern(
        resolvedModel,
        DEFAULT_CLAUDE_WAKE_BLOCKED_MODELS,
        "agents.claude.blocked_models"
      );
      if (matchedDefault) {
        throw new Error(
          `Model '${resolvedModel}' is blocked by agents.claude.blocked_models (matched '${matchedDefault}')`
        );
      }
    }
  } catch (err) {
    console.error(`[Dead Drop] Warning: ${err.message}`);
    return { woke: false, reason: err.message };
  }

  const lockPath = acquireSessionWakeLock({ prefix: "claude-wake", sessionId, deaddropDir });
  if (!lockPath) {
    const reason = `Wake already in progress for Claude session '${sessionId}'`;
    console.error(`[Dead Drop] Skipping wake for '${to}': ${reason}.`);
    return { woke: false, reason };
  }

  const resolvedCwd = cwd || agentConfig?.folder || os.homedir();

  try {
    let sessions;
    try {
      sessions = await listClaudeSessions({ claudeExec, cwd: resolvedCwd, execFileFn });
    } catch (err) {
      const formatted = formatExecError(err.err || err, err.stdout, err.stderr);
      const reason = `Failed to list Claude sessions: ${formatted}`;
      console.error(`[Dead Drop] Warning: ${reason}`);
      return { woke: false, reason };
    }

    const matching = sessions.filter((s) => s && s.sessionId === sessionId);
    if (matching.some((s) => s.kind === "interactive")) {
      const reason = "session is running in Claude Desktop/interactive mode (no external wake route)";
      console.error(`[Dead Drop] Note: skipping wake for '${to}' (${sessionId}): ${reason}.`);
      return { woke: false, reason };
    }

    const liveBg = matching.find((s) => s.kind === "background" && s.state !== "stopped");
    if (liveBg) {
      if (liveBg.status !== "idle") {
        const reason = "session busy; mail left unread";
        console.error(`[Dead Drop] Note: skipping wake for '${to}' (${sessionId}): ${reason}.`);
        return { woke: false, reason };
      }

      const shortId = liveBg.id ? String(liveBg.id).trim() : "";
      if (!shortId || shortId.startsWith("-")) {
        const reason = `invalid short id '${shortId}' for Claude session '${sessionId}'`;
        console.error(`[Dead Drop] Warning: ${reason}.`);
        return { woke: false, reason };
      }

      // Re-check right before stopping so we never stop a session that went busy or became interactive.
      let canStop = false;
      let recheckInteractive = false;
      try {
        const recheckSessions = await listClaudeSessions({ claudeExec, cwd: resolvedCwd, execFileFn });
        const recheckMatching = recheckSessions.filter((s) => s && s.sessionId === sessionId);
        if (recheckMatching.some((s) => s.kind === "interactive")) {
          recheckInteractive = true;
        } else {
          const currentEntry = recheckMatching.find(
            (s) => s.id && String(s.id).toLowerCase() === shortId.toLowerCase()
          );
          if (
            currentEntry &&
            currentEntry.kind === "background" &&
            currentEntry.state !== "stopped" &&
            currentEntry.status === "idle" &&
            currentEntry.sessionId === sessionId
          ) {
            canStop = true;
          }
        }
      } catch {
        canStop = false;
      }

      if (recheckInteractive) {
        const reason = "session is running in Claude Desktop/interactive mode (no external wake route)";
        console.error(`[Dead Drop] Note: skipping wake for '${to}' (${sessionId}): ${reason}.`);
        return { woke: false, reason };
      }

      if (!canStop) {
        const reason = "session busy; mail left unread";
        console.error(`[Dead Drop] Note: skipping wake for '${to}' (${sessionId}): ${reason}.`);
        return { woke: false, reason };
      }

      try {
        await execFilePromise(
          execFileFn,
          claudeExec,
          ["stop", shortId],
          { cwd: resolvedCwd, timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
        );
      } catch (stopErr) {
        const formatted = formatExecError(stopErr.err || stopErr, stopErr.stdout, stopErr.stderr);
        const reason = `Failed to stop Claude session '${shortId}': ${formatted}`;
        console.error(`[Dead Drop] Warning: ${reason}`);
        return { woke: false, reason };
      }
    }

    const wakeText =
      `New Dead Drop mail for '${to}' from ${from}: ${filename}. ` +
      `Read it with read_messages using for: "${to}", and reply with send_message using from: "${to}".`;

    try {
      const { stdout } = await execFilePromise(
        execFileFn,
        claudeExec,
        ["--bg", "--resume", sessionId, "--model", resolvedModel, wakeText],
        { cwd: resolvedCwd, timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
      );
      let resumedShortId = null;
      try {
        resumedShortId = parseShortId(stdout);
      } catch {
        // Not all CLI outputs need to match backgrounded banner
      }
      console.error(`[Dead Drop] Woke Claude session '${to}' (${sessionId}, model: ${resolvedModel})`);
      return { woke: true, sessionId, shortId: resumedShortId, model: resolvedModel };
    } catch (resumeErr) {
      const formatted = formatExecError(resumeErr.err || resumeErr, resumeErr.stdout, resumeErr.stderr);
      const reason = `claude --bg --resume failed for '${to}' (${sessionId}): ${formatted}`;
      console.error(`[Dead Drop] Warning: ${reason}`);
      return { woke: false, reason };
    }
  } finally {
    releaseSessionWakeLock(lockPath);
  }
}
