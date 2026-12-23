# Upstream Sync & Multi-Surface Runbook

## Multi-Surface Coverage

| Surface | How `codex-bridge` runs |
|---|---|
| Web / Docker | `packages/web/package.json` (`build:server`) stages `codex-bridge` into `packages/web/build/codex-bridge`; `bundled-opencode-server.ts` resolves it automatically. |
| Electron Desktop (dev) | `packages/electron/scripts/electron-dev.mjs` points `OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR` at `codex-bridge/`. |
| Electron Desktop (packaged) | `packages/electron/package.json` copies `codex-bridge` into `resources/codex-bridge`; `bundled-opencode-server.ts` resolves it via `resourcesPath`. |
| VS Code Extension | `packages/vscode/src/opencodeCliSettings.ts` resolves `codex-bridge/bin/codex-opencode(.cmd)` as the managed CLI; `packages/vscode/package.json` (`package`) stages `codex-bridge` before `vsce`. |
| Hosted / Capacitor Mobile | Connects to the Web/Desktop OpenChamber server, so no mobile-specific changes are needed. |

## Upstream Hook Files (5 total)

1. `packages/web/server/lib/opencode/bundled-opencode-server.ts` (`resolveCodexBridgeServerDir`)
2. `packages/web/package.json` (`build:server` staging step)
3. `packages/electron/scripts/electron-dev.mjs` (`resolveBundledOpenCodeServerEnv`)
4. `packages/electron/package.json` (`build.extraResources`)
5. `packages/vscode/src/opencodeCliSettings.ts` (`resolveCodexBridgeShimPath`)

## Syncing Upstream Updates

```sh
git fetch upstream
git merge upstream/main
node codex-bridge/scripts/sync-check.mjs
```

If `sync-check.mjs` reports that `MINIMUM_OPENCODE_VERSION` or `@opencode/server` moved ahead of `OPENCODE_COMPAT_VERSION`:

1. Check upstream OpenCode 2.x route/event changes.
2. Update `codex-bridge/lib/protocol-mapper.mjs`, `bridge-runtime.mjs`, and `http-server.mjs` as needed, then bump `OPENCODE_COMPAT_VERSION`.
3. Re-run `node codex-bridge/scripts/sync-check.mjs`.

## Staging & Runtime Overrides

- Stage into all surfaces manually: `node codex-bridge/scripts/stage.mjs --target all`
- Revert to stock OpenCode at runtime: `OPENCHAMBER_AGENT_RUNTIME=opencode`
- Override Codex CLI binary: `CODEX_BINARY=/path/to/codex`
- Override bridge directory: `OPENCHAMBER_CODEX_BRIDGE_DIR=/path/to/codex-bridge`
