<div align="center">

![Koality Assured IDE Banner](assets/koality-assured-ide-banner.svg)

# Koality Assured IDE

<p align="center">
  <img src="assets/koality-assured-ide-logo.svg" alt="Koality Assured IDE Logo" width="128" height="128" />
</p>

**Telemetry-Free, Open VSX Native, AI-First IDE with Native Harness ACP Integration**

[![CI](https://github.com/Koality-Assured/koality-assured-ide/actions/workflows/ci.yml/badge.svg)](https://github.com/Koality-Assured/koality-assured-ide/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node-20+-green.svg)](https://nodejs.org/)
[![TypeScript 5.x](https://img.shields.io/badge/typescript-5.x-blue.svg)](https://www.typescriptlang.org/)
[![Domain: IDE](https://img.shields.io/badge/domain-ide-blueviolet.svg)](#architecture)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org)

</div>

---

## Overview

`koality-assured-ide` is a telemetry-free, open-source Integrated Development Environment built on pinned `Code-OSS` release tags and wired to the Koality Assured agent harness via the **Agent Client Protocol (ACP v1)**.

Rather than maintaining a monolithic fork of `microsoft/vscode`, this repository follows a **Patch-and-Overlay** layout: it tracks branding assets, `product.json`, minimal differential patches, build scripts, and built-in harness integration extensions, fetching upstream `Code-OSS` source tags at build time.

## Architecture

- **Upstream Base:** Pinned `Code-OSS` stable release tags (no unpinned `main` tracking).
- **Zero Telemetry:** `product.json` sets `"enableTelemetry": false` and strips proprietary telemetry endpoints; differential patches replace `ITelemetryService` with a no-op implementation.
- **Open VSX Registry:** Extension discovery and installation route exclusively to the Eclipse Foundation's [Open VSX Registry](https://open-vsx.org/vscode/gallery).
- **Decoupled Agent Control Plane:** Agent execution, Git worktree isolation, SQLite session storage, and OS Keyring secret injection live in the external Harness daemon (`harness-cli` / ACP v1), keeping core `Code-OSS` patches minimal.
- **Built-in Core Extension (`extensions/koality-assured-core/`):** Wires the Agent Chat & REPL webview, Spoke Hub and Worktree tree views, context fuel gauge status bar, ACP v1 stdio host bridge (`src/acp/`), and read-only SQLite WAL session sync + deterministic compaction (`src/sync/`).

## Repository Structure

```text
koality-assured-ide/
├── .github/workflows/ci.yml              # ESLint, markdownlint, tsc, tests, Gitleaks, OWASP Noir
├── assets/
│   ├── icons/                            # Replacement PNG/ICO app icons (no MS trademarks)
│   ├── koality-assured-ide-banner.svg
│   └── koality-assured-ide-logo.svg
├── build/
│   ├── scripts/prepare-source.ts         # Headless Code-OSS tag clone, patch, and overlay runner
│   └── upstream.json                     # Pinned upstream Code-OSS release tag (1.147.0)
├── extensions/
│   └── koality-assured-core/
│       ├── media/koality-icon.svg        # Activity bar icon
│       ├── src/
│       │   ├── acp/                      # ACP v1 NDJSON host, protocol types, process-tree guard
│       │   ├── sync/                     # Read-only SQLite WAL session sync & compaction checkpoints
│       │   ├── views/                    # Chat REPL webview, Spoke Hub & Worktree tree providers
│       │   ├── extension.ts              # Extension activation, runtime wiring & command handlers
│       │   ├── statusBar.ts              # Spoke, worktree & context fuel gauge status bar items
│       │   └── vscodeApi.ts              # VS Code API boundary & test override shim
│       ├── package.json                  # Built-in extension manifest & view/command contributions
│       └── tsconfig.json                 # Extension build configuration (npm run build:ext)
├── patches/
│   ├── branding.patch                    # Replaces fallback Code-OSS/VS Code branding
│   └── disable-telemetry.patch           # Neutralizes ITelemetryService with NullTelemetryService
├── tests/
│   ├── fixtures/mock-acp-agent.mjs       # Local mock ACP v1 NDJSON agent for integration tests
│   ├── acp-host.test.mjs                 # ACP host handshake, streaming, permissions & tree kill
│   ├── core-extension.test.mjs           # Extension manifest, views, status bar & overlay tests
│   ├── prepare-source.test.mjs           # Patch pipeline & config assertions
│   ├── product.test.mjs                  # Product configuration & Open VSX assertions
│   ├── runtime-integration.test.mjs      # End-to-end WAL sync, compaction & ACP prompt bridge tests
│   └── session-store-sync.test.mjs       # SQLite WAL data_version sync & compaction digest tests
├── .editorconfig
├── .markdownlint-cli2.jsonc
├── CONTRIBUTING.md
├── LICENSE                               # MIT License
├── SECURITY.md
├── eslint.config.mjs
├── package.json
├── product.json
└── tsconfig.json
```

## Quickstart

```bash
git clone https://github.com/Koality-Assured/koality-assured-ide.git
cd koality-assured-ide
npm ci
npm run lint
npm run lint:md
npm run typecheck
npm run build:ext
npm test

# Fetch pinned Code-OSS tag, apply patches, and overlay product.json + icons
npm run prepare-source
```

## Security & Telemetry

- All upstream telemetry and Microsoft Marketplace endpoints are disabled by default.
- See [SECURITY.md](SECURITY.md) for vulnerability disclosure instructions.

## License

Licensed under the [MIT License](LICENSE).
