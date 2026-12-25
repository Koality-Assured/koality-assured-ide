import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

/**
 * Mirrors the harness CLI's token masking (internal/auth/pkce.go:29-44,
 * MaskToken) so `auth status --json` output matches the real CLI shape.
 */
function maskToken(value) {
  const token = (value ?? "").trim();
  if (token.length === 0) {
    return "";
  }
  if (token.length <= 8) {
    return "***";
  }
  if (token.length <= 13) {
    return `${token.slice(0, 2)}...${token.slice(-2)}`;
  }
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function loadVaultState() {
  const statePath = process.env.MOCK_HARNESS_VAULT_STATE;
  if (!statePath) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return {};
  }
}

function saveVaultState(state) {
  const statePath = process.env.MOCK_HARNESS_VAULT_STATE;
  if (!statePath) {
    return;
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
}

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

async function main() {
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

  if (sub === "branch") {
    // Mirrors internal/commands/branch.go: kebab-case slug validation,
    // required --areas, and `--json` output of the git.Claim shape.
    const slug = (args[1] ?? "").trim();
    if (!/^[a-z0-9-]+$/.test(slug)) {
      process.stderr.write(`slug must be kebab-case [a-z0-9-], got '${slug}'\n`);
      process.exit(1);
    }
    if (typeof config.exitCodeFor?.branch === "number" && config.exitCodeFor.branch !== 0) {
      process.stderr.write(config.failWithMessage ?? "branch failed\n");
      process.exit(config.exitCodeFor.branch);
    }
    const areas = (parseFlagValue(args, "--areas") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (areas.length === 0) {
      process.stderr.write("provide --areas (comma-separated top-level folders)\n");
      process.exit(1);
    }
    const agent = parseFlagValue(args, "--agent") ?? "harness-operator";
    const today = new Date().toISOString().slice(0, 10);
    const claim = config.spawnClaim ?? {
      slug,
      branch: parseFlagValue(args, "--branch") ?? `agent/${today}-${slug}`,
      areas,
      agent,
      created_at: new Date().toISOString(),
      path: process.env.MOCK_HARNESS_SPAWN_ROOT
        ? `${process.env.MOCK_HARNESS_SPAWN_ROOT}/scratch/worktrees/${slug}`
        : "",
      exists_on_disk: false,
    };
    process.stdout.write(JSON.stringify(claim));
    return;
  }

  if (sub === "auth" && args[1] === "login") {
    const statePath = process.env.MOCK_HARNESS_VAULT_STATE;
    if (!statePath) {
      process.stderr.write("MOCK_HARNESS_VAULT_STATE is required for auth login\n");
      process.exit(2);
    }
    const provider = args[2] ?? "";
    const apiKey = parseFlagValue(args, "--api-key");
    const state = loadVaultState();
    state.providers ??= {};

    if (apiKey !== undefined) {
      // Mirrors the CLI API-key branches (internal/auth/oauth_flows.go:75-89
      // for anthropic, :201-226 for gemini/openai): the supplied value is
      // stored verbatim (trimmed), no browser-flow derivation.
      const clean = apiKey.trim();
      const bearer = clean.startsWith("sk-ant-oat01-") || clean.startsWith("Bearer ");
      state.providers[provider] = {
        provider,
        authenticated: true,
        status: "VALID",
        profile: bearer ? "claude-code-token" : "developer-api-key",
        expires: "Never (API Key)",
        token_type: bearer ? "Bearer" : "ApiKey",
        access_token: clean,
      };
      saveVaultState(state);
      process.stdout.write(`${provider} credential stored successfully (${maskToken(clean)}).\n`);
      return;
    }

    if (provider === "gemini") {
      // Mirrors LoginGemini's auto-discovery precedence
      // (internal/auth/oauth_flows.go:228-234): ambient GEMINI_CLI_TOKEN /
      // GOOGLE_OAUTH_ACCESS_TOKEN win before the stdin prompt is read.
      const discovered = (
        process.env.GEMINI_CLI_TOKEN ?? process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? ""
      ).trim();
      if (discovered.length > 0) {
        state.providers.gemini = {
          provider: "gemini",
          authenticated: true,
          status: "VALID",
          profile: "gemini-env",
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          token_type: "Bearer",
          access_token: discovered,
        };
        saveVaultState(state);
        process.stdout.write(
          `Google Gemini session credentials auto-discovered (${maskToken(discovered)}).\n`
        );
        return;
      }
      // promptSecret stdin path (internal/auth/oauth_flows.go:255-273): the
      // submitted value is stored as-is.
      let submitted = "";
      for await (const chunk of process.stdin) {
        submitted += chunk;
      }
      const clean = submitted.trim();
      if (clean.length === 0) {
        process.stderr.write("no credential provided\n");
        process.exit(1);
      }
      state.providers.gemini = {
        provider: "gemini",
        authenticated: true,
        status: "VALID",
        profile: "google-user",
        expires: "Never (API Key)",
        token_type: "ApiKey",
        access_token: clean,
      };
      saveVaultState(state);
      process.stdout.write(`Google Gemini credential stored successfully (${maskToken(clean)}).\n`);
      return;
    }

    process.stderr.write(`mock CLI does not implement browser-flow login for '${provider}'\n`);
    process.exit(2);
  }

  if (sub === "auth" && args[1] === "status") {
    // Mirrors the ProviderStatus JSON shape (internal/commands/auth.go:65-73).
    const state = loadVaultState();
    const providers = Object.values(state.providers ?? {}).map((entry) => ({
      provider: entry.provider,
      authenticated: true,
      status: "VALID",
      profile: entry.profile,
      expires: entry.expires,
      token_masked: maskToken(entry.access_token),
      token_type: entry.token_type,
    }));
    process.stdout.write(
      JSON.stringify({ active_vault_backend: "mock-keyring", providers })
    );
    return;
  }

  process.stderr.write(`Unsupported mock CLI args: ${args.join(" ")}\n`);
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(`mock CLI failure: ${String(err)}\n`);
  process.exit(2);
});
