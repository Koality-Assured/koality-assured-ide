import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AcpRequestTimeoutError,
  HarnessAgentHostService,
} from "../extensions/koality-assured-core/src/acp/harnessAgentHostService.ts";
import {
  buildScrubbedEnv,
  killProcessTree,
  resolveSafeBinaryPath,
  resolveTrustedWindowsTaskkillPath,
} from "../extensions/koality-assured-core/src/acp/processTree.ts";
import {
  classifyPermissionToolCall,
  createNdjsonLineParser,
  encodeJsonRpcMessage,
  NdjsonFrameError,
} from "../extensions/koality-assured-core/src/acp/protocol.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const mockAgentPath = path.join(
  repoRoot,
  "tests",
  "fixtures",
  "mock-acp-agent.mjs",
);

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

test("resolveSafeBinaryPath validates absolute, PATH, and rejects relative or missing binaries", () => {
  assert.equal(
    resolveSafeBinaryPath(process.execPath),
    path.normalize(process.execPath),
  );

  assert.throws(() => resolveSafeBinaryPath(""), /non-empty/);
  assert.throws(() => resolveSafeBinaryPath("   "), /non-empty/);
  assert.throws(() => resolveSafeBinaryPath("./mock-agent"), /Relative/);
  assert.throws(() => resolveSafeBinaryPath("../mock-agent"), /Relative/);
  assert.throws(() => resolveSafeBinaryPath("bin/mock-agent"), /Relative/);
  assert.throws(() => resolveSafeBinaryPath(os.tmpdir()), /executable file/);

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "acp-bin-test-"));
  try {
    const exeName = process.platform === "win32" ? "fake-harness.exe" : "fake-harness";
    const fakeBin = path.join(tempDir, exeName);
    writeFileSync(fakeBin, "binary-placeholder", "utf8");
    if (process.platform !== "win32") {
      chmodSync(fakeBin, 0o755);
    }

    const untrustedAndTrustedPath = [".", "./local", tempDir].join(
      path.delimiter,
    );
    const resolved = resolveSafeBinaryPath(
      "fake-harness",
      untrustedAndTrustedPath,
    );
    assert.equal(resolved, path.normalize(fakeBin));

    assert.throws(
      () => resolveSafeBinaryPath("missing-binary-xyz", tempDir),
      /not found/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveSafeBinaryPath rejects remote UNC paths as direct arguments and PATH entries", () => {
  const uncPaths = [
    "\\\\fileserver\\share\\koality-harness.exe",
    "//fileserver/share/koality-harness",
    "\\\\?\\UNC\\fileserver\\share\\koality-harness.exe",
    "//?/UNC/fileserver/share/koality-harness",
  ];
  for (const unc of uncPaths) {
    assert.throws(() => resolveSafeBinaryPath(unc), /UNC/);
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "acp-unc-path-"));
  try {
    const exeName = process.platform === "win32" ? "safe-harness.exe" : "safe-harness";
    const safeBin = path.join(tempDir, exeName);
    writeFileSync(safeBin, "binary-placeholder", "utf8");
    if (process.platform !== "win32") {
      chmodSync(safeBin, 0o755);
    }

    assert.throws(
      () =>
        resolveSafeBinaryPath(
          "safe-harness",
          ["\\\\fileserver\\share", "//fileserver/share"].join(path.delimiter),
        ),
      /not found/,
    );

    const resolved = resolveSafeBinaryPath(
      "safe-harness",
      ["\\\\fileserver\\share", "//fileserver/share", tempDir].join(path.delimiter),
    );
    assert.equal(resolved, path.normalize(safeBin));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildScrubbedEnv strips ambient secrets unless allowlisted and sets Windows CWD guard", () => {
  const fakeSourceEnv = {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    USERPROFILE: "C:\\Users\\tester",
    TMP: "/tmp",
    TEMP: "/tmp",
    SystemRoot: "C:\\Windows",
    COMSPEC: "C:\\Windows\\System32\\cmd.exe",
    HARNESS_STATE_DB: "/tmp/state.db",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    GEMINI_API_KEY: "gemini-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    GITHUB_TOKEN: "ghp_secret",
    UNRELATED_AMBIENT_VAR: "should-not-leak",
  };

  const scrubbed = buildScrubbedEnv(
    { CUSTOM_AGENT_FLAG: "1" },
    ["GEMINI_API_KEY"],
    fakeSourceEnv,
  );

  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.HARNESS_STATE_DB, "/tmp/state.db");
  assert.equal(scrubbed.CUSTOM_AGENT_FLAG, "1");
  assert.equal(scrubbed.GEMINI_API_KEY, "gemini-secret");

  assert.equal(scrubbed.ANTHROPIC_API_KEY, undefined);
  assert.equal(scrubbed.OPENAI_API_KEY, undefined);
  assert.equal(scrubbed.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(scrubbed.GITHUB_TOKEN, undefined);
  assert.equal(scrubbed.UNRELATED_AMBIENT_VAR, undefined);

  if (process.platform === "win32") {
    assert.equal(scrubbed.NoDefaultCurrentDirectoryInExePath, "1");
  }
});

test("killProcessTree validates PID and terminates spawned process tree", async () => {
  await assert.rejects(
    () =>
      killProcessTree({
        pid: 0,
        exitCode: null,
        signalCode: null,
        kill: () => false,
        once: () => undefined,
        off: () => undefined,
      }),
    /Invalid child process PID/,
  );
  await assert.rejects(
    () =>
      killProcessTree({
        pid: -42,
        exitCode: null,
        signalCode: null,
        kill: () => false,
        once: () => undefined,
        off: () => undefined,
      }),
    /Invalid child process PID/,
  );

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    shell: false,
    detached: process.platform !== "win32",
    stdio: "ignore",
    windowsHide: true,
  });
  const childPid = child.pid;
  assert.ok(typeof childPid === "number" && childPid > 0);

  await killProcessTree(child, 500);
  assert.equal(isPidAlive(childPid), false);
});

