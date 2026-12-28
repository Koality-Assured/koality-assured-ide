import { createInterface } from "node:readline";
import process from "node:process";

let initialized = false;
let nextSessionNum = 1;
let nextIncomingReqId = 1;

const sessions = new Map([
  [
    "seeded-session",
    {
      cwd: null,
      history: [
        { role: "user", id: "msg-u1", text: "previous question" },
        { role: "assistant", id: "msg-a1", text: "previous answer" },
      ],
    },
  ],
]);

const activeTurns = new Map();
const pendingHostResponses = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result, error) {
  if (error) {
    send({ jsonrpc: "2.0", id, error });
    return;
  }
  send({ jsonrpc: "2.0", id, result: result ?? {} });
}

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function requestHost(method, params) {
  const id = `agent-req-${nextIncomingReqId++}`;
  return new Promise((resolve, reject) => {
    pendingHostResponses.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function extractPromptText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error("prompt must be a non-empty array");
  }
  return blocks
    .map((block) => {
      if (block && block.type === "text" && typeof block.text === "string") {
        return block.text;
      }
      if (block && block.type === "resource_link") {
        return `[resource:${block.name}]`;
      }
      throw new Error("unsupported prompt block");
    })
    .join("");
}

async function handlePrompt(id, sessionId, text) {
  const session = sessions.get(sessionId);
  if (!session) {
    respond(id, null, { code: -32001, message: "session not found" });
    return;
  }

  let cancelled = false;
  let cancelResolve = null;
  const cancelPromise = new Promise((resolve) => {
    cancelResolve = resolve;
  });

  const turnState = {
    cancel() {
      if (!cancelled) {
        cancelled = true;
        cancelResolve?.();
      }
    },
  };
  activeTurns.set(sessionId, turnState);

  try {
    if (text.includes("[crash]")) {
      process.exit(42);
    }

    if (text.includes("[hang]")) {
      return;
    }

    if (text.includes("[malformed-line]")) {
      process.stdout.write("{broken-json-frame\n");
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `msg-${Date.now()}`,
        content: { type: "text", text: "recovered after malformed line" },
      });
      respond(id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("[check-env]")) {
      const payload = JSON.stringify({
        envKeys: Object.keys(process.env).sort(),
        noDefaultCwd: process.env.NoDefaultCurrentDirectoryInExePath ?? null,
        harnessStateDb: process.env.HARNESS_STATE_DB ?? null,
      });
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "env-msg",
        content: { type: "text", text: payload },
      });
      respond(id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("[slow-turn]")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-slow",
        content: { type: "text", text: "working slowly..." },
      });
      await cancelPromise;
      respond(id, { stopReason: "cancelled" });
      return;
    }

    if (text.includes("[request-permission]")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-perm",
        content: { type: "text", text: "need tool approval" },
      });

      const toolCallId = `call-perm-${Date.now()}`;
      const permResponse = await requestHost("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId,
          title: "Run shell command",
          name: "run_shell",
          kind: "execute",
          rawInput: { command: "echo hi" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          {
            optionId: "allow_session",
            name: "Allow for session",
            kind: "allow_session",
          },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });

      const decision =
        permResponse?.decision ??
        (permResponse?.outcome?.outcome === "cancelled"
          ? "deny"
          : permResponse?.outcome?.optionId ?? "deny");

      sendUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "run_shell",
        name: "run_shell",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "echo hi" },
      });

      const approved = decision === "allow_once" || decision === "allow_session";
      sendUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: approved ? "completed" : "failed",
        rawOutput: approved ? "hi\n" : "Permission denied by host",
      });

      const replyText = `permission:${decision}`;
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `msg-${Date.now()}`,
        content: { type: "text", text: replyText },
      });

      session.history.push(
        { role: "user", id: `u-${session.history.length}`, text },
        { role: "assistant", id: `a-${session.history.length}`, text: replyText },
      );

      respond(id, { stopReason: "end_turn" });
      return;
    }

    if (text.includes("[429]")) {
      // Mirrors the real harness CLI: a provider HTTP 429 becomes a generic
      // JSON-RPC -32000 "provider request failed" (internal/chat/acp.go:414-419).
      respond(id, null, { code: -32000, message: "provider request failed" });
      return;
    }

    // Standard turn: thought -> plan -> tool_call -> tool_call_update -> message
    const callId = `call-${session.history.length + 1}`;
    sendUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      messageId: `thought-${session.history.length + 1}`,
      content: { type: "text", text: `thinking about: ${text}` },
    });
    sendUpdate(sessionId, {
      sessionUpdate: "plan_update",
      entries: [
        { content: "Inspect input", priority: "high", status: "completed" },
        { content: "Respond to user", priority: "medium", status: "in_progress" },
      ],
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: "read_file",
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "README.md" },
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      rawOutput: "file contents",
    });

    const reply =
      `echo:${text}` +
      (session.reasoning
        ? ` [reasoning:${session.reasoning.thinkingBudget}/${session.reasoning.effort || "off"}]`
        : "");
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: `msg-${session.history.length + 1}`,
      content: { type: "text", text: reply },
    });

    session.history.push(
      { role: "user", id: `u-${session.history.length}`, text },
      { role: "assistant", id: `a-${session.history.length}`, text: reply },
    );

    respond(id, { stopReason: "end_turn" });
  } finally {
    if (activeTurns.get(sessionId) === turnState) {
      activeTurns.delete(sessionId);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    respond(null, null, { code: -32700, message: "parse error" });
    return;
  }

  // Incoming response from host to agent's session/request_permission
  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingHostResponses.get(msg.id);
    if (pending) {
      pendingHostResponses.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message ?? "host error"));
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  const { id, method, params = {} } = msg;
  const hasId = id !== undefined;

  if (method === "initialize") {
    if (params.protocolVersion !== 1) {
      if (hasId) {
        respond(id, null, {
          code: -32602,
          message: "only ACP protocol version 1 is supported",
        });
      }
      return;
    }
    initialized = true;
    respond(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
        },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {} },
      },
      agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
    });
    return;
  }

  if (!hasId) {
    if (initialized && method === "session/cancel") {
      const turn = activeTurns.get(params.sessionId);
      turn?.cancel();
    }
    return;
  }

  if (!initialized) {
    respond(id, null, {
      code: -32602,
      message: "initialize must be called first",
    });
    return;
  }

  switch (method) {
    case "session/new": {
      if (!params.cwd || typeof params.cwd !== "string") {
        respond(id, null, { code: -32602, message: "cwd is required" });
        return;
      }
      const sessionId = `sess-${nextSessionNum++}`;
      sessions.set(sessionId, { cwd: params.cwd, history: [], reasoning: params.reasoning ?? null });
      respond(id, { sessionId });
      break;
    }
    case "session/load": {
      const session = sessions.get(params.sessionId);
      if (!session) {
        respond(id, null, { code: -32001, message: "session not found" });
        return;
      }
      if (session.cwd && session.cwd !== params.cwd) {
        respond(id, null, { code: -32602, message: "cwd mismatch" });
        return;
      }
      session.cwd = params.cwd;
      for (const item of session.history) {
        sendUpdate(params.sessionId, {
          sessionUpdate:
            item.role === "user" ? "user_message_chunk" : "agent_message_chunk",
          messageId: item.id,
          content: { type: "text", text: item.text },
        });
      }
      respond(id, {});
      break;
    }
    case "session/prompt": {
      let text;
      try {
        text = extractPromptText(params.prompt);
      } catch (err) {
        respond(id, null, {
          code: -32602,
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      void handlePrompt(id, params.sessionId, text);
      break;
    }
    case "session/cancel": {
      const turn = activeTurns.get(params.sessionId);
      turn?.cancel();
      respond(id, {});
      break;
    }
    case "session/close": {
      const turn = activeTurns.get(params.sessionId);
      turn?.cancel();
      sessions.delete(params.sessionId);
      respond(id, {});
      break;
    }
    default: {
      respond(id, null, { code: -32601, message: "method not found" });
    }
  }
});

rl.on("close", () => {
  for (const turn of activeTurns.values()) {
    turn.cancel();
  }
  process.exit(0);
});
