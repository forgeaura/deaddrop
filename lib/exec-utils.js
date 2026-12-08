// Process-execution and per-session lock helpers shared by the Claude, Hermes,
// and Antigravity launchers and wake-up handlers. They live here rather than in
// claude-cli.js because messages.js and hermes-cli.js need them too, and
// claude-cli.js already imports messages.js.

import fs from "node:fs";
import path from "node:path";

/**
 * Returns true if `pid` refers to a live OS process.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function getSessionWakeLockPath({ prefix = "session-wake", sessionId, deaddropDir }) {
  const safeId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(deaddropDir, `.${prefix}-${safeId}.lock`);
}

function readWakeLockPid(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return Number.isInteger(parsed?.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

/**
 * Acquires an exclusive per-session lock file in `deaddropDir`.
 * Cleans up stale locks left by dead PIDs. Returns the lockPath on success, or null if held by a live PID.
 */
export function acquireSessionWakeLock({ prefix = "session-wake", sessionId, deaddropDir }) {
  fs.mkdirSync(deaddropDir, { recursive: true, mode: 0o700 });
  const lockPath = getSessionWakeLockPath({ prefix, sessionId, deaddropDir });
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

/**
 * Releases a lock file previously acquired by `acquireSessionWakeLock`.
 */
export function releaseSessionWakeLock(lockPath) {
  if (!lockPath) return;
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {
    // Best-effort lock cleanup.
  }
}

/**
 * Returns true if a wake lock is currently active for `sessionId` in `deaddropDir`.
 * Cleans up stale locks left by dead PIDs.
 */
export function isSessionWakeActive({ prefix = "session-wake", sessionId, deaddropDir }) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return false;
  const lockPath = getSessionWakeLockPath({ prefix, sessionId: sessionId.trim(), deaddropDir });
  if (!fs.existsSync(lockPath)) return false;
  const pid = readWakeLockPid(lockPath);
  if (isPidAlive(pid)) return true;
  releaseSessionWakeLock(lockPath);
  return false;
}

/**
 * Strips ANSI 7-bit and 8-bit escape codes.
 */
export function stripAnsi(str) {
  if (typeof str !== "string") return "";
  return str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, "");
}

/**
 * Replaces every occurrence of each secret in `text` with "<redacted>".
 * Empty or non-string secrets are ignored.
 */
export function redactSecrets(text, secrets = []) {
  let result = typeof text === "string" ? text : String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      result = result.split(secret).join("<redacted>");
    }
  }
  return result;
}

/**
 * Formats process execution errors with exit code, err.code, stderr, and stdout
 * to ensure failures are easily diagnosable (addressing Issue #18 lessons).
 * Any value in `secrets` is redacted from the result.
 */
export function formatExecError(err, stdout = "", stderr = "", { secrets = [] } = {}) {
  const lines = [];
  if (err?.message) {
    lines.push(err.message);
  } else {
    lines.push("Command failed");
  }
  if (err?.code !== undefined) {
    lines.push(`exit code / error code: ${err.code}`);
  }
  if (err?.signal) {
    lines.push(`signal: ${err.signal}`);
  }
  if (err?.killed) {
    lines.push("process was killed (timeout or signal)");
  }
  const cleanStderr = stripAnsi(stderr || "").trim();
  const cleanStdout = stripAnsi(stdout || "").trim();
  if (cleanStderr) {
    lines.push(`stderr:\n${cleanStderr}`);
  }
  if (cleanStdout) {
    lines.push(`stdout:\n${cleanStdout}`);
  }
  return redactSecrets(lines.join("\n"), secrets);
}