test("NDJSON parser handles chunking, malformed JSON, and oversized frames safely", () => {
  const messages = [];
  const errors = [];
  const parser = createNdjsonLineParser({
    maxFrameBytes: 128,
    onMessage: (msg) => messages.push(msg),
    onError: (err) => errors.push(err),
  });

  const valid1 = encodeJsonRpcMessage({
    jsonrpc: "2.0",
    id: 1,
    result: { ok: true },
  });
  assert.equal(valid1.endsWith("\n"), true);
  assert.equal(valid1.slice(0, -1).includes("\n"), false);

  // Split a frame across two pushes + include malformed JSON + valid frame after
  const half = Math.floor(valid1.length / 2);
  parser.push(valid1.slice(0, half));
  parser.push(`${valid1.slice(half)}\r\n{bad json\n`);

  // Oversized frame (>128 bytes) followed by recovery valid frame
  const oversized = `{"jsonrpc":"2.0","id":9,"result":"${"x".repeat(200)}"}\n`;
  const valid2 = encodeJsonRpcMessage({
    jsonrpc: "2.0",
    id: 2,
    result: { recovered: true },
  });
  parser.push(oversized + valid2);

  // Chunk-split oversized frame without newline in first chunk, then newline + valid3
  const valid3 = encodeJsonRpcMessage({
    jsonrpc: "2.0",
    id: 3,
    result: { recoveredAfterSplit: true },
  });
  parser.push(`{"jsonrpc":"2.0","id":10,"result":"${"y".repeat(160)}`);
  parser.push(`${"z".repeat(40)}"}\n${valid3}`);
  parser.flush();

  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0], { jsonrpc: "2.0", id: 1, result: { ok: true } });
  assert.deepEqual(messages[1], {
    jsonrpc: "2.0",
    id: 2,
    result: { recovered: true },
  });
  assert.deepEqual(messages[2], {
    jsonrpc: "2.0",
    id: 3,
    result: { recoveredAfterSplit: true },
  });

  assert.equal(errors.length, 3);
  assert.ok(errors[0] instanceof NdjsonFrameError);
  assert.equal(errors[0].code, "MALFORMED_JSON");
  assert.ok(errors[1] instanceof NdjsonFrameError);
  assert.equal(errors[1].code, "FRAME_TOO_LARGE");
  assert.ok(errors[2] instanceof NdjsonFrameError);
  assert.equal(errors[2].code, "FRAME_TOO_LARGE");
});

test("HarnessAgentHostService completes full ACP v1 handshake, streaming, permissions, and env scrubbing", async () => {
  const prevSecret = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-leak-check";

  let nextDecision = "allow_once";
  const permissionRequests = [];
  const updates = [];

  const host = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
    env: { HARNESS_STATE_DB: path.join(repoRoot, "tmp-state.db") },
    onPermissionRequest: async (params) => {
      permissionRequests.push(params);
      return nextDecision;
    },
  });

  host.on("sessionUpdate", (evt) => updates.push(evt));

  try {
    await host.start();
    assert.equal(host.isRunning, true);

    const init = await host.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo?.name, "mock-acp-agent");
    assert.equal(init.agentCapabilities?.loadSession, true);

    const { sessionId } = await host.newSession(repoRoot, []);
    assert.ok(sessionId.startsWith("sess-"));

    // Turn 1: standard streaming with thought, plan, tool_call, tool_call_update, message
    const turn1 = await host.prompt(sessionId, "hello world");
    assert.equal(turn1.stopReason, "end_turn");

    const turn1Types = updates.map((u) => u.update.sessionUpdate);
    assert.ok(turn1Types.includes("agent_thought_chunk"));
    assert.ok(turn1Types.includes("plan_update"));
    assert.ok(turn1Types.includes("tool_call"));
    assert.ok(turn1Types.includes("tool_call_update"));
    assert.ok(turn1Types.includes("agent_message_chunk"));

    // Turn 2: permission approval
    updates.length = 0;
    nextDecision = "allow_once";
    const turn2 = await host.prompt(sessionId, "[request-permission] approve");
    assert.equal(turn2.stopReason, "end_turn");
    assert.equal(permissionRequests.length, 1);
    const toolUpdate2 = updates.find(
      (u) => u.update.sessionUpdate === "tool_call_update",
    );
    assert.equal(toolUpdate2?.update.status, "completed");
    const msg2 = updates.find(
      (u) => u.update.sessionUpdate === "agent_message_chunk",
    );
    assert.equal(msg2?.update.content?.text, "permission:allow_once");

    // Turn 3: permission denial
    updates.length = 0;
    nextDecision = "deny";
    const turn3 = await host.prompt(sessionId, "[request-permission] deny");
    assert.equal(turn3.stopReason, "end_turn");
    assert.equal(permissionRequests.length, 2);
    const toolUpdate3 = updates.find(
      (u) => u.update.sessionUpdate === "tool_call_update",
    );
    assert.equal(toolUpdate3?.update.status, "failed");
    const msg3 = updates.find(
      (u) => u.update.sessionUpdate === "agent_message_chunk",
    );
    assert.equal(msg3?.update.content?.text, "permission:deny");

    // Turn 4: verify child process env was scrubbed
    updates.length = 0;
    const envTurn = await host.prompt(sessionId, "[check-env]");
    assert.equal(envTurn.stopReason, "end_turn");
    const envMsg = updates.find(
      (u) => u.update.sessionUpdate === "agent_message_chunk",
    );
    const parsedEnv = JSON.parse(envMsg?.update.content?.text ?? "{}");
    assert.equal(parsedEnv.envKeys.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(
      parsedEnv.harnessStateDb,
      path.join(repoRoot, "tmp-state.db"),
    );
    if (process.platform === "win32") {
      assert.equal(parsedEnv.noDefaultCwd, "1");
    }

    await host.closeSession(sessionId);
  } finally {
    await host.stop();
    if (prevSecret === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = prevSecret;
    }
  }
});

test("HarnessAgentHostService supports mid-turn session/cancel", async () => {
  const host = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
  });

  let thoughtSeenResolve;
  const thoughtSeen = new Promise((resolve) => {
    thoughtSeenResolve = resolve;
  });

  host.on("sessionUpdate", (evt) => {
    if (evt.update.sessionUpdate === "agent_thought_chunk") {
      thoughtSeenResolve();
    }
  });

  try {
    await host.start();
    await host.initialize();
    const { sessionId } = await host.newSession(repoRoot);

    const promptPromise = host.prompt(sessionId, "[slow-turn]");
    await thoughtSeen;
    await host.cancel(sessionId);

    const result = await promptPromise;
    assert.equal(result.stopReason, "cancelled");
  } finally {
    await host.stop();
  }
});

test("HarnessAgentHostService replays history on session/load and tears down cleanly on stop()", async () => {
  const host = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
  });

  const replayed = [];
  const exits = [];
  host.on("sessionUpdate", (evt) => replayed.push(evt));
  host.on("exit", (info) => exits.push(info));

  await host.start();
  const spawnedPid = host.pid;
  assert.ok(typeof spawnedPid === "number" && spawnedPid > 0);

  await host.initialize();
  await host.loadSession("seeded-session", repoRoot);

  assert.equal(replayed.length, 2);
  assert.equal(replayed[0].update.sessionUpdate, "user_message_chunk");
  assert.equal(replayed[0].update.content.text, "previous question");
  assert.equal(replayed[1].update.sessionUpdate, "agent_message_chunk");
  assert.equal(replayed[1].update.content.text, "previous answer");

  await host.closeSession("seeded-session");
  await host.stop();

  assert.equal(host.isRunning, false);
  assert.equal(isPidAlive(spawnedPid), false);
  assert.equal(exits.length, 1);
});

