import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CompactionService } from "../extensions/koality-assured-core/src/sync/compactionService.ts";
import {
  SessionStoreSyncService,
  resolveStateDbPath,
} from "../extensions/koality-assured-core/src/sync/sessionStoreSyncService.ts";

const HARNESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  busy_mode TEXT NOT NULL DEFAULT 'interrupt',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_order INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  provider_data TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_order ON messages(session_id, message_order);
`;

function initHarnessDb(dbPath) {
  const writer = new DatabaseSync(dbPath);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  writer.exec(HARNESS_SCHEMA_SQL);
  return writer;
}

function waitForChangeEvent(service, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      service.off("change", onChange);
      reject(new Error(`Timed out waiting for SessionStoreSyncService change event after ${timeoutMs}ms`));
    }, timeoutMs);

    function onChange(event) {
      if (!predicate(event)) {
        return;
      }
      clearTimeout(timer);
      service.off("change", onChange);
      resolve(event);
    }

    service.on("change", onChange);
  });
}

test("resolveStateDbPath respects explicit path, HARNESS_STATE_DB, and default homedir", () => {
  const previous = process.env.HARNESS_STATE_DB;
  try {
    process.env.HARNESS_STATE_DB = path.join(os.tmpdir(), "env-state.db");
    const explicit = path.join(os.tmpdir(), "explicit-state.db");
    assert.equal(resolveStateDbPath(explicit), path.resolve(explicit));
    assert.equal(resolveStateDbPath(), path.resolve(process.env.HARNESS_STATE_DB));

    delete process.env.HARNESS_STATE_DB;
    assert.equal(resolveStateDbPath(), path.join(os.homedir(), ".harness", "state.db"));
  } finally {
    if (previous === undefined) {
      delete process.env.HARNESS_STATE_DB;
    } else {
      process.env.HARNESS_STATE_DB = previous;
    }
  }
});

test("SessionStoreSyncService detects external WAL writes via data_version without polling", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-wal-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = initHarnessDb(dbPath);

  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-1",
      "Initial Session",
      "/workspace/project",
      "anthropic",
      "claude-sonnet",
      "interrupt",
      "2026-12-16T10:00:00Z",
      "2026-12-16T10:00:00Z"
    );

  const service = new SessionStoreSyncService({
    dbPath,
    activeSessionId: "sess-1",
    debounceMs: 20,
  });

  t.after(() => {
    service.dispose();
    service.dispose();
    if (writer.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.equal(service.listSessions().length, 1);
  assert.equal(service.getSession("sess-1")?.title, "Initial Session");

  let eventCount = 0;
  service.on("change", () => {
    eventCount += 1;
  });

  // Unrelated file in the same directory must not trigger a change event.
  writeFileSync(path.join(tmpDir, "unrelated.tmp"), "noise");
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(eventCount, 0);

  const changePromise = waitForChangeEvent(
    service,
    (event) => event.reason === "updated" && event.activeMessages.length === 3
  );

  const insertMsg = writer.prepare(
    "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertMsg.run(
    "msg-1",
    "sess-1",
    1,
    "user",
    "Inspect session store",
    null,
    null,
    null,
    "2026-12-16T10:00:01Z"
  );
  insertMsg.run(
    "msg-2",
    "sess-1",
    2,
    "assistant",
    "Reading session_store.go",
    120,
    45,
    JSON.stringify({ tool_calls: [{ id: "call-1", name: "read_file" }] }),
    "2026-12-16T10:00:02Z"
  );
  insertMsg.run(
    "msg-3",
    "sess-1",
    3,
    "assistant",
    "Done reviewing.",
    260,
    80,
    JSON.stringify({ finish_reason: "stop" }),
    "2026-12-16T10:00:03Z"
  );
  writer
    .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
    .run("2026-12-16T10:00:03Z", "sess-1");

  const event = await changePromise;
  assert.equal(event.reason, "updated");
  assert.equal(event.activeSessionId, "sess-1");
  assert.deepEqual(
    event.activeMessages.map((m) => [m.id, m.messageOrder]),
    [
      ["msg-1", 1],
      ["msg-2", 2],
      ["msg-3", 3],
    ]
  );
  assert.deepEqual(event.activeMessages[1].providerData, {
    tool_calls: [{ id: "call-1", name: "read_file" }],
  });

  const incremental = service.getMessages("sess-1", 1);
  assert.deepEqual(
    incremental.map((m) => m.id),
    ["msg-2", "msg-3"]
  );

  const usage = service.getTokenUsage("sess-1");
  assert.deepEqual(usage, {
    sessionId: "sess-1",
    messageCount: 3,
    totalInputTokens: 380,
    totalOutputTokens: 125,
    totalTokens: 505,
    latestTurnInputTokens: 260,
    latestTurnOutputTokens: 80,
    latestTurnTotalTokens: 340,
    latestMessageOrder: 3,
  });
});

test("SessionStoreSyncService starts cleanly before state.db exists and attaches on creation", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-deferred-"));
  const nestedDir = path.join(tmpDir, ".harness");
  const dbPath = path.join(nestedDir, "state.db");

  const service = new SessionStoreSyncService({
    dbPath,
    debounceMs: 20,
  });

  let writer = null;
  t.after(() => {
    service.dispose();
    if (writer?.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.deepEqual(service.listSessions(), []);
  assert.equal(service.getSession("missing"), null);
  assert.equal(service.getTokenUsage("missing").totalTokens, 0);

  const createdPromise = waitForChangeEvent(
    service,
    (event) => event.sessions.some((s) => s.id === "sess-late") && event.activeMessages.length === 2
  );

  mkdirSync(nestedDir, { recursive: true });
  writer = initHarnessDb(dbPath);
  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-late",
      "Created Later",
      "/workspace/late",
      "openai",
      "gpt-5",
      "queue",
      "2026-12-16T11:00:00Z",
      "2026-12-16T11:00:00Z"
    );
  writer
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("m-1", "sess-late", 1, "user", "Hello", null, null, null, "2026-12-16T11:00:01Z");
  writer
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("m-2", "sess-late", 2, "assistant", "Hi there", 42, 18, null, "2026-12-16T11:00:02Z");

  const event = await createdPromise;
  assert.equal(event.sessions[0].id, "sess-late");
  assert.equal(event.sessions[0].busyMode, "queue");
  assert.equal(event.activeTokenUsage?.totalTokens, 60);
  assert.deepEqual(
    service.getMessages("sess-late").map((m) => m.id),
    ["m-1", "m-2"]
  );
});

test("CompactionService builds deterministic summaries, preserves citations & tool boundaries, and verifies SHA-256 digests", () => {
  const compaction = new CompactionService();
  const session = {
    id: "sess-compact",
    title: "Compaction Test",
    cwd: "/workspace/app",
    provider: "anthropic",
    model: "claude-sonnet",
    busyMode: "interrupt",
    createdAt: "2026-12-16T12:00:00Z",
    updatedAt: "2026-12-16T12:05:00Z",
  };

  const messages = [
    {
      id: "m1",
      sessionId: session.id,
      messageOrder: 1,
      role: "user",
      content: `Check [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) and ${"detailed context ".repeat(5)}file:///workspace/app/src/main.ts#L10-L20`,
      inputTokens: null,
      outputTokens: null,
      providerData: null,
      createdAt: "2026-12-16T12:00:01Z",
    },
    {
      id: "m2",
      sessionId: session.id,
      messageOrder: 2,
      role: "assistant",
      content: `${"Long analysis ".repeat(20)}see citation [1] and https://example.com/spec`,
      inputTokens: 100,
      outputTokens: 50,
      providerData: null,
      createdAt: "2026-12-16T12:00:02Z",
    },
    {
      id: "m3",
      sessionId: session.id,
      messageOrder: 3,
      role: "assistant",
      content: "Calling tool read_file",
      inputTokens: 150,
      outputTokens: 25,
      providerData: { tool_calls: [{ id: "tc-1", name: "read_file" }] },
      createdAt: "2026-12-16T12:00:03Z",
    },
    {
      id: "m4",
      sessionId: session.id,
      messageOrder: 4,
      role: "tool",
      content: "export const ok = true;",
      inputTokens: null,
      outputTokens: null,
      providerData: { tool_call_id: "tc-1", tool_name: "read_file" },
      createdAt: "2026-12-16T12:00:04Z",
    },
    {
      id: "m5",
      sessionId: session.id,
      messageOrder: 5,
      role: "assistant",
      content: "Verified.",
      inputTokens: 200,
      outputTokens: 30,
      providerData: null,
      createdAt: "2026-12-16T12:00:05Z",
    },
    {
      id: "m6",
      sessionId: session.id,
      messageOrder: 6,
      role: "user",
      content: "Next step?",
      inputTokens: null,
      outputTokens: null,
      providerData: null,
      createdAt: "2026-12-16T12:00:06Z",
    },
    {
      id: "m7",
      sessionId: session.id,
      messageOrder: 7,
      role: "assistant",
      content: "All set.",
      inputTokens: 220,
      outputTokens: 20,
      providerData: null,
      createdAt: "2026-12-16T12:00:07Z",
    },
  ];

  // With 7 messages and keepLastMessages=4, naive index 3 lands on m4 (role="tool").
  // Tool-boundary preservation pulls m3 (assistant tool_call) and m4 (tool) together into retained tail.
  const summaryA = compaction.buildCompactionSummary(session, messages, {
    keepLastMessages: 4,
    maxExcerptChars: 140,
  });
  const summaryB = compaction.buildCompactionSummary(session, [...messages].reverse(), {
    keepLastMessages: 4,
    maxExcerptChars: 140,
  });
  assert.equal(summaryA, summaryB);

  assert.match(summaryA, /\[RFC 9110\]\(https:\/\/www\.rfc-editor\.org\/rfc\/rfc9110\)/);
  assert.match(summaryA, /file:\/\/\/workspace\/app\/src\/main\.ts#L10-L20/);
  assert.match(summaryA, /https:\/\/example\.com\/spec/);
  assert.match(summaryA, /\[1\]/);
  assert.match(summaryA, /\[tool-call:read_file\]/);
  assert.match(summaryA, /\[tool-result:read_file#tc-1\]/);
  assert.match(summaryA, /original_total=795/);

  const checkpoint = compaction.createCheckpoint(session, messages, {
    keepLastMessages: 4,
    maxExcerptChars: 140,
  });

  assert.equal(checkpoint.sessionId, session.id);
  assert.equal(checkpoint.compactedMessageCount, 2);
  assert.equal(checkpoint.retainedMessageCount, 5);
  assert.equal(checkpoint.compactedUpToOrder, 2);
  assert.equal(checkpoint.originalTokens, 795);
  assert.match(checkpoint.digestSha256, /^[0-9a-f]{64}$/);

  const compactedIds = ["m1", "m2"];
  assert.equal(compaction.verifyCheckpointDigest(checkpoint, compactedIds), true);

  // Tamper checks
  assert.equal(
    compaction.verifyCheckpointDigest({ ...checkpoint, summary: `${checkpoint.summary} tampered` }, compactedIds),
    false
  );
  assert.equal(
    compaction.verifyCheckpointDigest({ ...checkpoint, compactedUpToOrder: 3 }, compactedIds),
    false
  );
  assert.equal(compaction.verifyCheckpointDigest(checkpoint, ["m1", "m3"]), false);
  assert.equal(
    compaction.verifyCheckpointDigest({ ...checkpoint, digestSha256: "not-a-valid-hex" }, compactedIds),
    false
  );
});

test("SessionStoreSyncService rejects incomplete column schemas and degrades cleanly on query failures", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-bad-schema-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT);
    INSERT INTO sessions (id, title) VALUES ('s1', 'Incomplete');
  `);
  writer.close();

  const service = new SessionStoreSyncService({ dbPath, debounceMs: 20 });
  t.after(() => {
    service.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.deepEqual(service.listSessions(), []);
  assert.equal(service.getSession("s1"), null);
  assert.deepEqual(service.getMessages("s1"), []);
  assert.equal(service.getTokenUsage("s1").totalTokens, 0);

  // Corrupt DB file after non-sqlite bytes should not throw.
  const corruptPath = path.join(tmpDir, "corrupt.db");
  writeFileSync(corruptPath, "not-a-sqlite-database");
  const corruptService = new SessionStoreSyncService({ dbPath: corruptPath, debounceMs: 20 });
  t.after(() => corruptService.dispose());
  corruptService.start();
  assert.deepEqual(corruptService.listSessions(), []);
});

test("SessionStoreSyncService advances watcher across multi-level missing parent directories", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-multilevel-"));
  const level1 = path.join(tmpDir, "a");
  const level2 = path.join(level1, "b");
  const dbPath = path.join(level2, "state.db");

  const service = new SessionStoreSyncService({ dbPath, debounceMs: 20 });
  let writer = null;
  t.after(() => {
    service.dispose();
    if (writer?.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();

  // Create level 1, wait briefly so watcher advances from tmpDir to level1.
  mkdirSync(level1);
  await new Promise((resolve) => setTimeout(resolve, 80));

  const createdPromise = waitForChangeEvent(
    service,
    (event) => event.reason === "db-created" && event.sessions.some((s) => s.id === "sess-nested")
  );

  // Create level 2 and initialize database.
  mkdirSync(level2);
  writer = initHarnessDb(dbPath);
  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-nested",
      "Nested Dir Session",
      "/workspace/nested",
      "anthropic",
      "claude",
      "interrupt",
      "2026-12-16T10:00:00Z",
      "2026-12-16T10:00:00Z"
    );

  const event = await createdPromise;
  assert.equal(event.activeSessionId, "sess-nested");
  assert.equal(service.listSessions().length, 1);
});

test("SessionStoreSyncService reconciles deleted activeSessionId to next session or null", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-reconcile-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = initHarnessDb(dbPath);

  const insertSession = writer.prepare(
    "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertSession.run(
    "sess-old",
    "Old Session",
    "/workspace/old",
    "anthropic",
    "claude",
    "interrupt",
    "2026-12-16T10:00:00Z",
    "2026-12-16T10:00:00Z"
  );
  insertSession.run(
    "sess-next",
    "Next Session",
    "/workspace/next",
    "openai",
    "gpt-5",
    "queue",
    "2026-12-16T11:00:00Z",
    "2026-12-16T11:00:00Z"
  );
  writer
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("m-next-1", "sess-next", 1, "user", "Next msg", 10, 5, null, "2026-12-16T11:00:01Z");

  const service = new SessionStoreSyncService({
    dbPath,
    activeSessionId: "sess-old",
    debounceMs: 20,
  });
  t.after(() => {
    service.dispose();
    if (writer.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.equal(service.getActiveSessionId(), "sess-old");

  const reconcileToNext = waitForChangeEvent(
    service,
    (event) => event.reason === "updated" && event.activeSessionId === "sess-next"
  );
  writer.prepare("DELETE FROM sessions WHERE id = ?").run("sess-old");

  const nextEvent = await reconcileToNext;
  assert.equal(nextEvent.activeSessionId, "sess-next");
  assert.equal(service.getActiveSessionId(), "sess-next");
  assert.equal(nextEvent.activeMessages.length, 1);
  assert.equal(nextEvent.activeMessages[0].content, "Next msg");

  const reconcileToNull = waitForChangeEvent(
    service,
    (event) => event.reason === "updated" && event.activeSessionId === null
  );
  writer.prepare("DELETE FROM sessions WHERE id = ?").run("sess-next");

  const nullEvent = await reconcileToNull;
  assert.equal(nullEvent.activeSessionId, null);
  assert.equal(service.getActiveSessionId(), null);
  assert.deepEqual(nullEvent.activeMessages, []);
});

test("SessionStoreSyncService detects atomic DB replacement when supported by OS file locking", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-replace-"));
  const dbPath = path.join(tmpDir, "state.db");

  const writerA = new DatabaseSync(dbPath);
  writerA.exec(HARNESS_SCHEMA_SQL);
  writerA
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-old",
      "Old Session",
      "/workspace/old",
      "anthropic",
      "claude",
      "interrupt",
      "2026-12-16T10:00:00Z",
      "2026-12-16T10:00:00Z"
    );
  writerA.close();

  const service = new SessionStoreSyncService({
    dbPath,
    activeSessionId: "sess-old",
    debounceMs: 20,
  });
  t.after(() => {
    service.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.equal(service.getSession("sess-old")?.title, "Old Session");

  const stagingPath = path.join(tmpDir, "state.db.tmp");
  const writerB = new DatabaseSync(stagingPath);
  writerB.exec(HARNESS_SCHEMA_SQL);
  writerB
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-new",
      "Replaced Session",
      "/workspace/new",
      "openai",
      "gpt-5",
      "queue",
      "2026-12-16T11:00:00Z",
      "2026-12-16T11:00:00Z"
    );
  writerB
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("m-new-1", "sess-new", 1, "user", "After replace", 10, 5, null, "2026-12-16T11:00:01Z");
  writerB.close();

  await new Promise((resolve) => setTimeout(resolve, 25));

  const replacedPromise = waitForChangeEvent(
    service,
    (event) => event.sessions.some((s) => s.id === "sess-new"),
    300
  );
  try {
    renameSync(stagingPath, dbPath);
  } catch (error) {
    if (
      process.platform === "win32" &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "EBUSY" || error.code === "EPERM")
    ) {
      await replacedPromise.catch(() => undefined);
      return;
    }
    throw error;
  }

  const event = await replacedPromise;
  assert.equal(event.activeSessionId, "sess-new");
  assert.equal(service.getActiveSessionId(), "sess-new");
  assert.equal(event.activeMessages.length, 1);
  assert.equal(event.activeMessages[0].content, "After replace");
});

test("SessionStoreSyncService enforces message row, content, and provider_data bounds", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ka-sync-bounds-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = initHarnessDb(dbPath);

  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-bounds",
      "Bounded Session",
      "/workspace/bounds",
      "anthropic",
      "claude",
      "interrupt",
      "2026-12-16T12:00:00Z",
      "2026-12-16T12:00:00Z"
    );

  const insertMsg = writer.prepare(
    "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (let i = 1; i <= 10; i += 1) {
    const content = i === 10 ? "X".repeat(200) : `msg-${i}`;
    const providerData =
      i === 10 ? JSON.stringify({ huge: "Y".repeat(300) }) : JSON.stringify({ idx: i });
    insertMsg.run(
      `m-${i}`,
      "sess-bounds",
      i,
      "assistant",
      content,
      10,
      10,
      providerData,
      `2026-12-16T12:00:${String(i).padStart(2, "0")}Z`
    );
  }

  const service = new SessionStoreSyncService({
    dbPath,
    activeSessionId: "sess-bounds",
    messageLimit: 4,
    maxMessageContentChars: 50,
    maxProviderDataChars: 100,
    debounceMs: 20,
  });
  t.after(() => {
    service.dispose();
    if (writer.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  service.start();
  assert.equal(service.listSessions(Infinity).length, 1);
  assert.equal(service.listSessions(Number.NaN).length, 1);
  const messages = service.getMessages("sess-bounds", undefined, Infinity);
  assert.deepEqual(
    messages.map((m) => m.messageOrder),
    [7, 8, 9, 10]
  );
  assert.equal(messages[0].providerData?.idx, 7);
  assert.equal(messages[3].content.length, 50);
  assert.ok(messages[3].content.endsWith("...[truncated]"));
  assert.equal(messages[3].providerData, null);

  const changePromise = waitForChangeEvent(
    service,
    (event) => event.reason === "updated" && event.activeMessages.length === 4
  );
  insertMsg.run(
    "m-11",
    "sess-bounds",
    11,
    "user",
    "latest",
    null,
    null,
    null,
    "2026-12-16T12:00:11Z"
  );
  const event = await changePromise;
  assert.deepEqual(
    event.activeMessages.map((m) => m.messageOrder),
    [8, 9, 10, 11]
  );
});

test("CompactionService honors afterOrder to skip previously compacted message orders", () => {
  const compaction = new CompactionService();
  const session = {
    id: "sess-after-order",
    title: "Incremental Compaction",
    cwd: "/workspace/app",
    provider: "anthropic",
    model: "claude",
    busyMode: "interrupt",
    createdAt: "2026-12-16T12:00:00Z",
    updatedAt: "2026-12-16T12:05:00Z",
  };
  const messages = Array.from({ length: 8 }, (_, idx) => ({
    id: `m-${idx + 1}`,
    sessionId: session.id,
    messageOrder: idx + 1,
    role: idx % 2 === 0 ? "user" : "assistant",
    content: `msg ${idx + 1}`,
    inputTokens: 10,
    outputTokens: 10,
    providerData: null,
    createdAt: `2026-12-16T12:00:0${idx}Z`,
  }));

  const first = compaction.createCheckpoint(session, messages, { keepLastMessages: 4 });
  assert.equal(first.compactedMessageCount, 4);
  assert.equal(first.compactedUpToOrder, 4);
  assert.equal(
    compaction.verifyCheckpointDigest(first, ["m-1", "m-2", "m-3", "m-4"]),
    true
  );

  // Repeating with afterOrder=4 leaves only 4 messages (5..8) -> 0 compacted
  const repeatSplit = compaction.selectCompactionSplit(messages, {
    keepLastMessages: 4,
    afterOrder: first.compactedUpToOrder,
  });
  assert.equal(repeatSplit.compacted.length, 0);
  assert.deepEqual(
    repeatSplit.retained.map((m) => m.id),
    ["m-5", "m-6", "m-7", "m-8"]
  );

  // Adding 2 more messages allows compacting 5..6 while skipping 1..4
  const extended = [
    ...messages,
    {
      id: "m-9",
      sessionId: session.id,
      messageOrder: 9,
      role: "user",
      content: "msg 9",
      inputTokens: 10,
      outputTokens: 0,
      providerData: null,
      createdAt: "2026-12-16T12:00:08Z",
    },
    {
      id: "m-10",
      sessionId: session.id,
      messageOrder: 10,
      role: "assistant",
      content: "msg 10",
      inputTokens: 10,
      outputTokens: 10,
      providerData: null,
      createdAt: "2026-12-16T12:00:09Z",
    },
  ];
  const second = compaction.createCheckpoint(session, extended, {
    keepLastMessages: 4,
    afterOrder: first.compactedUpToOrder,
    previousSummary: first.summary,
  });
  assert.equal(second.compactedMessageCount, 2);
  assert.equal(second.compactedUpToOrder, 6);
  assert.equal(compaction.verifyCheckpointDigest(second, ["m-5", "m-6"]), true);
  assert.match(second.summary, /## Prior Compacted Summary/);
  assert.ok(second.summary.includes("msg 1"));
  assert.ok(second.summary.includes("msg 4"));
  assert.ok(second.summary.includes("msg 5"));
  assert.ok(second.summary.includes("msg 6"));
});

test("CompactionService caps formatted message excerpt including preserved citations to maxExcerptChars", () => {
  const compaction = new CompactionService();
  const session = {
    id: "sess-bounded-citations",
    title: "Bounded Citations",
    cwd: "/workspace/app",
    provider: "anthropic",
    model: "claude",
    busyMode: "interrupt",
    createdAt: "2026-12-16T12:00:00Z",
    updatedAt: "2026-12-16T12:05:00Z",
  };
  const manyCitations = Array.from(
    { length: 20 },
    (_, idx) => `https://example.com/citation/${idx}`
  ).join(" ");
  const messages = [
    {
      id: "m-1",
      sessionId: session.id,
      messageOrder: 1,
      role: "assistant",
      content: `${"Detailed technical prose. ".repeat(10)}${manyCitations}`,
      inputTokens: 10,
      outputTokens: 20,
      providerData: null,
      createdAt: "2026-12-16T12:00:01Z",
    },
    {
      id: "m-2",
      sessionId: session.id,
      messageOrder: 2,
      role: "user",
      content: "keep",
      inputTokens: 5,
      outputTokens: 0,
      providerData: null,
      createdAt: "2026-12-16T12:00:02Z",
    },
  ];

  for (const maxExcerptChars of [20, 60, 120, 240]) {
    const summary = compaction.buildCompactionSummary(session, messages, {
      keepLastMessages: 1,
      maxExcerptChars,
    });
    const entryLine = summary
      .split("\n")
      .find((line) => line.startsWith("- **[#1 assistant]**"));
    assert.ok(entryLine, "Expected #1 assistant entry line");
    const body = entryLine.replace(/^- \*\*\[#1 assistant\]\*\* \(tokens: in=10, out=20\): /, "");
    assert.ok(
      body.length <= maxExcerptChars,
      `Expected excerpt body length (${body.length}) <= ${maxExcerptChars}`
    );
    if (maxExcerptChars >= 60) {
      assert.match(body, /\[preserved citations:/);
      assert.ok(body.includes("https://example.com/citation/0"));
    }
  }
});
