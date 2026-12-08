import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureDirectory, sendMessage, wakeAgentIfTargeted } from "../lib/messages.js";
import { DEFAULT_CONFIG, loadConfig } from "../lib/settings-server.js";
import { findBlockingPattern } from "../lib/model-policy.js";
import {
  resolveClaudeExecutable,
  compareSemver,
  stripAnsi,
  buildPromptWithPreamble,
  buildDesktopBootstrapPrompt,
  waitForSessionIdle,
  buildClaudeArgs,
  parseShortId,
  lookupSessionId,
  logSessionSpawn,
  startClaudeSession,
  wakeViaClaudeCli,
  isClaudeWakeActive,
  formatExecError,
  DEFAULT_CLAUDE_ALLOWED_MODES,
  VALID_EFFORT_LEVELS,
  VALID_HANDOFF_MODES
} from "../lib/claude-cli.js";

export async function runClaudeCliTests(testDir) {
  console.log("\n[Test 10] Claude CLI & start_session MCP Tool...");
  const claudeTestDir = path.join(testDir, "claude-cli-test");
  ensureDirectory(claudeTestDir);

  // 10a: compareSemver tests
  console.log("  Testing compareSemver...");
  assert.ok(compareSemver("2.1.299", "2.1.99") > 0);
  assert.ok(compareSemver("2.1.99", "2.1.299") < 0);
  assert.equal(compareSemver("2.1.299", "2.1.299"), 0);
  assert.ok(compareSemver("2.2.0", "2.1.299") > 0);
  assert.ok(compareSemver("3.0.0", "2.9.9") > 0);

  // 10b: resolveClaudeExecutable precedence
  console.log("  Testing resolveClaudeExecutable precedence...");
  // 1. env var wins
  const customEnvPath = "/custom/env/bin/claude";
  const resEnv = resolveClaudeExecutable({
    env: { DEADDROP_CLAUDE_PATH: customEnvPath },
    agentConfig: { cli_path: "/config/path" }
  });
  assert.equal(resEnv, customEnvPath);

  // 2. config cli_path wins when env unset
  const customConfigPath = "/config/claude/bin";
  const resConfig = resolveClaudeExecutable({
    env: {},
    agentConfig: { cli_path: customConfigPath }
  });
  assert.equal(resConfig, customConfigPath);

  // 3. PATH manual walking (without shelling out to which)
  const mockBinDir = path.join(claudeTestDir, "mock-bin");
  ensureDirectory(mockBinDir);
  const mockClaudeOnPath = path.join(mockBinDir, "claude");
  fs.writeFileSync(mockClaudeOnPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const resPath = resolveClaudeExecutable({
    env: { PATH: `/usr/bin:${mockBinDir}:/bin` },
    agentConfig: {}
  });
  assert.equal(resPath, mockClaudeOnPath);

  // 4. Desktop bundle directory scanning with semver sorting
  const mockAppSupport = path.join(claudeTestDir, "mock-app-support");
  const v2_1_99 = path.join(mockAppSupport, "Library", "Application Support", "Claude", "claude-code", "2.1.99", "hash1", "claude.app", "Contents", "MacOS");
  const v2_1_299 = path.join(mockAppSupport, "Library", "Application Support", "Claude", "claude-code", "2.1.299", "hash2", "claude.app", "Contents", "MacOS");
  ensureDirectory(v2_1_99);
  ensureDirectory(v2_1_299);

  const oldBinary = path.join(v2_1_99, "claude");
  const newBinary = path.join(v2_1_299, "claude");
  const linuxSibling = path.join(v2_1_299, "claude-code-vm");
  fs.writeFileSync(oldBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(newBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(linuxSibling, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const resBundle = resolveClaudeExecutable({
    env: { PATH: "" },
    homeDir: mockAppSupport,
    agentConfig: {}
  });
  assert.equal(resBundle, newBinary, "Must pick newest semver-sorted bundle executable and ignore old versions");

  // 5. Throws clear error when not found
  assert.throws(
    () => resolveClaudeExecutable({ env: { PATH: "" }, homeDir: path.join(claudeTestDir, "empty-home"), agentConfig: {} }),
    /Claude Code CLI executable not found/
  );

  // 10c: buildPromptWithPreamble, buildDesktopBootstrapPrompt & buildClaudeArgs
  console.log("  Testing buildPromptWithPreamble, buildDesktopBootstrapPrompt, and buildClaudeArgs...");
  const promptText = "Please write a test";
  const fullPrompt = buildPromptWithPreamble({ prompt: promptText, from: "juno" });
  assert.ok(fullPrompt.includes("[Started via Dead Drop by juno."));
  assert.ok(fullPrompt.includes("Actions requiring Sarah's decision"));
  assert.ok(fullPrompt.endsWith(promptText));

  // Bootstrap prompt without caller prompt
  const bootstrapNoPrompt = buildDesktopBootstrapPrompt({ from: "juno" });
  assert.ok(bootstrapNoPrompt.includes("[Started via Dead Drop by juno."));
  assert.ok(bootstrapNoPrompt.includes("You were created by juno via Dead Drop. Your task will arrive as the next message. Reply with one line: READY. Use no tools."));
  assert.ok(!bootstrapNoPrompt.includes("Context (do not act on it yet):"));

  // Bootstrap prompt with caller prompt context
  const bootstrapWithPrompt = buildDesktopBootstrapPrompt({ prompt: "Refactor database queries", from: "juno" });
  assert.ok(bootstrapWithPrompt.includes("[Started via Dead Drop by juno."));
  assert.ok(bootstrapWithPrompt.includes("You were created by juno via Dead Drop. Your task will arrive as the next message. Reply with one line: READY. Use no tools."));
  assert.ok(bootstrapWithPrompt.includes("Context (do not act on it yet):\nRefactor database queries"));

  const cliArgs = buildClaudeArgs({
    name: "test-sess",
    model: "sonnet",
    effort: "medium",
    permissionMode: "auto",
    fullPrompt
  });
  assert.deepEqual(cliArgs, [
    "--bg",
    "-n",
    "test-sess",
    "--model",
    "sonnet",
    "--effort",
    "medium",
    "--permission-mode",
    "auto",
    fullPrompt
  ]);

  // 10d: Flag injection checks in startClaudeSession
  console.log("  Testing flag injection guardrails...");
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: claudeTestDir, prompt: "hi", name: "-flagInjection" }),
    /Invalid session name '-flagInjection'/
  );
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: claudeTestDir, prompt: "hi", name: "" }),
    /Invalid session name ''/
  );
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: claudeTestDir, prompt: "hi", model: "--inject-flag" }),
    /Invalid model '--inject-flag'/
  );
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: claudeTestDir, prompt: "hi", effort: "extreme" }),
    /Invalid effort 'extreme'/
  );
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: claudeTestDir, prompt: "hi", handoff: "invalid_mode" }),
    /Invalid handoff mode 'invalid_mode'/
  );

  // 10e: Folder validation in startClaudeSession (lives in library)
  console.log("  Testing folder validation in library...");
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: "./relative-path", prompt: "hi" }),
    /folder must be an absolute path/
  );
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: "/non/existent/path/for/deaddrop/test", prompt: "hi" }),
    /folder does not exist/
  );
  const regularFilePath = path.join(claudeTestDir, "not-a-dir.txt");
  fs.writeFileSync(regularFilePath, "file content");
  await assert.rejects(
    async () => startClaudeSession({ deaddropDir: claudeTestDir, folder: regularFilePath, prompt: "hi" }),
    /folder is not a directory/
  );

  // 10f: Permission guardrails in startClaudeSession
  console.log("  Testing permission guardrails in library...");
  // bypassPermissions rejected by default
  await assert.rejects(
    async () => startClaudeSession({
      folder: claudeTestDir,
      prompt: "hi",
      permissionMode: "bypassPermissions",
      config: DEFAULT_CONFIG
    }),
    /Permission mode 'bypassPermissions' is not allowed/
  );

  // Arbitrary unallowed mode rejected
  await assert.rejects(
    async () => startClaudeSession({
      folder: claudeTestDir,
      prompt: "hi",
      permissionMode: "yolo",
      config: DEFAULT_CONFIG
    }),
    /Permission mode 'yolo' is not allowed/
  );

  // bypassPermissions permitted when configured
  let mockExecCalled = false;
  const mockExecFileSuccess = (file, args, opts, cb) => {
    mockExecCalled = true;
    if (args[0] === "--bg") {
      assert.equal(opts.cwd, claudeTestDir);
      assert.equal(opts.timeout, 60000);
      assert.equal(opts.maxBuffer, 10 * 1024 * 1024);
      cb(null, "backgrounded · 1234abcd · test-name\n", "");
    } else {
      cb(null, "[]", "");
    }
  };

  const allowedBypassConfig = {
    agents: {
      claude: {
        allowed_permission_modes: ["auto", "default", "acceptEdits", "plan", "bypassPermissions"],
        default_model: "sonnet",
        default_permission_mode: "auto",
        default_handoff: "background"
      }
    }
  };

  const resBypass = await startClaudeSession({
    folder: claudeTestDir,
    prompt: "test bypass",
    permissionMode: "bypassPermissions",
    handoff: "background",
    config: allowedBypassConfig,
    execFileFn: mockExecFileSuccess,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });
  assert.equal(mockExecCalled, true);
  assert.equal(resBypass.permissionMode, "bypassPermissions");
  assert.equal(resBypass.id, "1234abcd");

  // 10g: parseShortId with ANSI and service startup lines
  console.log("  Testing parseShortId with ANSI and service startup lines...");
  const plainOut = "backgrounded · 7a8b9c0d · my-session";
  assert.equal(parseShortId(plainOut), "7a8b9c0d");

  const multiLineOut = "Starting background service…\nConnected to server.\nbackgrounded · e4f5a6b7 · my-session\nDone.";
  assert.equal(parseShortId(multiLineOut), "e4f5a6b7");

  const ansiOut = "\u001b[32mStarting background service…\u001b[0m\n\u001b[1mbackgrounded · a9b8c7d6 · my-session\u001b[0m";
  assert.equal(parseShortId(ansiOut), "a9b8c7d6");

  assert.throws(() => parseShortId("No session started"), /Failed to parse short session ID/);

  // 10h: lookupSessionId and retry logic (strictly matches short id only)
  console.log("  Testing lookupSessionId and retries (10 tries x 500ms)...");
  let lookupAttempts = 0;
  const mockLookupExec = (file, args, opts, cb) => {
    lookupAttempts++;
    assert.deepEqual(args, ["agents", "--json", "--all"]);
    assert.equal(opts.timeout, 15000);
    assert.equal(opts.maxBuffer, 10 * 1024 * 1024);
    if (lookupAttempts === 1) {
      cb(null, "[]", "");
    } else {
      cb(null, JSON.stringify([
        { id: "e4f5a6b7", sessionId: "uuid-9999-8888-7777", name: "my-session" }
      ]), "");
    }
  };

  const foundUuid = await lookupSessionId({
    claudeExec: "/fake/claude",
    cwd: claudeTestDir,
    shortId: "e4f5a6b7",
    maxRetries: 5,
    retryDelayMs: 10,
    execFileFn: mockLookupExec,
    sleepFn: async () => {}
  });
  assert.equal(foundUuid, "uuid-9999-8888-7777");
  assert.equal(lookupAttempts, 2, "lookupSessionId should have succeeded on 2nd attempt");

  // When retry exhausts, returns null
  const exhaustedLookup = await lookupSessionId({
    claudeExec: "/fake/claude",
    cwd: claudeTestDir,
    shortId: "missing-id",
    maxRetries: 3,
    retryDelayMs: 10,
    execFileFn: (file, args, opts, cb) => cb(null, "[]", ""),
    sleepFn: async () => {}
  });
  assert.equal(exhaustedLookup, null, "lookupSessionId should return null when exhausted");

  // Must match on short id only: ignore older session with same name listed first
  console.log("  Testing lookupSessionId matches on short id only (ignores duplicate name listed first)...");
  const mockDuplicateNameExec = (file, args, opts, cb) => {
    cb(null, JSON.stringify([
      { id: "old11111", sessionId: "uuid-old-wrong-session", name: "worker" },
      { id: "new22222", sessionId: "uuid-new-correct-session", name: "worker" }
    ]), "");
  };

  const matchedById = await lookupSessionId({
    claudeExec: "/fake/claude",
    cwd: claudeTestDir,
    shortId: "new22222",
    maxRetries: 1,
    execFileFn: mockDuplicateNameExec,
    sleepFn: async () => {}
  });
  assert.equal(matchedById, "uuid-new-correct-session", "Must match on short id and not hit older session with same name");

  // 10i: waitForSessionIdle unit test
  console.log("  Testing waitForSessionIdle...");
  let waitPollCount = 0;
  const mockWaitExec = (file, args, opts, cb) => {
    waitPollCount++;
    if (waitPollCount === 1) {
      cb(null, JSON.stringify([{ id: "idle123", status: "busy", sessionId: "sess-1" }]), "");
    } else {
      cb(null, JSON.stringify([{ id: "idle123", status: "idle", sessionId: "sess-1" }]), "");
    }
  };
  const isNowIdle = await waitForSessionIdle({
    claudeExec: "/fake/claude",
    cwd: claudeTestDir,
    shortId: "idle123",
    maxWaitRetries: 5,
    waitDelayMs: 10,
    execFileFn: mockWaitExec,
    sleepFn: async () => {}
  });
  assert.equal(isNowIdle, true);
  assert.equal(waitPollCount, 2);

  // Timeout returns false
  const timedOutIdle = await waitForSessionIdle({
    claudeExec: "/fake/claude",
    cwd: claudeTestDir,
    shortId: "idle123",
    maxWaitRetries: 2,
    waitDelayMs: 10,
    execFileFn: (f, a, o, cb) => cb(null, JSON.stringify([{ id: "idle123", status: "busy", sessionId: "sess-1" }]), ""),
    sleepFn: async () => {}
  });
  assert.equal(timedOutIdle, false);

  // 10j: Desktop handoff: idle -> stop -> open (Darwin, success)
  console.log("  Testing Desktop handoff: idle -> stop -> open...");
  const recordedCommands = [];
  const mockExecDesktopSuccess = (file, args, opts, cb) => {
    recordedCommands.push({ file, args });
    if (file === "open" || file === "/mock/open") {
      return cb(null, "", "");
    }
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · handoff1 · desktop-session\n", "");
    }
    if (args[0] === "agents") {
      return cb(null, JSON.stringify([
        { id: "handoff1", sessionId: "uuid-handoff-1111", status: "idle" }
      ]), "");
    }
    if (args[0] === "stop") {
      assert.equal(args[1], "handoff1");
      return cb(null, "Stopped session handoff1\n", "");
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const handoffSuccessRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "desktop-session",
    platform: "darwin",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecDesktopSuccess,
    sleepFn: async () => {},
    claudeExec: "/fake/claude",
    env: { DEADDROP_OPEN_BIN: "/mock/open" }
  });

  assert.equal(handoffSuccessRes.outcome, "handed_off");
  assert.equal(handoffSuccessRes.desktopId, "local_uuid-handoff-1111");
  assert.equal(handoffSuccessRes.sessionId, "uuid-handoff-1111");

  // Verify stop and open were called
  const stopCall = recordedCommands.find((c) => c.args && c.args[0] === "stop");
  assert.ok(stopCall, "claude stop must be called");
  assert.equal(stopCall.args[1], "handoff1");

  const openCall = recordedCommands.find((c) => c.file === "/mock/open" || (c.args && c.args[0] === "claude://resume?session=uuid-handoff-1111"));
  assert.ok(openCall, "open claude://resume must be called");

  // 10k: Desktop handoff timeout (session never idle -> no stop, outcome: still_running)
  console.log("  Testing Desktop handoff timeout (no stop, still_running)...");
  const timeoutCommands = [];
  const mockExecTimeout = (file, args, opts, cb) => {
    timeoutCommands.push({ file, args });
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · timeout1 · timeout-session\n", "");
    }
    if (args[0] === "agents") {
      return cb(null, JSON.stringify([
        { id: "timeout1", sessionId: "uuid-timeout-2222", status: "busy" }
      ]), "");
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const timeoutRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "timeout-session",
    platform: "darwin",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecTimeout,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });

  assert.equal(timeoutRes.outcome, "still_running");
  assert.equal(timeoutRes.desktopId, null);
  assert.ok(!timeoutCommands.some((c) => c.args && c.args[0] === "stop"), "Must NOT stop session on timeout");

  // 10l: Pre-stop check: status went busy or sessionId changed between idle check and stop -> no stop
  console.log("  Testing Desktop handoff pre-stop guardrail (went busy right before stop)...");
  let preStopCheckAttempts = 0;
  const preStopCommands = [];
  const mockExecWentBusy = (file, args, opts, cb) => {
    preStopCommands.push({ file, args });
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · busybeforestop · went-busy-session\n", "");
    }
    if (args[0] === "agents") {
      preStopCheckAttempts++;
      if (preStopCheckAttempts <= 2) {
        // First lookup and idle wait: return idle
        return cb(null, JSON.stringify([
          { id: "busybeforestop", sessionId: "uuid-busy-3333", status: "idle" }
        ]), "");
      } else {
        // Pre-stop re-read: status went busy!
        return cb(null, JSON.stringify([
          { id: "busybeforestop", sessionId: "uuid-busy-3333", status: "busy" }
        ]), "");
      }
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const wentBusyRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "went-busy-session",
    platform: "darwin",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecWentBusy,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });

  assert.equal(wentBusyRes.outcome, "still_running");
  assert.equal(wentBusyRes.desktopId, null);
  assert.ok(!preStopCommands.some((c) => c.args && c.args[0] === "stop"), "Must NOT stop session if status went busy right before stop");

  // 10m: Desktop handoff on non-darwin (skip BOTH stop and open, report background)
  console.log("  Testing Desktop handoff on non-darwin (skip stop and open, background)...");
  const linuxCommands = [];
  const mockExecLinux = (file, args, opts, cb) => {
    linuxCommands.push({ file, args });
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · linux1 · linux-session\n", "");
    }
    if (args[0] === "agents") {
      return cb(null, JSON.stringify([
        { id: "linux1", sessionId: "uuid-linux-4444", status: "idle" }
      ]), "");
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const linuxRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "linux-session",
    platform: "linux",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecLinux,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });

  assert.equal(linuxRes.outcome, "background");
  assert.equal(linuxRes.desktopId, null);
  assert.ok(!linuxCommands.some((c) => c.args && c.args[0] === "stop"), "Must NOT stop session on non-darwin");
  assert.ok(!linuxCommands.some((c) => c.file === "open"), "Must NOT open on non-darwin");

  // 10n: Desktop handoff when sessionId is null (skip stop and open, report background)
  console.log("  Testing Desktop handoff when sessionId is null...");
  const noSessionIdCommands = [];
  const mockExecNoSessionId = (file, args, opts, cb) => {
    noSessionIdCommands.push({ file, args });
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · nosess1 · no-sess-session\n", "");
    }
    if (args[0] === "agents") {
      return cb(null, "[]", ""); // session never found
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const noSessionIdRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "no-sess-session",
    platform: "darwin",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecNoSessionId,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });

  assert.equal(noSessionIdRes.outcome, "background");
  assert.equal(noSessionIdRes.sessionId, null);
  assert.equal(noSessionIdRes.desktopId, null);
  assert.ok(!noSessionIdCommands.some((c) => c.args && c.args[0] === "stop"), "Must NOT stop session when sessionId is null");

  // 10o: Desktop handoff open failure after successful stop (stopped_not_opened)
  console.log("  Testing Desktop handoff open failure (stopped_not_opened)...");
  const mockExecOpenFails = (file, args, opts, cb) => {
    if (file === "open" || file === "/mock/open") {
      return cb(new Error("No application is registered to open this URL"));
    }
    if (args[0] === "--bg") {
      return cb(null, "backgrounded · openfail1 · openfail-session\n", "");
    }
    if (args[0] === "agents") {
      return cb(null, JSON.stringify([
        { id: "openfail1", sessionId: "uuid-openfail-5555", status: "idle" }
      ]), "");
    }
    if (args[0] === "stop") {
      return cb(null, "Stopped session openfail1\n", "");
    }
    cb(new Error(`Unexpected command: ${file} ${args}`));
  };

  const openFailRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    name: "openfail-session",
    platform: "darwin",
    config: DEFAULT_CONFIG,
    execFileFn: mockExecOpenFails,
    sleepFn: async () => {},
    claudeExec: "/fake/claude",
    env: { DEADDROP_OPEN_BIN: "/mock/open" }
  });

  assert.equal(openFailRes.outcome, "stopped_not_opened");
  assert.equal(openFailRes.desktopId, "local_uuid-openfail-5555");
  assert.equal(openFailRes.sessionId, "uuid-openfail-5555");

  // 10p: Background mode requires prompt; desktop mode allows omitted prompt
  console.log("  Testing prompt requirements for background vs desktop handoff...");
  await assert.rejects(
    async () => startClaudeSession({
      folder: claudeTestDir,
      handoff: "background",
      config: DEFAULT_CONFIG
    }),
    /Missing required parameter: 'prompt' \(required when handoff is 'background'\)/
  );

  // Desktop mode with omitted prompt succeeds
  const desktopNoPromptRes = await startClaudeSession({
    folder: claudeTestDir,
    handoff: "desktop",
    platform: "linux", // test on linux to skip idle wait
    config: DEFAULT_CONFIG,
    execFileFn: (file, args, opts, cb) => {
      if (args[0] === "--bg") return cb(null, "backgrounded · noprompt1 · noprompt-session\n", "");
      if (args[0] === "agents") return cb(null, JSON.stringify([{ id: "noprompt1", sessionId: "uuid-noprompt" }]), "");
    },
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });
  assert.equal(desktopNoPromptRes.id, "noprompt1");

  // 10q: CLI error formatting and diagnosability (Issue #18 lesson)
  console.log("  Testing CLI error formatting and diagnosability...");
  const mockErr = new Error("Command failed");
  mockErr.code = 1;
  const formattedErr = formatExecError(mockErr, "some output", "Workspace not trusted: /not/trusted");
  assert.ok(formattedErr.includes("Workspace not trusted"));
  assert.ok(formattedErr.includes("code: 1"));
  assert.ok(formattedErr.includes("stderr:"));
  assert.ok(formattedErr.includes("stdout:"));

  const mockExecFail = (file, args, opts, cb) => {
    const err = new Error("Command failed: claude --bg");
    err.code = 1;
    cb(err, "", "Workspace not trusted");
  };

  await assert.rejects(
    async () => startClaudeSession({
      folder: claudeTestDir,
      prompt: "test error",
      config: DEFAULT_CONFIG,
      execFileFn: mockExecFail,
      claudeExec: "/fake/claude"
    }),
    (err) => {
      assert.ok(err.message.includes("Workspace not trusted"));
      assert.ok(err.message.includes("exit code / error code: 1"));
      return true;
    }
  );

  // 10r: .sessions.jsonl logging with handoff and outcome
  console.log("  Testing .sessions.jsonl logging with handoff and outcome...");
  const logMailboxDir = path.join(claudeTestDir, "mailbox-log");
  ensureDirectory(logMailboxDir);

  const mockExecLogging = (file, args, opts, cb) => {
    if (args[0] === "--bg") {
      cb(null, "backgrounded · feedbeef · test-logged-session\n", "");
    } else {
      cb(null, JSON.stringify([{ id: "feedbeef", sessionId: "uuid-logged-1234" }]), "");
    }
  };

  const sessionRes = await startClaudeSession({
    folder: claudeTestDir,
    prompt: "Log me please",
    name: "test-logged-session",
    model: "sonnet",
    effort: "high",
    permissionMode: "auto",
    handoff: "background",
    from: "juno",
    deaddropDir: logMailboxDir,
    config: DEFAULT_CONFIG,
    execFileFn: mockExecLogging,
    sleepFn: async () => {},
    claudeExec: "/fake/claude"
  });

  assert.equal(sessionRes.id, "feedbeef");
  assert.equal(sessionRes.sessionId, "uuid-logged-1234");
  assert.equal(sessionRes.handoff, "background");
  assert.equal(sessionRes.outcome, "background");

  const sessionsLogFile = path.join(logMailboxDir, ".sessions.jsonl");
  assert.ok(fs.existsSync(sessionsLogFile), ".sessions.jsonl must exist");
  const logLines = fs.readFileSync(sessionsLogFile, "utf8").trim().split("\n");
  assert.equal(logLines.length, 1);
  const parsedLog = JSON.parse(logLines[0]);
  assert.equal(parsedLog.launcher, "claude");
  assert.equal(parsedLog.from, "juno");
  assert.equal(parsedLog.folder, claudeTestDir);
  assert.equal(parsedLog.name, "test-logged-session");
  assert.equal(parsedLog.model, "sonnet");
  assert.equal(parsedLog.effort, "high");
  assert.equal(parsedLog.permission_mode, "auto");
  assert.equal(parsedLog.handoff, "background");
  assert.equal(parsedLog.outcome, "background");
  assert.equal(parsedLog.id, "feedbeef");
  assert.equal(parsedLog.sessionId, "uuid-logged-1234");
  assert.ok(parsedLog.prompt.includes("[Started via Dead Drop by juno."));
  assert.ok(parsedLog.prompt.includes("Log me please"));

  // 10i: Haiku default and blocked_models denylist (no real launcher: execFileFn is recorded, never run)
  console.log("  Testing Haiku default and blocked_models denylist...");
  const policySpawns = [];
  const policyExec = (file, args, opts, cb) => {
    if (args[0] === "--bg") {
      policySpawns.push(args);
      cb(null, "backgrounded · 1234abcd · policy\n", "");
    } else {
      cb(null, "[]", "");
    }
  };
  const modelArg = (args) => args[args.indexOf("--model") + 1];
  const policyDeaddropDir = path.join(claudeTestDir, "policy-deaddrop");
  const blockedDeaddropDir = path.join(claudeTestDir, "blocked-deaddrop");
  ensureDirectory(policyDeaddropDir);
  ensureDirectory(blockedDeaddropDir);
  const launchPolicy = (overrides) => startClaudeSession({
    folder: claudeTestDir,
    prompt: "policy test",
    handoff: "background",
    deaddropDir: policyDeaddropDir,
    execFileFn: policyExec,
    sleepFn: async () => {},
    claudeExec: "/fake/claude",
    ...overrides
  });

  // No model given and no config file: Haiku, not Sonnet
  await launchPolicy({});
  assert.equal(policySpawns.length, 1);
  assert.equal(modelArg(policySpawns[0]), "claude-haiku-5-5");

  // No model given and config lacks default_model: Haiku
  await launchPolicy({ config: { agents: { claude: { default_permission_mode: "auto" } } } });
  assert.equal(modelArg(policySpawns.at(-1)), "claude-haiku-5-5");

  // Explicit blocked models are rejected with the pattern named, before any spawn or log line
  const sonnetBlockedConfig = { agents: { claude: { blocked_models: ["*sonnet*"] } } };
  const spawnsBeforeBlocked = policySpawns.length;
  for (const model of ["sonnet", "claude-sonnet-5-5", "SONNET"]) {
    await assert.rejects(
      () => launchPolicy({ model, config: sonnetBlockedConfig, deaddropDir: blockedDeaddropDir }),
      (err) => err.message === `Model '${model}' is blocked by agents.claude.blocked_models (pattern '*sonnet*'). Choose another model, e.g. claude-haiku-5-5.`
    );
  }
  assert.equal(policySpawns.length, spawnsBeforeBlocked, "blocked models must not spawn");
  assert.equal(fs.existsSync(path.join(blockedDeaddropDir, ".sessions.jsonl")), false, "blocked models must not log");

  // A blocked default_model is caught too, because the check runs on the resolved model
  await assert.rejects(
    () => launchPolicy({
      config: { agents: { claude: { default_model: "claude-sonnet-5-5", blocked_models: ["claude-sonnet-*"] } } },
      deaddropDir: blockedDeaddropDir
    }),
    /Model 'claude-sonnet-5-5' is blocked by agents\.claude\.blocked_models \(pattern 'claude-sonnet-\*'\)/
  );
  assert.equal(policySpawns.length, spawnsBeforeBlocked, "blocked default_model must not spawn");
  assert.equal(fs.existsSync(path.join(blockedDeaddropDir, ".sessions.jsonl")), false, "blocked default_model must not log");

  // Unblocked models still launch, including Opus under a Sonnet-only denylist
  for (const model of ["claude-haiku-5-5", "opus"]) {
    await launchPolicy({ model, config: sonnetBlockedConfig, deaddropDir: blockedDeaddropDir });
    assert.equal(modelArg(policySpawns.at(-1)), model);
  }

  // Malformed blocked_models fails closed for every start, even a Haiku one
  const spawnsBeforeMalformed = policySpawns.length;
  for (const malformed of ["sonnet", [123], [""], [null], {}]) {
    await assert.rejects(
      () => launchPolicy({
        model: "claude-haiku-5-5",
        config: { agents: { claude: { blocked_models: malformed } } },
        deaddropDir: blockedDeaddropDir
      }),
      /agents\.claude\.blocked_models must be an array of non-empty strings/
    );
  }
  assert.equal(policySpawns.length, spawnsBeforeMalformed, "malformed blocked_models must not spawn");

  // A non-string default_model fails closed as well
  await assert.rejects(
    () => launchPolicy({ config: { agents: { claude: { default_model: 5 } } }, deaddropDir: blockedDeaddropDir }),
    /model must be a non-empty string/
  );
  assert.equal(policySpawns.length, spawnsBeforeMalformed, "non-string default_model must not spawn");

  // An unparseable .config.json fails closed too: defaults would drop the user's blocked_models
  const corruptDeaddropDir = path.join(claudeTestDir, "corrupt-deaddrop");
  ensureDirectory(corruptDeaddropDir);
  fs.writeFileSync(path.join(corruptDeaddropDir, ".config.json"), "{not json");
  await assert.rejects(
    () => launchPolicy({ model: "sonnet", deaddropDir: corruptDeaddropDir }),
    (err) => err.message.includes(path.join(corruptDeaddropDir, ".config.json")) && err.message.includes("is not valid JSON")
  );
  assert.equal(policySpawns.length, spawnsBeforeMalformed, "unparseable config must not spawn");

  // findBlockingPattern: whole-string, case-insensitive, literal dots, * spans newlines
  assert.equal(findBlockingPattern("claude-sonnet-5-5", ["sonnet"]), null, "a bare pattern matches only the whole string");
  assert.equal(findBlockingPattern("claude-sonnet-5-5", ["*sonnet*"]), "*sonnet*");
  assert.equal(findBlockingPattern("claude-sonnet-5-5", ["claude-sonnet-*"]), "claude-sonnet-*");
  assert.equal(findBlockingPattern("SONNET", ["sonnet"]), "sonnet", "matching is case-insensitive");
  assert.equal(findBlockingPattern("  SONNET  ", ["sonnet"]), "sonnet", "the model is trimmed before matching");
  assert.equal(findBlockingPattern("claudeXsonnet", ["claude.sonnet"]), null, "regex metacharacters are literal");
  assert.equal(findBlockingPattern("claude.sonnet", ["claude.sonnet"]), "claude.sonnet");
  assert.equal(findBlockingPattern("claude\nsonnet", ["*sonnet*"]), "*sonnet*", "the wildcard spans newlines");
  assert.equal(findBlockingPattern("claude-haiku-5-5", ["*sonnet*", "*opus*"]), null);
  assert.equal(findBlockingPattern("opus", ["*sonnet*", "*opus*"]), "*opus*");
  assert.equal(findBlockingPattern("anything", ["*"]), "*");
  assert.equal(findBlockingPattern("opus", []), null);
  assert.throws(() => findBlockingPattern("", ["*"]), /model must be a non-empty string/);
  assert.throws(() => findBlockingPattern("opus", "sonnet"), /blocked_models must be an array of non-empty strings/);
  assert.throws(() => findBlockingPattern("opus", ["  "]), /blocked_models must be an array of non-empty strings/);

  // 10s: End-to-end MCP Client tool call start_session in desktop mode
  console.log("  Testing end-to-end MCP Client start_session in desktop mode...");
  const e2eMcpDir = path.join(claudeTestDir, "e2e-mcp");
  ensureDirectory(e2eMcpDir);

  // Create mock claude executable script
  const mockClaudeScript = path.join(e2eMcpDir, "mock_claude.sh");
  fs.writeFileSync(mockClaudeScript, `#!/bin/sh
if [ "$1" = "--bg" ]; then
  echo "Starting background service…"
  echo "backgrounded · 7f8a9b0c · $3"
  exit 0
elif [ "$1" = "agents" ] && [ "$2" = "--json" ] && [ "$3" = "--all" ]; then
  cat << 'JSONEOF'
[
  {
    "id": "7f8a9b0c",
    "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "name": "mock-name",
    "cwd": "$PWD",
    "status": "idle",
    "pid": 99999
  }
]
JSONEOF
  exit 0
elif [ "$1" = "stop" ]; then
  echo "Stopped session $2"
  exit 0
else
  echo "Unknown command: $@" >&2
  exit 1
fi
`, { mode: 0o755 });

  const mockOpenScript = path.join(e2eMcpDir, "mock_open.sh");
  fs.writeFileSync(mockOpenScript, `#!/bin/sh\nexit 0\n`, { mode: 0o755 });

  const mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "index.js"), "--agent=claude"],
    env: {
      ...process.env,
      DEADDROP_DIR: e2eMcpDir,
      DEADDROP_CLAUDE_PATH: mockClaudeScript,
      DEADDROP_OPEN_BIN: mockOpenScript
    }
  });

  const mcpClient = new Client({ name: "mcp-test-client", version: "1.0.0" }, { capabilities: {} });
  await mcpClient.connect(mcpTransport);

  try {
    // Successful start_session call (defaults to desktop handoff)
    const startRes = await mcpClient.callTool({
      name: "start_session",
      arguments: {
        folder: claudeTestDir,
        name: "mcp-desktop-session",
        model: "sonnet",
        effort: "medium",
        permission_mode: "auto"
      }
    });

    assert.equal(startRes.isError, undefined);
    const text = startRes.content[0].text;
    assert.ok(text.includes("Started Claude Code session 'mcp-desktop-session'"));
    assert.ok(text.includes("ID: 7f8a9b0c"));
    assert.ok(text.includes("Desktop session ID: local_a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
    assert.ok(text.includes('To give it the task so it runs live in the desktop app, call the desktop app\'s send_message tool with session_id "local_a1b2c3d4-e5f6-7890-abcd-ef1234567890" and your task as the message. If you don\'t have that tool, call start_session again with handoff: "background".'));

    // Verify sessions.jsonl created by MCP tool call
    const mcpLogFile = path.join(e2eMcpDir, ".sessions.jsonl");
    assert.ok(fs.existsSync(mcpLogFile));
    const mcpLogData = JSON.parse(fs.readFileSync(mcpLogFile, "utf8").trim());
    assert.equal(mcpLogData.id, "7f8a9b0c");
    assert.equal(mcpLogData.sessionId, "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
    assert.equal(mcpLogData.handoff, "desktop");
    assert.equal(mcpLogData.outcome, "handed_off");

    // Rejected permission_mode call
    const rejectRes = await mcpClient.callTool({
      name: "start_session",
      arguments: {
        folder: claudeTestDir,
        prompt: "Unsafe task",
        permission_mode: "bypassPermissions"
      }
    });
    assert.equal(rejectRes.isError, true);
    assert.ok(rejectRes.content[0].text.includes("Permission mode 'bypassPermissions' is not allowed"));

    // Background handoff requiring prompt
    const noPromptBgRes = await mcpClient.callTool({
      name: "start_session",
      arguments: {
        folder: claudeTestDir,
        handoff: "background"
      }
    });
    assert.equal(noPromptBgRes.isError, true);
    assert.ok(noPromptBgRes.content[0].text.includes("Missing required parameter: 'prompt'"));
  } finally {
    await mcpClient.close();
  }

  // 10t: wakeViaClaudeCli: idle -> re-check -> stop -> resume with --model haiku
  console.log("  Testing wakeViaClaudeCli: idle -> stop -> resume with --model haiku...");
  const wakeIdleDir = path.join(claudeTestDir, "wake-idle");
  ensureDirectory(wakeIdleDir);
  const idleCalls = [];
  const idleExec = (file, args, opts, cb) => {
    idleCalls.push({ file, args });
    if (args[0] === "agents") {
      cb(null, JSON.stringify([
        { id: "aa11bb22", kind: "background", sessionId: "uuid-idle-1111", status: "idle", pid: 12345 }
      ]), "");
    } else if (args[0] === "stop") {
      assert.equal(args[1], "aa11bb22");
      cb(null, "stopped aa11bb22", "");
    } else if (args[0] === "--bg") {
      cb(null, "backgrounded · cc33dd44 · worker", "");
    } else {
      cb(new Error(`Unexpected args: ${args.join(" ")}`), "", "");
    }
  };
  const idleWakeRes = await wakeViaClaudeCli({
    config: { agents: { claude: {}, "claude-worker": { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-idle-1111" } } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-idle-1111" },
    to: "claude-worker",
    from: "builder",
    filename: "2026-12-08_193000_builder_to_claude-worker_task.md",
    deaddropDir: wakeIdleDir,
    execFileFn: idleExec
  });
  assert.equal(idleWakeRes.woke, true);
  assert.equal(idleWakeRes.sessionId, "uuid-idle-1111");
  assert.equal(idleWakeRes.model, "haiku");
  // Expect: agents (initial check), agents (pre-stop re-check), stop, --bg --resume
  assert.equal(idleCalls.length, 4);
  assert.deepEqual(idleCalls[0].args, ["agents", "--json", "--all"]);
  assert.deepEqual(idleCalls[1].args, ["agents", "--json", "--all"]);
  assert.deepEqual(idleCalls[2].args, ["stop", "aa11bb22"]);
  assert.deepEqual(idleCalls[3].args.slice(0, 5), ["--bg", "--resume", "uuid-idle-1111", "--model", "haiku"]);
  assert.equal(idleCalls[3].args.length, 6, "Resume argv must not pass extra flags beyond --bg --resume <id> --model <model> <text>");
  assert.equal(
    idleCalls[3].args[5],
    `New Dead Drop mail for 'claude-worker' from builder: 2026-12-08_193000_builder_to_claude-worker_task.md. Read it with read_messages using for: "claude-worker", and reply with send_message using from: "claude-worker".`
  );

  // 10u: wakeViaClaudeCli: busy -> skip (both initial busy and went-busy right before stop)
  console.log("  Testing wakeViaClaudeCli: busy -> skip (no stop, no resume)...");
  const wakeBusyDir = path.join(claudeTestDir, "wake-busy");
  ensureDirectory(wakeBusyDir);
  const busyCalls = [];
  const busyRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-busy-2222" },
    to: "claude-worker",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeBusyDir,
    execFileFn: (file, args, opts, cb) => {
      busyCalls.push(args);
      cb(null, JSON.stringify([
        { id: "bb22cc33", kind: "background", sessionId: "uuid-busy-2222", status: "running", pid: 22222 }
      ]), "");
    }
  });
  assert.equal(busyRes.woke, false);
  assert.equal(busyRes.reason, "session busy; mail left unread");
  assert.equal(busyCalls.length, 1);

  let raceCheckCount = 0;
  const raceCalls = [];
  const raceRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-race-3333" },
    to: "claude-worker",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeBusyDir,
    execFileFn: (file, args, opts, cb) => {
      raceCalls.push(args);
      raceCheckCount++;
      const status = raceCheckCount === 1 ? "idle" : "running";
      cb(null, JSON.stringify([
        { id: "cc33dd44", kind: "background", sessionId: "uuid-race-3333", status, pid: 33333 }
      ]), "");
    }
  });
  assert.equal(raceRes.woke, false);
  assert.equal(raceRes.reason, "session busy; mail left unread");
  assert.equal(raceCalls.length, 2, "Must re-check agents --json --all and abort before stop");

  // 10v: wakeViaClaudeCli: not-listed or stopped -> resume without stop
  console.log("  Testing wakeViaClaudeCli: not-listed or stopped -> resume without stop...");
  const wakeStoppedDir = path.join(claudeTestDir, "wake-stopped");
  ensureDirectory(wakeStoppedDir);
  const stoppedCalls = [];
  const stoppedRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-stopped-4444" },
    to: "claude-worker",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeStoppedDir,
    execFileFn: (file, args, opts, cb) => {
      stoppedCalls.push(args);
      if (args[0] === "agents") {
        cb(null, JSON.stringify([
          { id: "dd44ee55", kind: "background", sessionId: "uuid-stopped-4444", state: "stopped" }
        ]), "");
      } else {
        cb(null, "backgrounded · ee55ff66 · worker", "");
      }
    }
  });
  assert.equal(stoppedRes.woke, true);
  assert.equal(stoppedCalls.length, 2);
  assert.equal(stoppedCalls[0][0], "agents");
  assert.equal(stoppedCalls[1][0], "--bg");
  assert.ok(stoppedCalls[1].includes("--model"));
  assert.equal(stoppedCalls[1][stoppedCalls[1].indexOf("--model") + 1], "haiku");

  // 10w: wakeViaClaudeCli: desktop/interactive session -> refuse without copy
  console.log("  Testing wakeViaClaudeCli: desktop/interactive session -> refuse without copy...");
  const wakeDesktopDir = path.join(claudeTestDir, "wake-desktop");
  ensureDirectory(wakeDesktopDir);
  const desktopCalls = [];
  const desktopTwinRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-desktop-5555" },
    to: "claude-desktop",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeDesktopDir,
    execFileFn: (file, args, opts, cb) => {
      desktopCalls.push(args);
      // Mirrors PR #23 handoff: stopped background entry + live interactive entry share sessionId
      cb(null, JSON.stringify([
        { id: "ff66aa77", kind: "background", sessionId: "uuid-desktop-5555", state: "stopped" },
        { pid: 55555, kind: "interactive", sessionId: "uuid-desktop-5555", status: "idle" }
      ]), "");
    }
  });
  assert.equal(desktopTwinRes.woke, false);
  assert.ok(desktopTwinRes.reason.includes("interactive"));
  assert.equal(desktopCalls.length, 1, "Must never stop or resume an interactive/desktop session");

  // 10x: wakeViaClaudeCli: missing/invalid session_id and blocked_models (*sonnet*)
  console.log("  Testing wakeViaClaudeCli: missing/invalid session_id and blocked_models...");
  const missingIdRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "" },
    to: "claude-empty",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeDesktopDir
  });
  assert.equal(missingIdRes.woke, false);
  assert.ok(missingIdRes.reason.includes("session_id missing or invalid"));

  const dashIdRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "--evil" },
    to: "claude-dash",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeDesktopDir
  });
  assert.equal(dashIdRes.woke, false);

  const blockedSonnetRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-sonnet-6666", model: "claude-sonnet-4-5" },
    to: "claude-sonnet",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeDesktopDir,
    execFileFn: () => { throw new Error("Should not execute claude when model is blocked"); }
  });
  assert.equal(blockedSonnetRes.woke, false);
  assert.ok(blockedSonnetRes.reason.includes("blocked"));

  const malformedBlockRes = await wakeViaClaudeCli({
    config: { agents: { claude: { blocked_models: "sonnet" } } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-malformed-7777" },
    to: "claude-malformed",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeDesktopDir,
    execFileFn: () => { throw new Error("Should fail closed on malformed blocked_models"); }
  });
  assert.equal(malformedBlockRes.woke, false);
  assert.ok(malformedBlockRes.reason.includes("blocked_models must be an array"));

  // 10y: wakeViaClaudeCli: cross-process lock contention & stale lock cleanup
  console.log("  Testing wakeViaClaudeCli: cross-process lock contention and stale lock cleanup...");
  const wakeLockDir = path.join(claudeTestDir, "wake-lock");
  ensureDirectory(wakeLockDir);
  const activeLockPath = path.join(wakeLockDir, ".claude-wake-uuid-locked-8888.lock");
  fs.writeFileSync(activeLockPath, JSON.stringify({ pid: process.pid, sessionId: "uuid-locked-8888" }));
  assert.equal(isClaudeWakeActive("uuid-locked-8888", { deaddropDir: wakeLockDir }), true);
  const contendedRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-locked-8888" },
    to: "claude-locked",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeLockDir,
    execFileFn: () => { throw new Error("Should not execute claude while lock is held"); }
  });
  assert.equal(contendedRes.woke, false);
  assert.ok(contendedRes.reason.includes("Wake already in progress"));
  fs.unlinkSync(activeLockPath);

  // Stale lock with dead PID should be cleaned up and wake should proceed
  const staleLockPath = path.join(wakeLockDir, ".claude-wake-uuid-stale-9999.lock");
  fs.writeFileSync(staleLockPath, JSON.stringify({ pid: 99999999, sessionId: "uuid-stale-9999" }));
  const staleRes = await wakeViaClaudeCli({
    config: { agents: { claude: {} } },
    agentConfig: { wake_on_mail: true, wake_method: "cli_resume", session_id: "uuid-stale-9999" },
    to: "claude-stale",
    from: "builder",
    filename: "msg.md",
    deaddropDir: wakeLockDir,
    execFileFn: (file, args, opts, cb) => {
      if (args[0] === "agents") cb(null, "[]", "");
      else cb(null, "backgrounded · 11223344 · worker", "");
    }
  });
  assert.equal(staleRes.woke, true);
  assert.equal(fs.existsSync(staleLockPath), false, "Lock file must be released after wake completes");

  // 10z: startClaudeSession with register_as (background) & desktop rejection
  console.log("  Testing startClaudeSession with register_as (background) and desktop rejection...");
  const regDir = path.join(claudeTestDir, "register-as");
  ensureDirectory(regDir);
  await assert.rejects(
    () => startClaudeSession({
      folder: claudeTestDir,
      prompt: "Desktop task",
      handoff: "desktop",
      register_as: "desktop-reg",
      deaddropDir: regDir,
      claudeExec: "/fake/claude",
      execFileFn: () => { throw new Error("Should not launch when register_as is used with desktop"); }
    }),
    /register_as requires handoff: 'background'/
  );

  let observedPromptArg = "";
  let sawReservationDuringSpawn = false;
  const regRes = await startClaudeSession({
    folder: claudeTestDir,
    prompt: "Check Dead Drop mail",
    name: "bg-reg-session",
    handoff: "background",
    register_as: "bg-claude",
    from: "orchestrator",
    deaddropDir: regDir,
    claudeExec: "/fake/claude",
    sleepFn: async () => {},
    execFileFn: (file, args, opts, cb) => {
      if (args[0] === "--bg") {
        observedPromptArg = args[args.length - 1];
        const onDisk = loadConfig(regDir);
        sawReservationDuringSpawn = Boolean(onDisk.agents["bg-claude"] && onDisk.agents["bg-claude"].pending_pid);
        cb(null, "backgrounded · 99aabbcc · bg-reg-session", "");
      } else if (args[0] === "agents") {
        cb(null, JSON.stringify([
          { id: "99aabbcc", kind: "background", sessionId: "uuid-bg-reg-0001", status: "idle" }
        ]), "");
      }
    }
  });
  assert.equal(sawReservationDuringSpawn, true, "register_as must reserve name in .config.json before spawn");
  assert.equal(regRes.register_as, "bg-claude");
  assert.equal(regRes.sessionId, "uuid-bg-reg-0001");
  assert.ok(observedPromptArg.includes('Your Dead Drop recipient name is "bg-claude"'));
  const regConfig = loadConfig(regDir);
  assert.equal(regConfig.agents["bg-claude"].wake_on_mail, true);
  assert.equal(regConfig.agents["bg-claude"].wake_method, "cli_resume");
  assert.equal(regConfig.agents["bg-claude"].session_id, "uuid-bg-reg-0001");
  assert.equal(regConfig.agents["bg-claude"].pending_pid, null);

  // Refuses already-registered name
  await assert.rejects(
    () => startClaudeSession({
      folder: claudeTestDir,
      prompt: "Duplicate",
      handoff: "background",
      register_as: "bg-claude",
      deaddropDir: regDir,
      claudeExec: "/fake/claude"
    }),
    /already an agent in \.config\.json/
  );

  // 10aa: End-to-end sendMessage wake via cli_resume with fake claude binary
  console.log("  Testing end-to-end sendMessage wake via cli_resume with fake claude binary...");
  const e2eWakeDir = path.join(claudeTestDir, "e2e-cli-resume-wake");
  ensureDirectory(e2eWakeDir);
  const wakeLogFile = path.join(e2eWakeDir, "fake-claude-calls.log");
  const fakeWakeClaude = path.join(e2eWakeDir, "fake_claude.sh");
  fs.writeFileSync(fakeWakeClaude, `#!/bin/sh
echo "$@" >> "${wakeLogFile}"
if [ "$1" = "agents" ] && [ "$2" = "--json" ] && [ "$3" = "--all" ]; then
  echo '[{"id":"a1b2c3d4","kind":"background","sessionId":"uuid-e2e-wake-1234","status":"idle","pid":44444}]'
  exit 0
elif [ "$1" = "stop" ]; then
  echo "stopped $2"
  exit 0
elif [ "$1" = "--bg" ]; then
  echo "backgrounded · e5f6a7b8 · worker"
  exit 0
fi
exit 1
`, { mode: 0o755 });

  fs.writeFileSync(path.join(e2eWakeDir, ".config.json"), JSON.stringify({
    agents: {
      claude: { cli_path: fakeWakeClaude },
      "worker-1": {
        wake_on_mail: true,
        wake_method: "cli_resume",
        session_id: "uuid-e2e-wake-1234"
      }
    }
  }, null, 2));

  const mailRes = await sendMessage({
    to: "worker-1",
    from: "claude",
    subject: "Secret Subject Should Not Appear",
    body: "Secret body should not appear",
    deaddropDir: e2eWakeDir
  });
  assert.equal(mailRes.wakeResult.woke, true);
  const loggedCalls = fs.readFileSync(wakeLogFile, "utf8");
  assert.ok(loggedCalls.includes("--bg --resume uuid-e2e-wake-1234 --model haiku"));
  assert.ok(loggedCalls.includes(`New Dead Drop mail for 'worker-1' from claude: ${mailRes.filename}.`));
  assert.equal(loggedCalls.includes("Secret Subject"), false);
  assert.equal(loggedCalls.includes("Secret body"), false);

  console.log("✓ All Claude CLI & start_session MCP Tool tests passed");
}