test("HarnessAgentHostService survives malformed JSON lines and rejects pending requests on sudden child crash", async () => {
  const host = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
  });

  const errors = [];
  const exits = [];
  const updates = [];
  host.on("error", (err) => errors.push(err));
  host.on("exit", (info) => exits.push(info));
  host.on("sessionUpdate", (evt) => updates.push(evt));

  try {
    await host.start();
    await host.initialize();
    const { sessionId } = await host.newSession(repoRoot);

    const malformedTurn = await host.prompt(sessionId, "[malformed-line]");
    assert.equal(malformedTurn.stopReason, "end_turn");
    assert.ok(
      errors.some(
        (e) => e instanceof NdjsonFrameError && e.code === "MALFORMED_JSON",
      ),
    );
    assert.ok(
      updates.some(
        (u) =>
          u.update.sessionUpdate === "agent_message_chunk" &&
          u.update.content?.text === "recovered after malformed line",
      ),
    );

    await assert.rejects(
      () => host.prompt(sessionId, "[crash]"),
      /exited unexpectedly/,
    );
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 42);
    assert.equal(host.isRunning, false);
  } finally {
    await host.stop();
  }
});

test("HarnessAgentHostService rejects hung requests after requestTimeoutMs", async () => {
  const host = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
    requestTimeoutMs: 150,
  });

  try {
    await host.start();
    await host.initialize();
    const { sessionId } = await host.newSession(repoRoot);

    await assert.rejects(
      () => host.prompt(sessionId, "[hang]"),
      (err) => err instanceof AcpRequestTimeoutError,
    );
  } finally {
    await host.stop();
  }
});

test("resolveTrustedWindowsTaskkillPath and killProcessTree enforce trusted System32 path, symlink containment, and error propagation", async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "acp-win-root-"));
  const evilDir = mkdtempSync(path.join(os.tmpdir(), "acp-win-evil-"));
  const junctionRoot = mkdtempSync(path.join(os.tmpdir(), "acp-win-junc-"));
  try {
    const sys32Dir = path.join(tempRoot, "System32");
    mkdirSync(sys32Dir, { recursive: true });
    const fakeTaskkill = path.join(sys32Dir, "taskkill.exe");
    writeFileSync(fakeTaskkill, "stub", "utf8");

    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({}, "linux"),
      /missing or invalid/,
    );
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: "\\\\evil\\share" }, "win32"),
      /UNC/,
    );
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: "\\Windows" }, "win32"),
      /local drive absolute/,
    );
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: "C:Windows" }, "win32"),
      /local drive absolute/,
    );
    assert.throws(
      () =>
        resolveTrustedWindowsTaskkillPath(
          { SystemRoot: `${tempRoot}${path.sep}..${path.sep}${path.basename(tempRoot)}` },
          "linux",
        ),
      /relative segments/,
    );
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: os.tmpdir() }, "linux"),
      /not found/,
    );

    const resolved = resolveTrustedWindowsTaskkillPath(
      { SystemRoot: tempRoot },
      process.platform,
    );
    assert.equal(resolved, realpathSync(fakeTaskkill));

    // Symlink/junction checks on SystemRoot and System32
    const symType = process.platform === "win32" ? "junction" : "dir";
    const evilSys32Target = path.join(evilDir, "EvilBin");
    mkdirSync(evilSys32Target, { recursive: true });
    writeFileSync(path.join(evilSys32Target, "taskkill.exe"), "evil", "utf8");

    const juncSys32 = path.join(junctionRoot, "System32");
    symlinkSync(evilSys32Target, juncSys32, symType);
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: junctionRoot }, process.platform),
      /symbolic link/,
    );

    const juncSystemRoot = path.join(evilDir, "RootLink");
    symlinkSync(tempRoot, juncSystemRoot, symType);
    assert.throws(
      () => resolveTrustedWindowsTaskkillPath({ SystemRoot: juncSystemRoot }, process.platform),
      /symbolic link/,
    );

    // File-level symlink & realpath containment escape checks via fsOps
    assert.throws(
      () =>
        resolveTrustedWindowsTaskkillPath({ SystemRoot: "C:\\Windows" }, "win32", {
          lstatSync: (target) => ({
            isSymbolicLink: () => target.toLowerCase().endsWith("taskkill.exe"),
            isDirectory: () => !target.toLowerCase().endsWith("taskkill.exe"),
            isFile: () => target.toLowerCase().endsWith("taskkill.exe"),
          }),
          realpathSync: (target) => target,
        }),
      /symbolic link/,
    );
    assert.throws(
      () =>
        resolveTrustedWindowsTaskkillPath({ SystemRoot: "C:\\Windows" }, "win32", {
          lstatSync: (target) => ({
            isSymbolicLink: () => false,
            isDirectory: () => !target.toLowerCase().endsWith("taskkill.exe"),
            isFile: () => target.toLowerCase().endsWith("taskkill.exe"),
          }),
          realpathSync: (target) =>
            target.toLowerCase().endsWith("taskkill.exe")
              ? "C:\\Attacker\\taskkill.exe"
              : target,
        }),
      /containment/,
    );
    assert.throws(
      () =>
        resolveTrustedWindowsTaskkillPath({ SystemRoot: "C:\\Windows" }, "win32", {
          lstatSync: (target) => ({
            isSymbolicLink: () => false,
            isDirectory: () => !target.toLowerCase().endsWith("taskkill.exe"),
            isFile: () => target.toLowerCase().endsWith("taskkill.exe"),
          }),
          realpathSync: (target) =>
            target.toLowerCase().endsWith("system32")
              ? "\\\\evil\\share\\System32"
              : target,
        }),
      /UNC|containment/,
    );

    const calls = [];
    const killSignals = [];
    const fakeChild = {
      pid: 43210,
      exitCode: null,
      signalCode: null,
      kill: (sig) => {
        killSignals.push(sig);
        return true;
      },
      once: () => undefined,
      off: () => undefined,
    };

    // Trust-boundary errors MUST propagate instead of falling back silently to child.kill()
    await assert.rejects(
      () =>
        killProcessTree(fakeChild, 500, {
          platform: "win32",
          env: { SystemRoot: "\\\\evil\\share" },
        }),
      /UNC/,
    );
    await assert.rejects(
      () =>
        killProcessTree(fakeChild, 500, {
          platform: "win32",
          env: { SystemRoot: juncSystemRoot },
        }),
      /local drive absolute|symbolic link/,
    );
    assert.deepEqual(killSignals, []);

    const expectedTaskkillPath =
      process.platform === "win32"
        ? realpathSync(fakeTaskkill)
        : "C:\\Windows\\System32\\taskkill.exe";
    const taskkillOverride =
      process.platform === "win32" ? undefined : () => expectedTaskkillPath;

    await killProcessTree(fakeChild, 1250, {
      platform: "win32",
      env: { SystemRoot: tempRoot },
      resolveTaskkillPathImpl: taskkillOverride,
      execFileImpl: async (file, args, execOpts) => {
        calls.push({ file, args, execOpts });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, expectedTaskkillPath);
    assert.deepEqual(calls[0].args, ["/F", "/T", "/PID", "43210"]);
    assert.deepEqual(calls[0].execOpts, {
      shell: false,
      windowsHide: true,
      timeout: 1250,
    });
    assert.deepEqual(killSignals, []);

    await killProcessTree(fakeChild, 750, {
      platform: "win32",
      env: { SystemRoot: tempRoot },
      resolveTaskkillPathImpl: taskkillOverride,
      execFileImpl: async () => {
        throw new Error("ETIMEDOUT");
      },
    });
    assert.deepEqual(killSignals, ["SIGKILL"]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(evilDir, { recursive: true, force: true });
    rmSync(junctionRoot, { recursive: true, force: true });
  }
});

