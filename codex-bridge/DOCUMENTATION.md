# Codex Bridge (`codex-bridge`)

## Ownership

`codex-bridge` is a zero-dependency Node ESM service that translates OpenCode 2.x HTTP + SSE requests from OpenChamber into `codex app-server --listen stdio://` JSON-RPC v2 calls. Keeping it in a top-level directory isolates Codex runtime logic from upstream OpenChamber source files so `git merge upstream/main` stays conflict-free.

## Invariants

- **SSE Heartbeat**: `OpenCodeEventBus` emits `: heartbeat\n\n` every 15 seconds, strictly below OpenChamber's 20-second `DEFAULT_UPSTREAM_STALL_TIMEOUT_MS` so idle streams never trigger false reconnects.
- **Permission & Sandbox Sync**: `CodexBridgeRuntime` maps OpenChamber's `auto` mode to `approvalPolicy: 'never'` and `sandbox: 'danger-full-access'` / `sandboxPolicy: { type: 'dangerFullAccess' }`, `ask`/`safety` to `approvalPolicy: 'on-request'` and `sandbox: 'workspace-write'` / `sandboxPolicy: { type: 'workspaceWrite', networkAccess: true }`, and `plan` agent to `sandbox: 'read-only'` / `sandboxPolicy: { type: 'readOnly' }` (resetting back on `plan` -> `build` switches). `serve.mjs` passes OpenChamber's `settings.json` (`permissionDefaultMode`) as a fallback so Turn 1 receives the user's default mode even when `POST /api/session` + `POST /api/session/:id/prompt` race ahead of `PATCH /api/session/:id`.
- **Tool Progress Throttling**: `session.tool.progress` is throttled (`toolProgressThrottleMs`, default 150 ms) and tail-capped (`toolProgressMaxBytes`, default 32 KB) so high-volume command/file deltas do not amplify into `O(N^2)` SSE frames; `item/completed` delivers final tool output.
- **Plugin Readiness**: `GET /api/plugin` always returns at least one active builtin entry (`codex-runtime`) so OpenChamber's `waitForLocationPlugins` resolves immediately without polling timeout.
- **Timestamps**: Codex `Thread.createdAt` and `updatedAt` are Unix seconds; `toMs()` normalizes them to milliseconds before sending OpenCode `SessionInfo` payloads.
- **Windows Spawning**: `CodexRpcClient` spawns `.cmd`/`.bat` shims via `cmd.exe /d /s /c call ...` with `windowsHide: true` so restricted PowerShell execution policies on `codex.ps1` never block startup. `serve.mjs` deletes `ELECTRON_RUN_AS_NODE` at startup so packaged Electron never leaks it into `codex app-server`, and exits non-zero if `codex app-server` exits unexpectedly.
- **Fallback**: Setting `OPENCHAMBER_AGENT_RUNTIME=opencode` bypasses `codex-bridge` and restores the original bundled OpenCode server.
- **Ephemeral Generation Suppression**: `generateText` runs on an `ephemeral: true` Codex thread tracked in `ephemeralThreads`; all notifications for those threads are routed to `#handleEphemeralNotification` and never broadcast on `OpenCodeEventBus`.
- **Skill File Path Containment**: `readSkillFile` resolves requested relative paths against the skill's `SKILL.md` directory and rejects any traversal outside that directory with `400 InvalidRequestError`.
- **Form & Assistant Wire Fidelity**: `replyForm`/`cancelForm` emit `form.replied`/`form.cancelled` wire events (which OpenChamber's `translateWireEvent` maps to `form.settled`), and `mapTurnsToMessages` emits nested `model: { providerID, id }` on assistant messages.
- **Conversation-Only Rewind**: `GET /openapi.json` advertises `POST /api/session/{sessionID}/revert/conversation-only` so OpenChamber enables conversation-only rewind without rejecting with 404.
- **Message List Ordering**: `GET /api/session/:id/message` defaults to `order=desc` (newest first, matching OpenCode 2.6.6 so `SessionMessageLoader.fetchPage`'s `.reverse()` restores chronological order), validates cursors (`400 InvalidCursorError`), emits both `previous` and `next` cursors, and `getSessionContext` stays chronological (`order=asc`).
- **Live Streaming & History Fidelity**: `mapTurnsToMessages` omits `finish` and `time.completed` on `inProgress` turns, maps `inProgress` tools to `state.status: 'running'`, maps `plan` items and `dynamicToolCall` `contentItems`, and interleaves `syntheticHistory` chronologically. `CodexBridgeRuntime` handles `item/plan/delta`, `item/mcpToolCall/progress`, `serverRequest/resolved`, and parses `turn/diff/updated` unified diffs into `FileDiffInfo[]`.
- **Fork Inheritance & Atomic Persistence**: `forkSession` inherits parent `metadata`, `permissions`, `agent`, `model`, `directory`, and `instructions`, and both `codex-bridge-session-state.json` and `codex-bridge-session-aliases.json` are written atomically and lazily loaded once `codexHome` is available.
- **Multi-Surface Packaging**: `bin/codex-opencode` and `bin/codex-opencode.cmd` provide CLI shims for VS Code; `scripts/stage.mjs` stages runtime files into `web`, `electron`, and `vscode`; `scripts/sync-check.mjs` and `UPSTREAM_SYNC.md` verify upstream merges.

## Decisions

### Why a standalone protocol bridge instead of editing OpenChamber UI stores

OpenChamber's UI references OpenCode 2.x types and `opencodeClient` across 160+ files. Implementing the OpenCode 2.x HTTP + SSE contract in `codex-bridge` keeps all UI, multi-surface shells, Git, terminal, and theme features working untouched while minimizing upstream merge conflicts.
