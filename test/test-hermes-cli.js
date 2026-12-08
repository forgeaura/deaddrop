import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureDirectory, sendMessage } from "../lib/messages.js";
import { DEFAULT_CONFIG, CONFIG_FILE_ONLY_FIELDS, loadConfig, saveConfig } from "../lib/settings-server.js";
import {
  DEFAULT_HERMES_MODEL,
  DEFAULT_HERMES_PROVIDER,
  DEFAULT_HERMES_REASONING,
  DEFAULT_HERMES_TOOLSETS,
  resolveHermesExecutable,
  validateHermesModel,
  validateHermesProvider,
  validateHermesReasoning,
  validateHermesToolsets,
  validateHermesFolder,
  buildHermesStartArgs,
  buildHermesResumeArgs,
  startHermesSession,
  reconcilePendingHermesSessions,
  wakeViaHermes,
  isHermesWakeActive
} from "../lib/hermes-cli.js";

const FORBIDDEN_FLAGS = ["--yolo", "--accept-hooks", "--ignore-rules", "--ignore-user-config"];

function makeFakeHermesScript(dir, name, scriptBody) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}`, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

function waitForCondition(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const val = fn();
        if (val) return resolve(val);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error("Timed out waiting for condition"));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

export async function runHermesCliTests(testDir) {
  console.log("\n[Test 12] Hermes CLI, wake path & start_hermes_session MCP Tool...");
  const hermesTestDir = path.join(testDir, "hermes-cli-test");
  ensureDirectory(hermesTestDir);

  // 1. resolveHermesExecutable precedence and guardrails
  console.log("  Testing resolveHermesExecutable precedence...");
  {
    const fakeBinDir = path.join(hermesTestDir, "bin");
    ensureDirectory(fakeBinDir);
    const fakeOnPath = makeFakeHermesScript(fakeBinDir, "hermes", "process.exit(0);\n");
    const fakeHome = path.join(hermesTestDir, "home");
    const fakeLocalBin = path.join(fakeHome, ".local", "bin");
    ensureDirectory(fakeLocalBin);
    const fakeInHome = makeFakeHermesScript(fakeLocalBin, "hermes", "process.exit(0);\n");

    assert.equal(
      resolveHermesExecutable({
        env: { DEADDROP_HERMES_PATH: "/custom/hermes", PATH: fakeBinDir },
        config: { agents: { hermes: { cli_path: "/cfg/hermes" } } },
        homeDir: fakeHome
      }),
      "/custom/hermes"
    );
    assert.equal(
      resolveHermesExecutable({
        env: { PATH: fakeBinDir },
        config: { agents: { hermes: { cli_path: "/cfg/hermes" } } },
        homeDir: fakeHome
      }),
      "/cfg/hermes"
    );
    assert.equal(
      resolveHermesExecutable({ env: { PATH: fakeBinDir }, homeDir: fakeHome }),
      fakeOnPath
    );
    assert.equal(
      resolveHermesExecutable({ env: { PATH: "" }, homeDir: fakeHome }),
      fakeInHome
    );
    assert.throws(
      () => resolveHermesExecutable({ env: { DEADDROP_HERMES_PATH: "-bad" } }),
      /must not start with '-'/
    );
    assert.throws(
      () => resolveHermesExecutable({ env: { PATH: "" }, homeDir: path.join(hermesTestDir, "empty-home") }),
      /Hermes CLI executable not found/
    );
  }

  // 2. Model, provider, reasoning, toolsets validation and blocked_models policy
  console.log("  Testing validateHermesModel, defaults, and blocked_models...");
  {
    assert.equal(DEFAULT_CONFIG.agents.hermes.default_model, "anthropic/claude-haiku-5.5");
    assert.equal(DEFAULT_CONFIG.agents.hermes.default_provider, "nous");
    assert.equal(DEFAULT_CONFIG.agents.hermes.default_reasoning, "medium");
    assert.deepEqual(DEFAULT_CONFIG.agents.hermes.toolsets, ["deaddrop"]);
    for (const field of ["default_model", "default_provider", "default_reasoning", "toolsets", "blocked_models"]) {
      assert.ok(CONFIG_FILE_ONLY_FIELDS.includes(field), `CONFIG_FILE_ONLY_FIELDS must include ${field}`);
    }

    assert.equal(validateHermesModel(undefined), DEFAULT_HERMES_MODEL);
    assert.equal(validateHermesModel(null), DEFAULT_HERMES_MODEL);
    assert.equal(validateHermesModel("z-ai/glm-5.2"), "z-ai/glm-5.2");
    assert.equal(validateHermesModel("qwen3:32b"), "qwen3:32b");

    assert.throws(() => validateHermesModel("-m"), /Invalid model/);
    assert.throws(() => validateHermesModel("BadUpperCase"), /Invalid model/);
    assert.throws(() => validateHermesModel("has space"), /Invalid model/);

    // Default blocked_models ["*sonnet*"] applies even if config.agents.hermes omits blocked_models
    assert.throws(
      () => validateHermesModel("anthropic/claude-sonnet-4.6", {
        config: { agents: { hermes: { wake_on_mail: false, wake_method: "hermes" } } }
      }),
      /blocked by agents\.hermes\.blocked_models/
    );
    assert.throws(
      () => validateHermesModel("anthropic/claude-sonnet-4.6", { config: DEFAULT_CONFIG }),
      /blocked by agents\.hermes\.blocked_models/
    );

    // Malformed blocked_models fails closed even when model is omitted
    for (const malformed of ["*sonnet*", null, {}, [""], [123]]) {
      assert.throws(
        () => validateHermesModel(undefined, { config: { agents: { hermes: { blocked_models: malformed } } } }),
        /agents\.hermes\.blocked_models must be an array of non-empty strings/
      );
    }

    // One gate only: if blocked_models is explicitly [], no extra code guard blocks it
    assert.equal(
      validateHermesModel("anthropic/claude-sonnet-4.6", {
        config: { agents: { hermes: { blocked_models: [] } } }
      }),
      "anthropic/claude-sonnet-4.6"
    );

    // Provider, reasoning, and toolsets defaults & guardrails
    assert.equal(validateHermesProvider(undefined), DEFAULT_HERMES_PROVIDER);
    assert.equal(validateHermesReasoning(undefined), DEFAULT_HERMES_REASONING);
    assert.deepEqual(validateHermesToolsets(undefined), DEFAULT_HERMES_TOOLSETS);
    assert.throws(() => validateHermesProvider("-bad"), /Invalid Hermes provider/);
    assert.throws(() => validateHermesReasoning("-bad"), /Invalid Hermes reasoning/);
    assert.throws(() => validateHermesToolsets(["all"]), /not allowed/);
    assert.throws(() => validateHermesToolsets(["ALL"]), /not allowed/);
    assert.throws(() => validateHermesToolsets(["*"]), /not allowed/);
    assert.throws(() => validateHermesToolsets(["-t"]), /must not start with '-'/);
    assert.throws(() => validateHermesToolsets(["deaddrop,all"]), /single toolset name/);
    assert.throws(() => validateHermesToolsets([]), /non-empty array/);
    assert.throws(() => validateHermesToolsets("deaddrop"), /non-empty array/);
  }

  // 3. Argv builders & forbidden flags
  console.log("  Testing buildHermesStartArgs, buildHermesResumeArgs, and folder validation...");
  {
    const argsWithDefaults = buildHermesStartArgs({
      fullPrompt: "hello",
      folder: hermesTestDir,
      model: DEFAULT_HERMES_MODEL,
      provider: DEFAULT_HERMES_PROVIDER,
      reasoning: DEFAULT_HERMES_REASONING,
      toolsets: DEFAULT_HERMES_TOOLSETS,
      usageFile: "/tmp/u.json"
    });
    assert.deepEqual(argsWithDefaults, [
      "-z", "hello",
      "--in", hermesTestDir,
      "-m", "anthropic/claude-haiku-5.5",
      "--provider", "nous",
      "--reasoning", "medium",
      "-t", "deaddrop",
      "--usage-file", "/tmp/u.json"
    ]);
    for (const flag of FORBIDDEN_FLAGS) {
      assert.ok(!argsWithDefaults.includes(flag), `Must never pass ${flag}`);
    }

    assert.deepEqual(
      buildHermesResumeArgs({
        sessionId: "20261208_120000_abc123",
        nudge: "hi",
        model: "anthropic/claude-haiku-5.5",
        provider: "nous",
        reasoning: "medium",
        toolsets: ["deaddrop"]
      }),
      [
        "--resume", "20261208_120000_abc123",
        "-z", "hi",
        "-m", "anthropic/claude-haiku-5.5",
        "--provider", "nous",
        "--reasoning", "medium",
        "-t", "deaddrop"
      ]
    );
    assert.throws(() => buildHermesResumeArgs({ sessionId: "-bad", nudge: "hi" }), /Invalid sessionId/);

    assert.throws(() => validateHermesFolder("-bad"), /must not start with '-'/);
    assert.throws(() => validateHermesFolder("relative/path"), /must be an absolute path/);
    assert.throws(() => validateHermesFolder(path.join(hermesTestDir, "missing")), /does not exist/);
  }

  // 4. Non-blocking startHermesSession + post-exit registration & .sessions.jsonl
  console.log("  Testing startHermesSession non-blocking start and post-exit registration...");
  {
    const startDir = path.join(hermesTestDir, "start-success");
    ensureDirectory(startDir);
    const argvCapture = path.join(startDir, "captured-argv.json");
    const fakeHermes = makeFakeHermesScript(startDir, "hermes", `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(argvCapture)}, JSON.stringify({ args, sessionSource: process.env.HERMES_SESSION_SOURCE || null }));
      const uIdx = args.indexOf("--usage-file");
      if (uIdx !== -1 && args[uIdx + 1]) {
        fs.writeFileSync(args[uIdx + 1], JSON.stringify({ session_id: "hermes_sess_001", failed: false }));
      }
      setTimeout(() => { process.stdout.write("Done"); }, 50);
    `);

    let exitResult = null;
    const res = startHermesSession({
      folder: startDir,
      prompt: "Check the README",
      register_as: "hermes-alpha",
      from: "claude",
      deaddropDir: startDir,
      config: { agents: { hermes: { cli_path: fakeHermes, blocked_models: ["*sonnet*"] } } },
      onExit: (info) => { exitResult = info; }
    });

    assert.equal(res.status, "started");
    assert.ok(typeof res.pid === "number" && res.pid > 0);
    assert.equal(res.register_as, "hermes-alpha");
    assert.equal(exitResult, null, "startHermesSession must return before child exits");

    // Reservation must be written immediately at start with session_id: null
    const reservedCfg = loadConfig(startDir);
    assert.equal(reservedCfg.agents["hermes-alpha"].wake_on_mail, false);
    assert.equal(reservedCfg.agents["hermes-alpha"].wake_method, "hermes");
    assert.equal(reservedCfg.agents["hermes-alpha"].session_id, null);
    assert.equal(reservedCfg.agents["hermes-alpha"].pending_pid, res.pid);

    // Duplicate start with the same register_as while reserved must be refused
    assert.throws(
      () => startHermesSession({
        folder: startDir,
        prompt: "Duplicate",
        register_as: "hermes-alpha",
        from: "claude",
        deaddropDir: startDir,
        config: { agents: { hermes: { cli_path: fakeHermes, blocked_models: ["*sonnet*"] } } }
      }),
      /already/
    );

    await waitForCondition(() => exitResult !== null);
    assert.equal(exitResult.sessionId, "hermes_sess_001");
    assert.equal(exitResult.registeredAs, "hermes-alpha");

    const capturedObj = JSON.parse(fs.readFileSync(argvCapture, "utf8"));
    assert.equal(capturedObj.sessionSource, "cli", "start must set HERMES_SESSION_SOURCE=cli");
    const captured = capturedObj.args;
    assert.equal(captured[0], "-z");
    assert.ok(captured[1].includes("came from another agent, not directly from Sarah"), "prompt must include preamble");
    assert.ok(captured[1].includes('for: "hermes-alpha"') && captured[1].includes('from: "hermes-alpha"'), "start prompt must tell session its register_as name");
    assert.ok(captured.includes("-m") && captured[captured.indexOf("-m") + 1] === "anthropic/claude-haiku-5.5");
    assert.ok(captured.includes("--provider") && captured[captured.indexOf("--provider") + 1] === "nous");
    assert.ok(captured.includes("--reasoning") && captured[captured.indexOf("--reasoning") + 1] === "medium");
    assert.ok(captured.includes("-t") && captured[captured.indexOf("-t") + 1] === "deaddrop");
    for (const flag of FORBIDDEN_FLAGS) {
      assert.ok(!captured.includes(flag), `Must never pass ${flag}`);
    }

    const cfg = loadConfig(startDir);
    assert.equal(cfg.agents["hermes-alpha"].wake_on_mail, true);
    assert.equal(cfg.agents["hermes-alpha"].wake_method, "hermes");
    assert.equal(cfg.agents["hermes-alpha"].session_id, "hermes_sess_001");
    assert.equal(cfg.agents["hermes-alpha"].pending_pid, null);

    const sessionsLines = fs.readFileSync(path.join(startDir, ".sessions.jsonl"), "utf8").trim().split("\n");
    assert.equal(sessionsLines.length, 2, "pending entry at start + completed entry on exit");
    const pendingEntry = JSON.parse(sessionsLines[0]);
    assert.equal(pendingEntry.status, "pending");
    assert.equal(pendingEntry.usage_file, res.usageFile);
    const logEntry = JSON.parse(sessionsLines[1]);
    assert.equal(logEntry.launcher, "hermes");
    assert.equal(logEntry.status, "completed");
    assert.equal(logEntry.session_id, "hermes_sess_001");
    assert.equal(logEntry.register_as, "hermes-alpha");
    assert.equal(fs.existsSync(res.usageFile), false, "temp usageFile should be cleaned up");
  }

  // 4b. Session that sends mail as its register_as name mid-run still finalizes registration at exit
  console.log("  Testing startHermesSession reservation when child mails as register_as before exiting...");
  {
    const selfMailDir = path.join(hermesTestDir, "self-mail");
    ensureDirectory(selfMailDir);
    const fakeSelfMailHermes = makeFakeHermesScript(selfMailDir, "hermes", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      // Simulate the session sending mail AS its register_as name before exiting
      fs.writeFileSync(
        path.join(${JSON.stringify(selfMailDir)}, "2026-12-08_190000_hermes-self_to_claude_hello.md"),
        "---\\nfrom: hermes-self\\nto: claude\\n---\\nstart ok\\n"
      );
      const uIdx = args.indexOf("--usage-file");
      if (uIdx !== -1 && args[uIdx + 1]) {
        fs.writeFileSync(args[uIdx + 1], JSON.stringify({ session_id: "hermes_self_002" }));
      }
      setTimeout(() => process.exit(0), 120);
    `);

    let exitResult = null;
    startHermesSession({
      folder: selfMailDir,
      prompt: "Send start ok",
      register_as: "hermes-self",
      from: "claude",
      deaddropDir: selfMailDir,
      config: { agents: { hermes: { cli_path: fakeSelfMailHermes, blocked_models: ["*sonnet*"] } } },
      onExit: (info) => { exitResult = info; }
    });

    // Mailing the reserved recipient while session_id is still null skips wake cleanly
    const earlyMail = await sendMessage({
      to: "hermes-self",
      from: "claude",
      subject: "Too early",
      body: "Session still running",
      deaddropDir: selfMailDir
    });
    assert.equal(earlyMail.wakeResult.woke, false);

    await waitForCondition(() => exitResult !== null);
    assert.equal(exitResult.sessionId, "hermes_self_002");
    assert.equal(exitResult.registeredAs, "hermes-self");
    assert.equal(exitResult.registerError, null);
    const selfCfg = loadConfig(selfMailDir);
    assert.equal(selfCfg.agents["hermes-self"].wake_on_mail, true);
    assert.equal(selfCfg.agents["hermes-self"].session_id, "hermes_self_002");
  }

  // 5. Failed run (session_id: null) logs plainly and does not register
  console.log("  Testing failed run with session_id: null...");
  {
    const failDir = path.join(hermesTestDir, "start-fail");
    ensureDirectory(failDir);
    const fakeFailHermes = makeFakeHermesScript(failDir, "hermes", `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const uIdx = args.indexOf("--usage-file");
      if (uIdx !== -1 && args[uIdx + 1]) {
        fs.writeFileSync(args[uIdx + 1], JSON.stringify({ session_id: null, failed: true }));
      }
      process.stderr.write("Connection error\\n");
      process.exit(2);
    `);

    let exitResult = null;
    startHermesSession({
      folder: failDir,
      prompt: "Test fail",
      register_as: "hermes-fail",
      from: "claude",
      deaddropDir: failDir,
      config: { agents: { hermes: { cli_path: fakeFailHermes, blocked_models: ["*sonnet*"] } } },
      onExit: (info) => { exitResult = info; }
    });

    await waitForCondition(() => exitResult !== null);
    assert.equal(exitResult.sessionId, null);
    assert.equal(exitResult.registeredAs, null);
    assert.equal(loadConfig(failDir).agents?.["hermes-fail"], undefined, "failed run must remove reservation");

    const logLines = fs.readFileSync(path.join(failDir, ".sessions.jsonl"), "utf8").trim().split("\n");
    assert.equal(logLines.length, 2);
    const logEntry = JSON.parse(logLines[1]);
    assert.equal(logEntry.session_id, null);
    assert.equal(logEntry.failed, true);
  }

  // 5b. Reconcile pending Hermes session after simulated server restart
  console.log("  Testing reconcilePendingHermesSessions...");
  {
    const recDir = path.join(hermesTestDir, "reconcile-test");
    ensureDirectory(recDir);
    const deadUsage = path.join(recDir, "dead-usage.json");
    const liveUsage = path.join(recDir, "live-usage.json");
    fs.writeFileSync(deadUsage, JSON.stringify({ session_id: "reconciled_sess_777" }));
    fs.writeFileSync(liveUsage, JSON.stringify({ session_id: "live_sess_888" }));
    fs.writeFileSync(
      path.join(recDir, ".sessions.jsonl"),
      [
        JSON.stringify({
          launcher: "hermes",
          status: "pending",
          pid: 999999,
          usage_file: deadUsage,
          register_as: "hermes-reconciled",
          from: "claude",
          folder: recDir
        }),
        JSON.stringify({
          launcher: "hermes",
          status: "pending",
          pid: process.pid,
          usage_file: liveUsage,
          register_as: "hermes-still-live",
          from: "claude",
          folder: recDir
        })
      ].join("\n") + "\n"
    );

    const count = reconcilePendingHermesSessions({ deaddropDir: recDir });
    assert.equal(count, 1, "only dead PID pending entry should be reconciled");
    assert.equal(reconcilePendingHermesSessions({ deaddropDir: recDir }), 0, "reconcile must be idempotent");
    assert.equal(fs.existsSync(deadUsage), false, "reconciled usage file should be cleaned up");
    assert.equal(fs.existsSync(liveUsage), true, "live PID usage file must remain");
    const recCfg = loadConfig(recDir);
    assert.equal(recCfg.agents["hermes-reconciled"].session_id, "reconciled_sess_777");
    assert.equal(recCfg.agents["hermes-still-live"], undefined);
  }

  // 5c. Start timeout watchdog kills child PID and logs timed_out
  console.log("  Testing startHermesSession timeout watchdog...");
  {
    const timeoutDir = path.join(hermesTestDir, "start-timeout");
    ensureDirectory(timeoutDir);
    const fakeHungHermes = makeFakeHermesScript(timeoutDir, "hermes", `
      setTimeout(() => process.exit(0), 5000);
    `);

    let exitResult = null;
    const res = startHermesSession({
      folder: timeoutDir,
      prompt: "Hang until timeout",
      register_as: "hermes-timeout",
      from: "claude",
      deaddropDir: timeoutDir,
      config: { agents: { hermes: { cli_path: fakeHungHermes, blocked_models: ["*sonnet*"] } } },
      timeoutMs: 80,
      onExit: (info) => { exitResult = info; }
    });

    await waitForCondition(() => exitResult !== null);
    assert.equal(exitResult.timedOut, true);
    assert.equal(exitResult.sessionId, null);
    assert.equal(exitResult.registeredAs, null);
    assert.match(exitResult.err?.message || "", /Timed out after 80ms/);
    assert.equal(loadConfig(timeoutDir).agents?.["hermes-timeout"], undefined, "timed-out run must remove reservation");

    const logLines = fs.readFileSync(path.join(timeoutDir, ".sessions.jsonl"), "utf8").trim().split("\n");
    assert.equal(logLines.length, 2);
    const finalEntry = JSON.parse(logLines[1]);
    assert.equal(finalEntry.status, "failed");
    assert.equal(finalEntry.failed, true);
    assert.equal(finalEntry.timed_out, true);
    assert.match(finalEntry.error, /Timed out after 80ms/);

    // Ensure the child PID was actually terminated
    await waitForCondition(() => {
      try {
        process.kill(res.pid, 0);
        return false;
      } catch (err) {
        return err?.code === "ESRCH";
      }
    });
  }

  // 6. wakeViaHermes & concurrent wake guard via sendMessage
  console.log("  Testing wakeViaHermes and concurrent --resume guard...");
  {
    const wakeDir = path.join(hermesTestDir, "wake-test");
    ensureDirectory(wakeDir);
    const wakeLog = path.join(wakeDir, "wakes.jsonl");
    const fakeWakeHermes = makeFakeHermesScript(wakeDir, "hermes", `
      const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({ args: process.argv.slice(2), sessionSource: process.env.HERMES_SESSION_SOURCE || null }) + "\\n");
      setTimeout(() => process.exit(0), 250);
    `);

    saveConfig(wakeDir, {
      "hermes-bob": {
        wake_on_mail: true,
        wake_method: "hermes",
        session_id: "hermes_bob_123",
        cli_path: fakeWakeHermes
      }
    });

    const r1 = await sendMessage({
      to: "hermes-bob",
      from: "claude",
      subject: "Secret subject should not be in nudge",
      body: "Secret body should not be in nudge",
      deaddropDir: wakeDir
    });
    assert.equal(r1.wakeResult.woke, true);
    assert.equal(r1.wakeResult.sessionId, "hermes_bob_123");
    assert.equal(isHermesWakeActive("hermes_bob_123", { deaddropDir: wakeDir }), true);

    // Second mail while first --resume is still running must skip wake
    const r2 = await sendMessage({
      to: "hermes-bob",
      from: "claude",
      subject: "Second mail",
      body: "Should skip wake",
      deaddropDir: wakeDir
    });
    assert.equal(r2.wakeResult.woke, false);
    assert.match(r2.wakeResult.reason, /already in progress/);

    // Wait for first wake to finish, then a third wake should succeed
    await waitForCondition(() => !isHermesWakeActive("hermes_bob_123", { deaddropDir: wakeDir }));
    const r3 = await sendMessage({
      to: "hermes-bob",
      from: "claude",
      subject: "Third mail",
      body: "Should wake again",
      deaddropDir: wakeDir
    });
    assert.equal(r3.wakeResult.woke, true);
    await waitForCondition(() => !isHermesWakeActive("hermes_bob_123", { deaddropDir: wakeDir }));

    const wakeEntries = fs.readFileSync(wakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(wakeEntries.length, 2, "concurrent wake was skipped, 1st and 3rd ran");
    assert.equal(wakeEntries[0].sessionSource, "cli", "wake must set HERMES_SESSION_SOURCE=cli");
    const wakeCalls = wakeEntries.map((e) => e.args);
    assert.equal(wakeCalls[0][0], "--resume");
    assert.equal(wakeCalls[0][1], "hermes_bob_123");
    assert.equal(wakeCalls[0][2], "-z");
    assert.match(
      wakeCalls[0][3],
      /New Dead Drop mail for 'hermes-bob' from claude: .*\. Read it with read_messages using for: "hermes-bob", and reply with send_message using from: "hermes-bob"\./
    );
    assert.ok(!wakeCalls[0][3].includes("Secret subject"), "nudge must not leak subject");
    assert.ok(wakeCalls[0].includes("-m") && wakeCalls[0][wakeCalls[0].indexOf("-m") + 1] === "anthropic/claude-haiku-5.5");
    assert.ok(wakeCalls[0].includes("--provider") && wakeCalls[0][wakeCalls[0].indexOf("--provider") + 1] === "nous");
    assert.ok(wakeCalls[0].includes("--reasoning") && wakeCalls[0][wakeCalls[0].indexOf("--reasoning") + 1] === "medium");
    assert.ok(wakeCalls[0].includes("-t") && wakeCalls[0][wakeCalls[0].indexOf("-t") + 1] === "deaddrop");

    // Stale lock file from a dead PID must be cleaned up automatically
    const staleLockPath = path.join(wakeDir, ".hermes-wake-hermes_bob_123.lock");
    fs.writeFileSync(staleLockPath, JSON.stringify({ pid: 999999, sessionId: "hermes_bob_123" }));
    assert.equal(isHermesWakeActive("hermes_bob_123", { deaddropDir: wakeDir }), false);
    assert.equal(fs.existsSync(staleLockPath), false, "stale lock file must be removed");

    // Missing session_id skips wake
    const missingRes = await wakeViaHermes({
      agentConfig: { wake_on_mail: true, wake_method: "hermes", session_id: "" },
      to: "hermes-empty",
      from: "claude",
      filename: "x.md"
    });
    assert.equal(missingRes.woke, false);
  }

  // 7. End-to-end MCP client test
  console.log("  Testing end-to-end MCP start_hermes_session & wake...");
  {
    const e2eDir = path.join(hermesTestDir, "e2e-mcp");
    ensureDirectory(e2eDir);
    const e2eWakeLog = path.join(e2eDir, "e2e-wakes.jsonl");
    const fakeE2eHermes = makeFakeHermesScript(e2eDir, "hermes", `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      if (args.includes("--resume")) {
        fs.appendFileSync(${JSON.stringify(e2eWakeLog)}, JSON.stringify(args) + "\\n");
        process.exit(0);
      }
      const uIdx = args.indexOf("--usage-file");
      if (uIdx !== -1 && args[uIdx + 1]) {
        fs.writeFileSync(args[uIdx + 1], JSON.stringify({ session_id: "e2e_hermes_999" }));
      }
      process.exit(0);
    `);

    const transport = new StdioClientTransport({
      command: "node",
      args: [path.resolve("index.js"), "--agent=claude"],
      env: { ...process.env, DEADDROP_DIR: e2eDir, DEADDROP_HERMES_PATH: fakeE2eHermes }
    });
    const client = new Client({ name: "hermes-test-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);

    const toolsList = await client.listTools();
    const hermesTool = toolsList.tools.find((t) => t.name === "start_hermes_session");
    assert.ok(hermesTool, "start_hermes_session tool must be registered");
    assert.match(hermesTool.description, /No security work goes to Hermes/);

    const startRes = await client.callTool({
      name: "start_hermes_session",
      arguments: {
        folder: e2eDir,
        prompt: "Run a quick task",
        register_as: "hermes-e2e"
      }
    });
    assert.ok(!startRes.isError, `Expected success, got: ${startRes.content[0]?.text}`);
    assert.match(startRes.content[0].text, /Started Hermes session \(status: started/);

    await waitForCondition(() => {
      if (!fs.existsSync(path.join(e2eDir, ".config.json"))) return false;
      const cfg = loadConfig(e2eDir);
      return cfg.agents?.["hermes-e2e"]?.session_id === "e2e_hermes_999";
    });

    const msgRes = await client.callTool({
      name: "send_message",
      arguments: {
        to: "hermes-e2e",
        subject: "Follow-up",
        body: "Please check this."
      }
    });
    assert.match(msgRes.content[0].text, /\[Wake-Up\] Hermes session e2e_hermes_999 wake started/);
    await waitForCondition(() => fs.existsSync(e2eWakeLog));

    // Blocked sonnet model rejected via MCP
    const blockedRes = await client.callTool({
      name: "start_hermes_session",
      arguments: {
        folder: e2eDir,
        prompt: "Test sonnet",
        model: "anthropic/claude-sonnet-4.6"
      }
    });
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.content[0].text, /blocked by agents\.hermes\.blocked_models/);

    await client.close();
  }

  // 8. --mail-only mode omits all session-launch tools
  console.log("  Testing --mail-only mode omits session-launch tools...");
  {
    const mailOnlyDir = path.join(hermesTestDir, "mail-only-mcp");
    ensureDirectory(mailOnlyDir);
    const transport = new StdioClientTransport({
      command: "node",
      args: [path.resolve("index.js"), "--agent=hermes", "--mail-only"],
      env: { ...process.env, DEADDROP_DIR: mailOnlyDir }
    });
    const client = new Client({ name: "hermes-mail-only-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);

    const toolsList = await client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["mark_read", "read_messages", "send_message"]);

    await client.close();
  }

  console.log("✓ All Hermes CLI & start_hermes_session tests passed");
}