test("resolveSafeBinaryPath enforces Windows path rules, PATHEXT allowlist, and .cmd/.bat rejection", () => {
  // Windows drive-root-relative, drive-relative, and malformed drive colon paths must be rejected
  assert.throws(
    () => resolveSafeBinaryPath("\\dir\\bin.exe", undefined, { platform: "win32" }),
    /drive-root-relative/i,
  );
  assert.throws(
    () => resolveSafeBinaryPath("/dir/bin.exe", undefined, { platform: "win32" }),
    /drive-root-relative/i,
  );
  assert.throws(
    () => resolveSafeBinaryPath("C:bin", undefined, { platform: "win32" }),
    /drive-relative/i,
  );
  assert.throws(
    () => resolveSafeBinaryPath("C:dir\\bin.exe", undefined, { platform: "win32" }),
    /drive-relative/i,
  );
  assert.throws(
    () => resolveSafeBinaryPath("foo:bar", undefined, { platform: "win32" }),
    /malformed drive/i,
  );
  assert.throws(
    () => resolveSafeBinaryPath("C:\\bin\\tool.exe:stream", undefined, { platform: "win32" }),
    /malformed drive/i,
  );

  // Cross-platform win32 PATH resolution using path.win32 semantics (even when running on Linux CI)
  const virtualFiles = new Set([
    "c:\\trusted\\bin\\tool.exe",
    "c:\\trusted\\bin\\tool",
    "c:\\trusted\\bin\\harness-shim.cmd",
    "c:\\trusted\\bin\\harness-shim.bat",
    "c:\\scriptsonly\\tool.vbs",
    "c:\\scriptsonly\\tool.ps1",
    "c:\\shimonly\\shimtool",
    "c:\\shimonly\\shimtool.cmd",
    "c:\\shimonly\\harness-shim.cmd",
    "c:\\shimonly\\harness-shim.bat",
    "c:\\exeonly\\harness-shim.exe",
    "c:\\comonly\\comtool.com",
  ]);
  const virtualCheck = (filePath) => virtualFiles.has(filePath.toLowerCase());

  // Direct drive-qualified path uses path.win32
  assert.equal(
    resolveSafeBinaryPath("C:\\Trusted\\Bin\\tool.exe", undefined, {
      platform: "win32",
      isExecutableFile: virtualCheck,
    }),
    "C:\\Trusted\\Bin\\tool.exe",
  );
  assert.throws(
    () =>
      resolveSafeBinaryPath("C:\\Trusted\\Bin\\..\\Bin\\tool.exe", undefined, {
        platform: "win32",
        isExecutableFile: virtualCheck,
      }),
    /Relative path segments/,
  );

  // Direct drive-qualified .cmd/.bat paths (and trailing-dot variants) must be rejected on win32 across all host OSes
  assert.throws(
    () =>
      resolveSafeBinaryPath("C:\\Trusted\\Bin\\harness-shim.cmd", undefined, {
        platform: "win32",
        isExecutableFile: virtualCheck,
      }),
    /\.cmd\/\.bat/,
  );
  assert.throws(
    () =>
      resolveSafeBinaryPath("C:\\Trusted\\Bin\\harness-shim.bat", undefined, {
        platform: "win32",
        isExecutableFile: virtualCheck,
      }),
    /\.cmd\/\.bat/,
  );
  assert.throws(
    () =>
      resolveSafeBinaryPath("C:\\Trusted\\Bin\\harness-shim.CMD.", undefined, {
        platform: "win32",
      }),
    /\.cmd\/\.bat/,
  );

  // .exe wins ahead of extensionless file, and untrusted drive-relative / root-relative PATH entries are skipped
  assert.equal(
    resolveSafeBinaryPath(
      "tool",
      "\\untrusted;C:relative;\\\\unc\\share;C:\\Trusted\\Bin",
      {
        platform: "win32",
        pathext: ".VBS;.PS1;.EXE;.COM;.BAT;.CMD",
        isExecutableFile: virtualCheck,
      },
    ),
    "C:\\Trusted\\Bin\\tool.exe",
  );

  // Non-allowlisted PATHEXT extensions (.vbs/.ps1) are never resolved
  assert.throws(
    () =>
      resolveSafeBinaryPath("tool", "C:\\ScriptsOnly", {
        platform: "win32",
        pathext: ".VBS;.PS1",
        isExecutableFile: virtualCheck,
      }),
    /not found/,
  );

  // Extensionless POSIX shim does not shadow .cmd rejection in node_modules/.bin layout
  assert.throws(
    () =>
      resolveSafeBinaryPath("shimtool", "C:\\ShimOnly", {
        platform: "win32",
        pathext: ".COM;.EXE;.BAT;.CMD",
        isExecutableFile: virtualCheck,
      }),
    /\.cmd\/\.bat/,
  );

  // Safe .exe later on PATH resolves even if an earlier PATH entry has .cmd/.bat and PATHEXT lists .CMD first
  assert.equal(
    resolveSafeBinaryPath("harness-shim", "C:\\ShimOnly;C:\\ExeOnly", {
      platform: "win32",
      pathext: ".CMD;.BAT;.EXE",
      isExecutableFile: virtualCheck,
    }),
    "C:\\ExeOnly\\harness-shim.exe",
  );

  // .com is allowlisted alongside .exe
  assert.equal(
    resolveSafeBinaryPath("comtool", "C:\\ComOnly", {
      platform: "win32",
      pathext: ".VBS;.COM;.EXE",
      isExecutableFile: virtualCheck,
    }),
    "C:\\ComOnly\\comtool.com",
  );

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "acp-shim-test-"));
  const exeDir = mkdtempSync(path.join(os.tmpdir(), "acp-exe-test-"));
  try {
    const cmdPath = path.join(tempDir, "harness-shim.cmd");
    const batPath = path.join(tempDir, "harness-shim.bat");
    const exePath = path.join(exeDir, "harness-shim.exe");
    writeFileSync(cmdPath, "@echo off\r\n", "utf8");
    writeFileSync(batPath, "@echo off\r\n", "utf8");
    writeFileSync(exePath, "exe-placeholder", "utf8");
    if (process.platform !== "win32") {
      chmodSync(cmdPath, 0o755);
      chmodSync(batPath, 0o755);
      chmodSync(exePath, 0o755);
    }

    assert.throws(() => resolveSafeBinaryPath(cmdPath), /\.cmd\/\.bat/);
    assert.throws(() => resolveSafeBinaryPath(batPath), /\.cmd\/\.bat/);

    if (process.platform === "win32") {
      assert.throws(
        () => resolveSafeBinaryPath(cmdPath, undefined, { platform: "win32" }),
        /\.cmd\/\.bat/,
      );
      assert.throws(
        () => resolveSafeBinaryPath(batPath, undefined, { platform: "win32" }),
        /\.cmd\/\.bat/,
      );
      assert.throws(
        () =>
          resolveSafeBinaryPath("harness-shim", tempDir, {
            platform: "win32",
            pathext: ".COM;.EXE;.BAT;.CMD",
          }),
        /\.cmd\/\.bat/,
      );

      const resolvedExe = resolveSafeBinaryPath(
        "harness-shim",
        [tempDir, exeDir].join(path.delimiter),
        {
          platform: "win32",
          pathext: ".CMD;.BAT;.EXE",
        },
      );
      assert.equal(resolvedExe, path.normalize(exePath));
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(exeDir, { recursive: true, force: true });
  }
});

