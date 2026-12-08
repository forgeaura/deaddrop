import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureDirectory, sendMessage } from "../lib/messages.js";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../lib/settings-server.js";
import {
  resolveHermesExecutable,
  validateHermesModel,
  validateHermesFolder,
  buildHermesStartArgs,
  buildHermesResumeArgs,
  startHermesSession,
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

  // 2. Model validation and blocked_models policy (no allowlist, one gate)
  console.log("  Testing validateHermesModel and blocked_models...");
  {
    assert.equal(validateHermesModel(undefined), null);
    assert.equal(validateHermesModel(null), null);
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

    // One gate only: if blocked_models is explicitly [], no extra code guard blocks it
    assert.equal(
      validateHermesModel("anthropic/claude-sonnet-4.6", {
        config: { agents: { hermes: { blocked_models: [] } } }
      }),
      "anthropic/claude-sonnet-4.6"
    );
  }

  // 3. Argv builders & forbidden flags
  console.log("  Testing buildHermesStartArgs, buildHermesResumeArgs, and folder validation...");
  {
    const argsNoModel = buildHermesStartArgs({
      fullPrompt: "hello",
      folder: hermesTestDir,
      model: null,
      usageFile: "/tmp/u.json"
    });
    assert.deepEqual(argsNoModel, ["-z", "hello", "--in", hermesTestDir, "--usage-file", "/tmp/u.json"]);
    for (const flag of FORBIDDEN_FLAGS) {
      assert.ok(!argsNoModel.includes(flag), `Must never pass ${flag}`);
    }

    const argsWithModel = buildHermesStartArgs({
      fullPrompt: "hello",
      folder: hermesTestDir,
      model: "z-ai/glm-5.2",
      usageFile: "/tmp/u.json"
    });
    assert.deepEqual(argsWithModel, ["-z", "hello", "--in", hermesTestDir, "-m", "z-ai/glm-5.2", "--usage-file", "/tmp/u.json"]);

    assert.deepEqual(
      buildHermesResumeArgs({ sessionId: "20261208_120000_abc123", nudge: "hi" }),
      ["--resume", "20261208_120000_abc123", "-z", "hi"]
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
      fs.writeFileSync(${JSON.stringify(argvCapture)}, JSON.stringify(args));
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

    await waitForCondition(() => exitResult !== null);
    assert.equal(exitResult.sessionId, "hermes_sess_001");
    assert.equal(exitResult.registeredAs, "hermes-alpha");

    const captured = JSON.parse(fs.readFileSync(argvCapture, "utf8"));
    assert.equal(captured[0], "-z");
    assert.ok(captured[1].includes("came from another agent, not directly from Sarah"), "prompt must include preamble");
    assert.ok(!captured.includes("-m"), "model omitted -> -m must not be passed");
    for (const flag of FORBIDDEN_FLAGS) {
      assert.ok(!captured.includes(flag), `Must never pass ${flag}`);
    }

    const cfg = loadConfig(startDir);
    assert.equal(cfg.agents["hermes-alpha"].wake_on_mail, true);
    assert.equal(cfg.agents["hermes-alpha"].wake_method, "hermes");
    assert.equal(cfg.agents["hermes-alpha"].session_id, "hermes_sess_001");

    const sessionsLines = fs.readFileSync(path.join(startDir, ".sessions.jsonl"), "utf8").trim().split("\n");
    assert.equal(sessionsLines.length, 1);
    const logEntry = JSON.parse(sessionsLines[0]);
    assert.equal(logEntry.launcher, "hermes");
    assert.equal(logEntry.session_id, "hermes_sess_001");
    assert.equal(logEntry.register_as, "hermes-alpha");
    assert.equal(fs.existsSync(res.usageFile), false, "temp usageFile should be cleaned up");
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
    assert.equal(fs.existsSync(path.join(failDir, ".config.json")), false, "failed run must not register");

    const logEntry = JSON.parse(fs.readFileSync(path.join(failDir, ".sessions.jsonl"), "utf8").trim());
    assert.equal(logEntry.session_id, null);
    assert.equal(logEntry.failed, true);
  }

  // 6. wakeViaHermes & concurrent wake guard via sendMessage
  console.log("  Testing wakeViaHermes and concurrent --resume guard...");
  {
    const wakeDir = path.join(hermesTestDir, "wake-test");
    ensureDirectory(wakeDir);
    const wakeLog = path.join(wakeDir, "wakes.jsonl");
    const fakeWakeHermes = makeFakeHermesScript(wakeDir, "hermes", `
      const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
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
    assert.equal(isHermesWakeActive("hermes_bob_123"), true);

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
    await waitForCondition(() => !isHermesWakeActive("hermes_bob_123"));
    const r3 = await sendMessage({
      to: "hermes-bob",
      from: "claude",
      subject: "Third mail",
      body: "Should wake again",
      deaddropDir: wakeDir
    });
    assert.equal(r3.wakeResult.woke, true);
    await waitForCondition(() => !isHermesWakeActive("hermes_bob_123"));

    const wakeCalls = fs.readFileSync(wakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(wakeCalls.length, 2, "concurrent wake was skipped, 1st and 3rd ran");
    assert.equal(wakeCalls[0][0], "--resume");
    assert.equal(wakeCalls[0][1], "hermes_bob_123");
    assert.equal(wakeCalls[0][2], "-z");
    assert.match(wakeCalls[0][3], /New Dead Drop mail from claude: .*\. Read it with read_messages\./);
    assert.ok(!wakeCalls[0][3].includes("Secret subject"), "nudge must not leak subject");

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

  console.log("✓ All Hermes CLI & start_hermes_session tests passed");
}
