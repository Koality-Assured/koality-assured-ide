// Minimal ACP v1 NDJSON agent used by vault injection end-to-end tests.
// Replies to `initialize` with a result that embeds one environment variable
// read from its own process environment (`envProbe`), so tests can assert the
// credential the IDE injected actually reached this child process.
import { createInterface } from "node:readline";

function reply(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        envProbe: process.env.ANTHROPIC_API_KEY ?? "MISSING",
      },
    });
    return;
  }
  if (typeof msg.id !== "undefined" && typeof msg.method === "string") {
    reply({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});

// Ending stdin (host shutdown) ends the loop and the process exits cleanly.
rl.on("close", () => {
  process.exit(0);
});