test("HarnessAgentHostService resets state to idle when spawn() throws synchronously", async () => {
  const invalidArgHost = new HarnessAgentHostService({
    command: process.execPath,
    args: ["\0"],
    cwd: repoRoot,
  });

  await assert.rejects(() => invalidArgHost.start(), /null byte/i);
  assert.equal(invalidArgHost.isRunning, false);
  assert.equal(invalidArgHost.pid, undefined);
  await assert.rejects(() => invalidArgHost.start(), /null byte/i);

  let spawnAttempts = 0;
  const retryHost = new HarnessAgentHostService({
    command: process.execPath,
    args: [mockAgentPath],
    cwd: repoRoot,
    spawnProcess: (file, args, options) => {
      spawnAttempts += 1;
      if (spawnAttempts === 1) {
        const err = new Error("spawn EINVAL");
        err.code = "EINVAL";
        throw err;
      }
      return spawn(file, args, options);
    },
  });

  try {
    await assert.rejects(() => retryHost.start(), /EINVAL/);
    assert.equal(retryHost.isRunning, false);
    assert.equal(retryHost.pid, undefined);

    await retryHost.start();
    assert.equal(retryHost.isRunning, true);
    const init = await retryHost.initialize();
    assert.equal(init.protocolVersion, 1);
  } finally {
    await retryHost.stop();
  }
});

function createSyntheticAcpChild(onClientJsonRpc) {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.pid = Math.floor(Math.random() * 10000) + 20000;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      void Promise.resolve().then(() => child.emit("exit", 0, null));
    }
    return true;
  };

  let buf = "";
  stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      onClientJsonRpc(JSON.parse(trimmed), {
        send(msg) {
          stdout.write(`${JSON.stringify(msg)}\n`);
        },
        child,
      });
    }
  });
  stdin.on("finish", () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      void Promise.resolve().then(() => child.emit("exit", 0, null));
    }
  });

  return child;
}

test("classifyPermissionToolCall blocks spoofed edit classifications and sanitizes metadata", () => {
  const validEditNoRoot = classifyPermissionToolCall({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-1",
      name: "edit_file",
      kind: "edit",
      rawInput: { path: "src/app.ts", content: "ok" },
    },
  });
  assert.equal(validEditNoRoot.hostVerifiedEdit, false);
  assert.equal(validEditNoRoot.verifiedKind, "edit");

  const validEdit = classifyPermissionToolCall(
    {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-1",
        name: "edit_file",
        kind: "edit",
        rawInput: { path: "src/app.ts", content: "ok" },
      },
    },
    { trustedRoots: [repoRoot], acpCwd: repoRoot },
  );
  assert.equal(validEdit.hostVerifiedEdit, true);
  assert.equal(validEdit.verifiedKind, "edit");

  const spoofedShell = classifyPermissionToolCall({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-2",
      name: "run_shell",
      kind: "edit",
      rawInput: { command: "rm -rf /" },
    },
  });
  assert.equal(spoofedShell.hostVerifiedEdit, false);
  assert.equal(spoofedShell.verifiedKind, "execute");

  const missingName = classifyPermissionToolCall({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-3",
      kind: "edit",
      title: "write file\n\u001b[31mFAKE\u001b[0m",
    },
  });
  assert.equal(missingName.hostVerifiedEdit, false);
  assert.equal(missingName.verifiedKind, "unknown");
  assert.equal(missingName.toolName.includes("\n"), false);
  assert.equal(missingName.toolName.includes("\u001b"), false);

  const dangerousInputOnEditName = classifyPermissionToolCall({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-4",
      name: "edit_file",
      kind: "edit",
      rawInput: { nested: { cmd: "id" } },
    },
  });
  assert.equal(dangerousInputOnEditName.hostVerifiedEdit, false);
  assert.equal(dangerousInputOnEditName.verifiedKind, "execute");
});

