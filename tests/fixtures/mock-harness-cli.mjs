import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

function loadConfig() {
  const inline = process.env.MOCK_HARNESS_JSON;
  if (inline) {
    return JSON.parse(inline);
  }
  const configPath = process.env.MOCK_HARNESS_CONFIG;
  if (configPath) {
    return JSON.parse(readFileSync(configPath, "utf8"));
  }
  return {};
}

function captureEnvIfRequested() {
  const capturePath = process.env.MOCK_CAPTURE_ENV_FILE;
  if (!capturePath) {
    return;
  }
  writeFileSync(
    capturePath,
    JSON.stringify({ envKeys: Object.keys(process.env).sort() }),
    "utf8",
  );
}

function parseFlagValue(args, flagName) {
  const idx = args.indexOf(flagName);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function positionalArgs(args, flagsWithValues) {
  const result = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (flagsWithValues.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      continue;
    }
    result.push(token);
  }
  return result;
}

function main() {
  captureEnvIfRequested();
  const config = loadConfig();
  const args = process.argv.slice(2);
  const sub = args[0];

  if (sub === "list") {
    if (config.invalidJsonFor === "list") {
      process.stdout.write("{invalid-json-for-list");
      process.exit(0);
    }
    if (typeof config.exitCodeFor?.list === "number" && config.exitCodeFor.list !== 0) {
      process.stderr.write(config.failWithMessage ?? "mock list failed\n");
      process.exit(config.exitCodeFor.list);
    }
    const harnesses = Array.isArray(config.harnesses) ? config.harnesses : [];
    process.stdout.write(
      JSON.stringify({
        count: harnesses.length,
        harnesses,
      }),
    );
    return;
  }

  if (sub === "switch") {
    if (config.invalidJsonFor === "switch") {
      process.stdout.write("{invalid-json-for-switch");
      process.exit(0);
    }
    const pos = positionalArgs(args.slice(1), new Set(["--harness"]));
    const target = pos[0] ?? parseFlagValue(args, "--harness");
    const harnesses = Array.isArray(config.harnesses) ? config.harnesses : [];
    const match = harnesses.find(
      (h) => h.id === target || h.path === target || h.name === target,
    );
    if (!match) {
      process.stderr.write(`Unknown harness '${target ?? ""}'\n`);
      process.exit(1);
    }
    const record = {
      id: match.id,
      name: match.name,
      path: match.path,
      domain: match.domain,
      registered_at: match.registered_at,
      last_switched_at: match.last_switched_at ?? "2026-12-17T00:00:00Z",
    };
    process.stdout.write(
      JSON.stringify({
        active_harness: match.id,
        record,
      }),
    );
    return;
  }

  if (sub === "spoke" && args[1] === "sync") {
    if (config.invalidJsonFor === "sync") {
      process.stdout.write("not valid json [");
      process.exit(0);
    }
    const rest = args.slice(2);
    const pos = positionalArgs(rest, new Set(["--ref", "--harness"]));
    const spokeId = parseFlagValue(rest, "--harness") ?? pos[0] ?? "default";
    const ref = parseFlagValue(rest, "--ref") ?? "main";
    const dryRun = rest.includes("--dry-run");

    const modeKey = dryRun ? `${spokeId}:dry` : `${spokeId}:apply`;
    const override =
      config.syncResults?.[modeKey] ?? config.syncResults?.[spokeId];

    const payload = override
      ? {
          ...override,
          spoke_id: override.spoke_id ?? spokeId,
          ref: override.ref ?? ref,
          dry_run: override.dry_run ?? dryRun,
        }
      : {
          ok: true,
          spoke: spokeId,
          spoke_id: spokeId,
          ref,
          dry_run: dryRun,
          branch: "feat/baseline",
          base_branch: ref,
          updates: dryRun ? ["AGENTS.md", "scripts/cli/harness.py"] : [],
          skipped_domain: ["docs/domain-rules.md"],
          regenerated_indexes: dryRun ? [] : ["routing/area-map.md"],
          warnings: [],
        };

    process.stdout.write(JSON.stringify([payload]));
    if (typeof config.exitCodeFor?.sync === "number" && config.exitCodeFor.sync !== 0) {
      process.stderr.write(config.failWithMessage ?? "sync error\n");
      process.exit(config.exitCodeFor.sync);
    }
    return;
  }

  if (sub === "claim" && args[1] === "inspect") {
    if (config.invalidJsonFor === "claim") {
      process.stdout.write("{broken-claim-json");
      process.exit(0);
    }
    if (typeof config.exitCodeFor?.claim === "number" && config.exitCodeFor.claim !== 0) {
      process.stderr.write(config.failWithMessage ?? "claim inspect failed\n");
      process.exit(config.exitCodeFor.claim);
    }
    const report = config.claimReport ?? {
      total_claims: 0,
      stale_claims: 0,
      stale_threshold_hours: 24,
      claims: [],
      warnings: [],
    };
    process.stdout.write(JSON.stringify(report));
    return;
  }

  process.stderr.write(`Unsupported mock CLI args: ${args.join(" ")}\n`);
  process.exit(2);
}

main();
