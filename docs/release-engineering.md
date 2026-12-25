# Release Engineering (Slice 12)

Status: `active` · Owner: `router` · Scope: `koality-assured-ide`

This document is the honest scope statement for the multi-platform release
pipeline (`.github/workflows/release.yml`), the packaging scripts under
`build/scripts/`, and the information-only auto-updater client
(`extensions/koality-assured-core/src/update/updateChecker.ts`).

## What the pipeline actually produces

The repository's CI has **no** signing certificates, Apple Developer
credentials, or Cosign keys, and the Code-OSS full-desktop (Electron product)
build happens in the upstream-prepared `.upstream/vscode` tree — not in this
repository. The release pipeline therefore builds and verifies the **release
inputs**:

| Job | Actually produces |
| :-- | :-- |
| `release-inputs` | Full battery (lint, markdownlint, typecheck, `build:ext`, 241+ tests); fail-closed tag↔`package.json`↔extension-manifest version check (`build/scripts/release-version.ts`); the built-in extension **VSIX** via pinned `@vscode/vsce`; a **CycloneDX SBOM** (`sbom.cdx.json`) of the npm dependency graph via pinned `@cyclonedx/cyclonedx-npm`; the deterministic **`release-manifest.json`** provenance artifact (`build/scripts/release-manifest.ts`: upstream pin from `build/upstream.json`, sorted patch list, versions, extension identity). |
| `build-windows` | The deterministic **Inno Setup script** (`koality-assured-ide-<version>.iss`, rendered by `build/scripts/render-release-templates.ts`, no secrets inline) and the **Windows portable input bundle** zip (VSIX + README + `release-manifest.json`, asserted by the workflow to contain exactly those three files). This is an *input bundle*, not a runnable portable product. |
| `build-macos` | The **codesign entitlements** plist and the fail-closed **`notarize-dmg.sh`** scaffold (universal DMG staging = `darwin-arm64` + `darwin-x64` merged via `lipo`, which requires the product build). Configs only. |
| `build-linux` | The fail-closed **`build-release-packages.sh`** wrapper driving the verified upstream gulp tasks at the `1.147.0` pin (`vscode-linux-{arch}-prepare/build-deb`, `vscode-linux-{arch}-prepare/build-rpm` — verified in `build/gulpfile.vscode.linux.ts`). Config only. |
| `publish-release` | **`SHA256SUMS.txt`** (sorted, `sha256sum`-compatible, via `build/scripts/write-checksums.ts`) covering *every* uploaded artifact **except `SHA256SUMS.txt` itself and its detached Cosign signature** — the checksum file cannot cover its own later-created signature, so the signature is authenticated independently by Cosign over the checksum file; a Cosign signature when configured; a **draft** GitHub Release (a human publishes). |

The draft release uploads: VSIX, portable input bundle (VSIX + README +
`release-manifest.json`), rendered packaging configs, `sbom.cdx.json`,
`release-manifest.json`, `SHA256SUMS.txt` (+ `.sig` when Cosign is
configured). Coverage claim, precisely: `SHA256SUMS.txt` covers every
uploaded artifact **except** `SHA256SUMS.txt` itself and `SHA256SUMS.txt.sig`;
the signature is authenticated independently (Cosign signs the checksum
file, and `write-checksums.ts` also excludes the `.sig` on re-runs).

## Supply-chain discipline

- Every GitHub Action is pinned by commit SHA (checkout, setup-node,
  upload/download-artifact, cosign-installer).
- CLI-only tooling (`@vscode/vsce`, `@cyclonedx/cyclonedx-npm`) is pinned by
  exact npm version. Residual: npm CLI downloads are not hash-pinned.
- Job permissions are least-privilege (`contents: read` everywhere except
  `publish-release`, which needs `contents: write` for the draft release and
  `id-token: write` for future keyless Cosign).
- No secret is ever echoed; the Cosign key is written to a local file by the
  pipeline and deleted immediately after signing.

## Dormant steps (configured-but-gated on secrets)

| Step | Required secret(s) | Behavior when absent |
| :-- | :-- | :-- |
| Authenticode signing (Windows installer) | `WINDOWS_CERT_THUMBPRINT`, `WINDOWS_TIMESTAMP_URL` | Installer compilation is skipped entirely (no product build); the `.iss` documents the Sign Tool `/S` parameters. |
| macOS codesign + notarization | `APPLE_IDENTITY`, `APPLE_NOTARY_APPLE_ID`, `APPLE_NOTARY_APPLE_ID_PASSWORD`, `APPLE_NOTARY_TEAM_ID` | `notarize-dmg.sh` fails closed (`set -euo pipefail` + `: "${VAR:?...}"` checks); the job emits `::notice::` naming the secrets. |
| Cosign signature of `SHA256SUMS.txt` | `COSIGN_PRIVATE_KEY` (optional `COSIGN_PASSWORD`) | Job emits `::notice::`; checksums are uploaded unsigned. Keyless OIDC mode (`id-token: write` is already granted) is documented as the activation path. |

## Other residuals

- **Code-OSS product build** (Windows installer payload, universal DMG
  staging, Linux package payloads): happens in the upstream-prepared
  `.upstream/vscode` tree per the README Quickstart; the pipeline here
  prepares its inputs.
- **AppImage**: the upstream pin `1.147.0` has **no** AppImage gulp task
  (deb/rpm/snap only; verified in `build/gulpfile.vscode.linux.ts`). AppImage
  assembly requires a third-party `appimagetool`/AppDir recipe on top of the
  product build and is documented, not implemented.
- **Auto-install integration** with Code-OSS's updater: out of scope; the
  shipped updater is information-only (see below).
- **Portable Windows product**: the zip is an input bundle; a runnable
  portable product requires the product build.

## Auto-updater client

`extensions/koality-assured-core/src/update/updateChecker.ts`:

- Opt-in only: `koality.updateCheckEnabled` (application scope, default
  `false`); the manual command `Koality: Check for Updates Now`
  (`koality.checkForUpdates`) is itself an explicit user action.
- Endpoint: `koality.updateEndpoint` (application scope), default the GitHub
  Releases `latest` API; JSON shape verified against the GitHub REST
  response (`tag_name`, `html_url`, `draft`, `prerelease` are the consumed
  fields). Policy: `https://` always; plain `http://` only for loopback
  hosts (air-gapped mirrors); userinfo never.
- Pure-TS semver subset (no dependency): strict parsing, prerelease
  precedence, build metadata ignored; malformed versions fail safe.
- Defensive fetch: 10 s timeout, 256 KiB response cap, type-checked fields,
  https-only release URLs, zero code paths derived from response data.
- Information-only notification: the only action opens the release page in
  the user's browser. **No auto-download, no auto-install.**
- Interval floor: automatic checks are floored at one per 24 h
  (`MIN_CHECK_INTERVAL_MS`), persisted across restarts via `globalState`
  when the host provides it; the attempt timestamp is recorded *before* the
  network call so failures never hammer.