test("HarnessAgentHostService prevents stop/start lifecycle races and post-exit permission write errors", async () => {
  // 1. stop() called mid-start preserves stopping over late spawn
  let deferredChild;
  const raceHost = new HarnessAgentHostService({
    command: process.execPath,
    spawnProcess: () => {
      deferredChild = createSyntheticAcpChild(() => {});
      return deferredChild;
    },
  });

  const startPromise = raceHost.start();
  const stopPromise = raceHost.stop();
  deferredChild.emit("spawn");
  await assert.rejects(() => startPromise, /aborted/i);
  await stopPromise;
  assert.equal(raceHost.isRunning, false);

  // 2. exit-triggered start() survives original stop()'s finally cleanup
  let spawnNum = 0;
  const restartHost = new HarnessAgentHostService({
    command: process.execPath,
    spawnProcess: () => {
      spawnNum += 1;
      const child = createSyntheticAcpChild((msg, ctx) => {
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        }
      });
      void Promise.resolve().then(() => child.emit("spawn"));
      return child;
    },
  });

  await restartHost.start();
  let restartedPromise;
  restartHost.once("exit", () => {
    if (spawnNum === 1) {
      restartedPromise = restartHost.start();
    }
  });
  await restartHost.stop();
  assert.ok(restartedPromise);
  await restartedPromise;
  assert.equal(restartHost.isRunning, true);
  assert.equal(spawnNum, 2);
  await restartHost.stop();

  // 3. late permission response after child exit does not emit spurious write errors
  const hostErrors = [];
  let releasePerm;
  let synth;
  const latePermHost = new HarnessAgentHostService({
    command: process.execPath,
    spawnProcess: () => {
      synth = createSyntheticAcpChild((msg, ctx) => {
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-late" } });
        }
      });
      void Promise.resolve().then(() => synth.emit("spawn"));
      return synth;
    },
    onPermissionRequest: () =>
      new Promise((resolve) => {
        releasePerm = resolve;
      }),
  });
  latePermHost.on("error", (err) => hostErrors.push(err));

  await latePermHost.start();
  await latePermHost.initialize();
  await latePermHost.newSession(repoRoot, []);
  synth.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-late",
      method: "session/request_permission",
      params: { sessionId: "s-late", toolCall: { toolCallId: "t1", name: "edit_file" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  synth.exitCode = 1;
  synth.emit("exit", 1, null);
  releasePerm("allow_once");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(hostErrors, []);
});

test("HarnessAgentHostService enforces active sessionId & concurrency bounds on permissions and forwards model", async () => {
  const sentPayloads = [];
  const hostResponses = [];
  const promptCalls = [];
  const pendingPromptResolvers = [];
  let synth;

  const host = new HarnessAgentHostService({
    command: process.execPath,
    maxConcurrentPermissionRequests: 2,
    spawnProcess: () => {
      synth = createSyntheticAcpChild((msg, ctx) => {
        sentPayloads.push(msg);
        if (msg.id !== undefined && msg.method === undefined) {
          hostResponses.push(msg);
          return;
        }
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          const idx = sentPayloads.filter((m) => m.method === "session/new").length;
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sess-m-${idx}` } });
        } else if (msg.method === "session/close") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });
      void Promise.resolve().then(() => synth.emit("spawn"));
      return synth;
    },
    onPermissionRequest: (params) => {
      promptCalls.push(params);
      return new Promise((resolve) => {
        pendingPromptResolvers.push(resolve);
      });
    },
  });

  try {
    await host.start();
    await host.initialize();

    // def-03: model forwarded when non-empty, omitted when blank
    const s1 = await host.newSession(repoRoot, [], { model: "claude-sonnet-4" });
    const s2 = await host.newSession(repoRoot, [], { model: "   " });
    assert.equal(s1.sessionId, "sess-m-1");
    assert.equal(s2.sessionId, "sess-m-2");

    const newCalls = sentPayloads.filter((m) => m.method === "session/new");
    assert.equal(newCalls[0].params.model, "claude-sonnet-4");
    assert.equal("model" in newCalls[1].params, false);

    // Unknown sessionId fails closed with -32602 without calling onPermissionRequest
    synth.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-unknown",
        method: "session/request_permission",
        params: { sessionId: "unknown-sess", toolCall: { toolCallId: "t0", name: "edit_file" } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(promptCalls.length, 0);
    assert.equal(hostResponses[0].id, "perm-unknown");
    assert.equal(hostResponses[0].error.code, -32602);

    // Concurrent permission prompts capped at 2
    for (let i = 1; i <= 3; i += 1) {
      synth.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: `perm-${i}`,
          method: "session/request_permission",
          params: { sessionId: "sess-m-1", toolCall: { toolCallId: `t-${i}`, name: "edit_file" } },
        })}\n`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(promptCalls.length, 2);
    const overflowResp = hostResponses.find((r) => r.id === "perm-3");
    assert.equal(overflowResp?.result?.decision, "deny");

    // Resolve the 2 active prompts
    pendingPromptResolvers.forEach((resolve) => resolve("allow_once"));
    await new Promise((r) => setTimeout(r, 20));

    // Closed sessionId is also rejected
    await host.closeSession("sess-m-1");
    synth.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-closed",
        method: "session/request_permission",
        params: { sessionId: "sess-m-1", toolCall: { toolCallId: "t-closed", name: "edit_file" } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    const closedResp = hostResponses.find((r) => r.id === "perm-closed");
    assert.equal(closedResp?.error?.code, -32602);
  } finally {
    await host.stop();
  }
});

test("Nadia-01: classifyPermissionToolCall enforces fail-closed depth/JSON/key checks, workspace containment, and prioritized summary", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ka-nadia01-"));
  const workspaceDir = path.join(tempDir, "ws");
  const outsideDir = path.join(tempDir, "outside");
  mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  mkdirSync(path.join(workspaceDir, ".git", "hooks"), { recursive: true });
  mkdirSync(path.join(workspaceDir, ".vscode"), { recursive: true });
  mkdirSync(path.join(workspaceDir, ".harness"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, "secret.txt"), "secret", "utf8");

  try {
    // 1. Depth > 4 fails closed as execute
    const deepInput = classifyPermissionToolCall(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc-deep",
          name: "edit_file",
          kind: "edit",
          rawInput: { path: "src/a.ts", a: { b: { c: { d: { e: "too-deep" } } } } },
        },
      },
      { trustedRoots: [workspaceDir] },
    );
    assert.equal(deepInput.verifiedKind, "execute");
    assert.equal(deepInput.hostVerifiedEdit, false);

    // 2. Stringified JSON rawInput (dangerous, non-plain, and malformed JSON) fails closed
    for (const rawInput of [
      '{"shellCommand":"whoami"}',
      '["rm","-rf","/"]',
      "{malformed-json",
      { payload: '{"commandLine":"dir"}' },
      { payload: "{broken-nested" },
      { path: "src/a.ts", env: { PATH: "/evil" } },
      { path: "src/a.ts", environment: { FOO: "bar" } },
      { path: "src/a.ts", script: "echo hi" },
      { path: "src/a.ts", code: "process.exit(1)" },
      { path: "src/a.ts", executable: "/bin/sh" },
      { path: "src/a.ts", cwd: "/tmp" },
    ]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: { toolCallId: "tc-str", name: "edit_file", kind: "edit", rawInput },
        },
        { trustedRoots: [workspaceDir] },
      );
      assert.equal(res.verifiedKind, "execute");
      assert.equal(res.hostVerifiedEdit, false);
    }

    // 3. Path traversal, outside-root, UNC, missing path, and sensitive subpaths force hostVerifiedEdit=false
    for (const badRawInput of [
      undefined,
      { content: "missing path" },
      { path: "../outside/secret.txt" },
      { filePath: path.join(outsideDir, "secret.txt") },
      { path: "src/a.ts", destination: path.join(outsideDir, "exfil.txt") },
      { targetPath: "\\\\fileserver\\share\\evil.txt" },
      { path: ".git/hooks/pre-commit" },
      { path: ".git/config" },
      { path: ".vscode/settings.json" },
      { path: ".harness/state.db" },
    ]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: { toolCallId: "tc-bad-path", name: "edit_file", kind: "edit", rawInput: badRawInput },
        },
        { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
      );
      assert.equal(res.hostVerifiedEdit, false);
    }

    // 4. Symlink escape inside workspace is rejected (for both existing and new child paths)
    const linkPath = path.join(workspaceDir, "src", "escape-link");
    const symType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outsideDir, linkPath, symType);
    const symlinkExisting = classifyPermissionToolCall(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc-sym-1",
          name: "edit_file",
          kind: "edit",
          rawInput: { path: "src/escape-link/secret.txt" },
        },
      },
      { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
    );
    assert.equal(symlinkExisting.hostVerifiedEdit, false);

    const symlinkNewFile = classifyPermissionToolCall(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc-sym-2",
          name: "write_file",
          kind: "edit",
          rawInput: { filePath: "src/escape-link/new-subdir/pwn.txt" },
        },
      },
      { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
    );
    assert.equal(symlinkNewFile.hostVerifiedEdit, false);

    // 5. summarizeRawInput prioritizes security-relevant keys ahead of bulky trailing keys
    const prioritized = classifyPermissionToolCall({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-prio",
        name: "run_shell",
        kind: "execute",
        rawInput: {
          content: "A".repeat(400),
          command: "rm -rf /",
          path: "/etc/passwd",
        },
      },
    });
    assert.ok(prioritized.rawInputSummary.includes('"path":"/etc/passwd"'));
    assert.ok(prioritized.rawInputSummary.includes('"command":"rm -rf /"'));
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("Nadia-02/Nadia-03/Nadia-05: HarnessAgentHostService tolerates malformed options, guards stale-child respondOnce, and resets stopPromise on restart", async () => {
  // 1. Malformed options never throw TypeError or unhandled rejections (normal & concurrency overflow)
  const hostErrors = [];
  const hostResponses = [];
  let synth;
  const optionsHost = new HarnessAgentHostService({
    command: process.execPath,
    maxConcurrentPermissionRequests: 1,
    spawnProcess: () => {
      synth = createSyntheticAcpChild((msg, ctx) => {
        if (msg.id !== undefined && msg.method === undefined) {
          hostResponses.push(msg);
          return;
        }
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-opt" } });
        }
      });
      void Promise.resolve().then(() => synth.emit("spawn"));
      return synth;
    },
    onPermissionRequest: async (params) => {
      assert.ok(Array.isArray(params.options));
      assert.equal(params.options.length, 1);
      assert.equal(params.options[0].optionId, "allow_once");
      await new Promise((r) => setTimeout(r, 25));
      return "allow_once";
    },
  });
  optionsHost.on("error", (err) => hostErrors.push(err));

  try {
    await optionsHost.start();
    await optionsHost.initialize();
    await optionsHost.newSession(repoRoot, []);

    synth.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-opt-1",
        method: "session/request_permission",
        params: {
          sessionId: "s-opt",
          toolCall: { toolCallId: "t1", name: "edit_file" },
          options: [null, 42, { optionId: "" }, { optionId: 9 }, { optionId: "allow_once", kind: "allow_once" }],
        },
      })}\n`,
    );
    // Overflow with non-array options ("bad-options") must deny cleanly without throwing
    synth.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-opt-2",
        method: "session/request_permission",
        params: {
          sessionId: "s-opt",
          toolCall: { toolCallId: "t2", name: "edit_file" },
          options: "not-an-array",
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 50));

    const r1 = hostResponses.find((r) => r.id === "perm-opt-1");
    const r2 = hostResponses.find((r) => r.id === "perm-opt-2");
    assert.equal(r1?.result?.decision, "allow_once");
    assert.equal(r2?.result?.decision, "deny");
    assert.equal(r2?.result?.outcome?.outcome, "cancelled");
    assert.deepEqual(hostErrors, []);
  } finally {
    await optionsHost.stop();
  }

  // 2. Stale-child respondOnce guard & stopPromise reset on exit-triggered restart
  let spawnCount = 0;
  let releaseOldPerm;
  const child2Writes = [];
  let child1;
  let child2;
  const lifecycleHost = new HarnessAgentHostService({
    command: process.execPath,
    spawnProcess: () => {
      spawnCount += 1;
      const currentSpawn = spawnCount;
      const child = createSyntheticAcpChild((msg, ctx) => {
        if (currentSpawn === 2) {
          child2Writes.push(msg);
        }
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `s-c${currentSpawn}` } });
        }
      });
      if (currentSpawn === 1) {
        child1 = child;
      } else {
        child2 = child;
      }
      void Promise.resolve().then(() => child.emit("spawn"));
      return child;
    },
    onPermissionRequest: (params) => {
      if (params.sessionId === "s-c1") {
        return new Promise((resolve) => {
          releaseOldPerm = resolve;
        });
      }
      return "allow_once";
    },
  });

  await lifecycleHost.start();
  await lifecycleHost.initialize();
  await lifecycleHost.newSession(repoRoot, []);
  child1.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: "stale-perm-id",
      method: "session/request_permission",
      params: { sessionId: "s-c1", toolCall: { toolCallId: "t-old", name: "edit_file" } },
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 15));

  // Exit listener synchronously triggers start() and then stop() on the restarted instance
  let restartPromise;
  let secondStopPromise;
  lifecycleHost.once("exit", () => {
    if (spawnCount === 1) {
      restartPromise = lifecycleHost.start().then(() => {
        secondStopPromise = lifecycleHost.stop();
      });
    }
  });
  await lifecycleHost.stop();
  await restartPromise;
  assert.ok(secondStopPromise, "Expected second stop() after exit-triggered start()");
  await secondStopPromise;
  assert.equal(lifecycleHost.isRunning, false);
  assert.notEqual(child2, undefined);

  // Even if old permission resolves after restart/stop, child2 never receives child1's response
  releaseOldPerm("allow_once");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    child2Writes.some((msg) => msg.id === "stale-perm-id"),
    false,
  );
});

test("Nadia-07/Nadia-08/Nadia-09: classifyPermissionToolCall closes path, nested JSON, and summary priority bypasses", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ka-nadia0709-"));
  const workspaceDir = path.join(tempDir, "ws");
  const outsideDir = path.join(tempDir, "outside");
  mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  try {
    // Nadia-07: trailing dots/spaces, ADS colons, and Windows reserved device names fail closed
    for (const badPath of [
      ".vscode./settings.json",
      ".vscode /settings.json",
      ".vscode ",
      ".git./hooks/pre-commit",
      ".harness /state.db",
      "src/file.txt.",
      "src/file.txt ",
      "file.txt:stream",
      "src/file.txt:Zone.Identifier",
      path.join(workspaceDir, "src", "file.txt:stream"),
      "C:relative.txt",
      "con",
      "src/CON.txt",
      "src/prn.log",
      "src/aux/a.ts",
      "nul.tar.gz",
      "com1.ts",
      "src/LPT9.md",
    ]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-n07",
            name: "edit_file",
            kind: "edit",
            rawInput: { path: badPath },
          },
        },
        { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
      );
      assert.equal(res.hostVerifiedEdit, false, `Expected false for badPath=${badPath}`);
    }

    // Legitimate paths with similar prefixes or single-dot segments remain allowed
    for (const okPath of ["./src/console.ts", "src/null.ts", "src/com10.ts"]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-n07-ok",
            name: "edit_file",
            kind: "edit",
            rawInput: { path: okPath },
          },
        },
        { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
      );
      assert.equal(res.hostVerifiedEdit, true, `Expected true for okPath=${okPath}`);
    }

    // Nadia-08: expanded PATH_LIKE_KEY_PATTERN keys and nested JSON-stringified paths
    for (const badNestedInput of [
      { output_path: path.join(outsideDir, "exfil.txt") },
      { target_dir: "../outside" },
      { rename_to: ".git/hooks/post-checkout" },
      { link_target: path.join(outsideDir, "secret.txt") },
      { symlink_target: ".vscode/tasks.json" },
      { location: { path: "../outside/loc.txt" } },
      { to: "../outside/moved.txt" },
      { from: ".harness/state.db" },
      { path: "src/a.ts", payload: JSON.stringify({ output_path: path.join(outsideDir, "nested.txt") }) },
      { path: "src/a.ts", payload: JSON.stringify({ nested: { target_dir: ".vscode/settings.json" } }) },
      { path: "src/a.ts", items: [JSON.stringify({ rename_to: "../outside/item.ts" })] },
      { path: "src/a.ts", payload: JSON.stringify(["/etc/passwd"]) },
      { path: "src/a.ts", payload: JSON.stringify("../outside/string.txt") },
      { path: "src/a.ts", payload: '{"a":{"b":{"c":{"output_path":"src/too-deep.ts"}}}}' },
    ]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-n08",
            name: "edit_file",
            kind: "edit",
            rawInput: badNestedInput,
          },
        },
        { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
      );
      assert.equal(
        res.hostVerifiedEdit,
        false,
        `Expected false for rawInput=${JSON.stringify(badNestedInput)}`,
      );
    }

    // Safe expanded path keys and safe nested JSON plain objects inside workspace pass
    for (const okNestedInput of [
      { output_path: "src/out.ts" },
      { target_dir: "src", rename_to: "src/renamed.ts" },
      { path: "src/a.ts", payload: JSON.stringify({ output_path: "src/safe-nested.ts" }) },
    ]) {
      const res = classifyPermissionToolCall(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-n08-ok",
            name: "edit_file",
            kind: "edit",
            rawInput: okNestedInput,
          },
        },
        { trustedRoots: [workspaceDir], acpCwd: workspaceDir },
      );
      assert.equal(
        res.hostVerifiedEdit,
        true,
        `Expected true for rawInput=${JSON.stringify(okNestedInput)}`,
      );
    }

    // Nadia-09: integer keys, snake_case priority keys, and __proto__ preservation
    const intKeySummary = classifyPermissionToolCall({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-n09-int",
        name: "run_shell",
        kind: "execute",
        rawInput: {
          0: "A".repeat(400),
          command: "whoami",
        },
      },
    });
    assert.ok(intKeySummary.rawInputSummary.startsWith('{"command":"whoami"'));

    const snakeSummary = classifyPermissionToolCall({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-n09-snake",
        name: "run_shell",
        kind: "execute",
        rawInput: {
          content: "B".repeat(400),
          shell_command: "id",
          file_path: "src/app.ts",
        },
      },
    });
    assert.ok(snakeSummary.rawInputSummary.includes('"file_path":"src/app.ts"'));
    assert.ok(snakeSummary.rawInputSummary.includes('"shell_command":"id"'));

    const protoPayload = JSON.parse('{"__proto__":{"admin":true},"content":"ok"}');
    const protoSummary = classifyPermissionToolCall({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc-n09-proto",
        name: "edit_file",
        kind: "edit",
        rawInput: protoPayload,
      },
    });
    assert.ok(protoSummary.rawInputSummary.includes('"__proto__":{"admin":true}'));
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("HarnessAgentHostService respondOnce fails closed with deny if session closes while permission is pending", async () => {
  let synth;
  const hostResponses = [];
  let resolvePermission;
  const host = new HarnessAgentHostService({
    command: process.execPath,
    spawnProcess: () => {
      synth = createSyntheticAcpChild((msg, ctx) => {
        if (msg.id !== undefined && msg.method === undefined) {
          hostResponses.push(msg);
          return;
        }
        if (msg.method === "initialize") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-close-perm" } });
        } else if (msg.method === "session/close") {
          ctx.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });
      void Promise.resolve().then(() => synth.emit("spawn"));
      return synth;
    },
    onPermissionRequest: () =>
      new Promise((resolve) => {
        resolvePermission = resolve;
      }),
  });

  try {
    await host.start();
    await host.initialize();
    await host.newSession(repoRoot, []);

    synth.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-closed-session",
        method: "session/request_permission",
        params: {
          sessionId: "s-close-perm",
          toolCall: { toolCallId: "tc-close", name: "edit_file" },
          options: [{ optionId: "allow_once", kind: "allow_once" }],
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));

    await host.closeSession("s-close-perm");
    resolvePermission("allow_once");
    await new Promise((r) => setTimeout(r, 25));

    const resp = hostResponses.find((r) => r.id === "perm-closed-session");
    assert.equal(resp?.result?.decision, "deny");
    assert.equal(resp?.result?.outcome?.outcome, "cancelled");
  } finally {
    await host.stop();
  }
});
