import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  BUILTIN_AGENTS,
  BUILTIN_COMMANDS,
  CONVERSATION_REVERT_MARKER,
  OPENCODE_COMPAT_VERSION,
  isToolThreadItem,
  mapApprovalToPermission,
  mapCodexTokenUsage,
  mapFormAnswerToCodex,
  mapMcpServerStatus,
  mapModels,
  mapPermissionReplyToCodex,
  mapPromptFilesToCodexInputs,
  mapPromptFilesToInboxFiles,
  mapProviders,
  mapSkillList,
  mapThreadToSession,
  mapToolItem,
  mapTurnsToMessages,
  mapUserInputToForm,
  normalizeDirectory,
  parseUnifiedDiffToFileDiffs,
  projectIdForDirectory,
  resolveDefaultModel,
  resolveLastTurnIdBeforeMessage,
  resolveTurnIdForMessage,
  sameDirectory,
} from './protocol-mapper.mjs';

const execFileAsync = promisify(execFile);

export class BridgeHttpError extends Error {
  constructor(status, tag, message, extra = undefined) {
    super(message);
    this.status = status;
    this.tag = tag;
    this.extra = extra;
  }
}

const decodeMessageCursor = (cursor) => {
  const normalized = String(cursor).replace(/-/g, '+').replace(/_/g, '/');
  const decoded = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
  if (
    !decoded
    || typeof decoded !== 'object'
    || typeof decoded.id !== 'string'
    || decoded.id.length === 0
    || (decoded.order !== 'asc' && decoded.order !== 'desc')
    || (decoded.direction !== 'next' && decoded.direction !== 'previous')
  ) {
    throw new Error('Invalid cursor');
  }
  return decoded;
};

const encodeMessageCursor = (id, order, direction) =>
  Buffer.from(JSON.stringify({ id, order, direction })).toString('base64url');

export class CodexBridgeRuntime {
  constructor({
    rpc,
    eventBus,
    defaultDirectory = process.cwd(),
    openchamberSettingsPath = null,
    toolProgressThrottleMs = 150,
    toolProgressMaxBytes = 32_768,
  }) {
    this.rpc = rpc;
    this.eventBus = eventBus;
    this.defaultDirectory = normalizeDirectory(defaultDirectory) || process.cwd();
    this.openchamberSettingsPath = openchamberSettingsPath;
    this.toolProgressThrottleMs = toolProgressThrottleMs;
    this.toolProgressMaxBytes = toolProgressMaxBytes;
    this.defaultPermissionCache = null;

    this.loadedThreads = new Set();
    this.threadDirectories = new Map();
    this.sessionPrefs = new Map();
    this.pendingSynthetic = new Map();
    this.syntheticHistory = new Map();
    this.userMetadataById = new Map();
    this.userMetadataByThread = new Map();
    this.activeTurns = new Map();
    this.pendingPermissions = new Map();
    this.pendingForms = new Map();
    this.ephemeralThreads = new Set();
    this.ephemeralWaiters = new Map();
    this.sessionInstructions = new Map();
    this.threadConfigDirty = new Set();
    this.threadAppliedPolicies = new Map();
    this.skillPathIndex = new Map();
    this.catalogCache = null;
    this.sessionToThread = new Map();
    this.threadToSession = new Map();
    this.aliasesLoaded = false;
    this.stateLoaded = false;
    this.creatingSessionDepth = 0;
    this.deferredThreadStarted = new Map();

    this.#bindRpcEvents();
  }

  #stateFilePath() {
    const home = this.rpc?.codexHome;
    if (!home || !fs.existsSync(home)) return null;
    return path.join(home, 'codex-bridge-session-state.json');
  }

  #ensureStateLoaded() {
    if (this.stateLoaded) return;
    const filePath = this.#stateFilePath();
    if (!filePath) return;
    this.stateLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (raw.prefs && typeof raw.prefs === 'object') {
        for (const [threadId, prefs] of Object.entries(raw.prefs)) {
          if (typeof threadId === 'string' && prefs && typeof prefs === 'object') {
            this.sessionPrefs.set(threadId, prefs);
            if (prefs.directory) this.threadDirectories.set(threadId, prefs.directory);
          }
        }
      }
      if (raw.instructions && typeof raw.instructions === 'object') {
        for (const [threadId, entries] of Object.entries(raw.instructions)) {
          if (typeof threadId === 'string' && entries && typeof entries === 'object') {
            this.sessionInstructions.set(threadId, new Map(Object.entries(entries)));
          }
        }
      }
      if (raw.syntheticHistory && typeof raw.syntheticHistory === 'object') {
        for (const [threadId, entries] of Object.entries(raw.syntheticHistory)) {
          if (typeof threadId === 'string' && Array.isArray(entries)) {
            this.syntheticHistory.set(threadId, entries);
          }
        }
      }
      if (raw.userMetadata && typeof raw.userMetadata === 'object') {
        for (const [threadId, entries] of Object.entries(raw.userMetadata)) {
          if (typeof threadId === 'string' && entries && typeof entries === 'object') {
            const threadMap = new Map();
            for (const [msgId, meta] of Object.entries(entries)) {
              if (meta && typeof meta === 'object') {
                threadMap.set(msgId, meta);
                this.userMetadataById.set(msgId, meta);
              }
            }
            if (threadMap.size > 0) this.userMetadataByThread.set(threadId, threadMap);
          }
        }
      }
    } catch {
      // Ignore missing or corrupt state file
    }
  }

  #persistState() {
    const filePath = this.#stateFilePath();
    if (!filePath) return;
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      const prefs = {};
      for (const [threadId, value] of this.sessionPrefs.entries()) {
        if (value && typeof value === 'object' && Object.keys(value).length > 0) {
          prefs[threadId] = value;
        }
      }
      const instructions = {};
      for (const [threadId, map] of this.sessionInstructions.entries()) {
        if (map && map.size > 0) {
          instructions[threadId] = Object.fromEntries(map.entries());
        }
      }
      const syntheticHistory = {};
      for (const [threadId, entries] of this.syntheticHistory.entries()) {
        if (Array.isArray(entries) && entries.length > 0) {
          syntheticHistory[threadId] = entries;
        }
      }
      const userMetadata = {};
      for (const [threadId, map] of this.userMetadataByThread.entries()) {
        if (map && map.size > 0) {
          userMetadata[threadId] = Object.fromEntries(map.entries());
        }
      }
      fs.writeFileSync(tmpPath, JSON.stringify({ prefs, instructions, syntheticHistory, userMetadata }), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  #aliasFilePath() {
    const home = this.rpc?.codexHome;
    if (!home || !fs.existsSync(home)) return null;
    return path.join(home, 'codex-bridge-session-aliases.json');
  }

  #ensureAliasesLoaded() {
    if (this.aliasesLoaded) return;
    const filePath = this.#aliasFilePath();
    if (!filePath) return;
    this.aliasesLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [sessionID, threadId] of Object.entries(raw)) {
          if (typeof sessionID === 'string' && typeof threadId === 'string') {
            this.sessionToThread.set(sessionID, threadId);
            this.threadToSession.set(threadId, sessionID);
          }
        }
      }
    } catch {
      // Ignore missing or corrupt alias file
    }
  }

  #persistAliases() {
    const filePath = this.#aliasFilePath();
    if (!filePath) return;
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(this.sessionToThread.entries())), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  #bindSessionAlias(sessionID, threadId) {
    if (!sessionID || !threadId || sessionID === threadId) return;
    this.#ensureAliasesLoaded();
    this.sessionToThread.set(sessionID, threadId);
    this.threadToSession.set(threadId, sessionID);
    this.#persistAliases();
  }

  #deleteSessionAlias(threadId) {
    this.#ensureAliasesLoaded();
    const sessionID = this.threadToSession.get(threadId);
    if (!sessionID) return;
    this.threadToSession.delete(threadId);
    this.sessionToThread.delete(sessionID);
    this.#persistAliases();
  }

  #toThreadId(sessionID) {
    if (!sessionID) return sessionID;
    this.#ensureAliasesLoaded();
    return this.sessionToThread.get(sessionID) || sessionID;
  }

  #toSessionId(threadId) {
    if (!threadId) return threadId;
    this.#ensureAliasesLoaded();
    return this.threadToSession.get(threadId) || threadId;
  }

  #emitSessionCreated(thread) {
    this.#ensureStateLoaded();
    const session = mapThreadToSession(thread, {
      sessionID: this.#toSessionId(thread.id),
      parentID: thread.parentThreadId ? this.#toSessionId(thread.parentThreadId) : undefined,
      defaultProviderId: this.catalogCache?.defaultProviderId,
      defaultModelId: this.catalogCache?.defaultModel?.id,
      localState: this.sessionPrefs.get(thread.id),
    });
    const dir = normalizeDirectory(thread.cwd) || this.defaultDirectory;
    this.eventBus.publish('session.created', {
      sessionID: session.id,
      projectID: session.projectID,
      location: session.location,
      slug: session.slug,
      title: session.title,
      agent: session.agent,
      model: session.model,
      version: OPENCODE_COMPAT_VERSION,
      ...(session.parentID ? { parentID: session.parentID } : {}),
      ...(session.metadata ? { metadata: session.metadata } : {}),
      ...(session.permissions ? { permissions: session.permissions } : {}),
    }, { directory: dir });
  }

  #getPrefs(sessionID) {
    this.#ensureStateLoaded();
    let prefs = this.sessionPrefs.get(sessionID);
    if (!prefs) {
      prefs = {};
      this.sessionPrefs.set(sessionID, prefs);
    }
    return prefs;
  }

  #readDefaultPermissionMode() {
    if (!this.openchamberSettingsPath) return null;
    try {
      const stat = fs.statSync(this.openchamberSettingsPath);
      if (this.defaultPermissionCache && this.defaultPermissionCache.mtimeMs === stat.mtimeMs) {
        return this.defaultPermissionCache.mode;
      }
      const raw = JSON.parse(fs.readFileSync(this.openchamberSettingsPath, 'utf8'));
      const rawMode = raw?.permissionDefaultMode;
      const mode = rawMode === 'ask' || rawMode === 'safety' || rawMode === 'auto' ? rawMode : null;
      this.defaultPermissionCache = { mtimeMs: stat.mtimeMs, mode };
      return mode;
    } catch {
      this.defaultPermissionCache = null;
      return null;
    }
  }

  #extractLinkedParentID(body) {
    const candidates = [
      body?.parentID,
      body?.metadata?.openchamber?.parentID,
      body?.metadata?.openchamber?.workflow?.parentSessionId,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return undefined;
  }

  #effectivePermissionMode(threadId, { requestedMode, parentID } = {}) {
    if (requestedMode === 'ask' || requestedMode === 'safety' || requestedMode === 'auto') {
      return requestedMode;
    }
    this.#ensureStateLoaded();
    const seen = new Set();
    let current = threadId || (typeof parentID === 'string' && parentID ? this.#toThreadId(parentID) : null);
    for (let depth = 0; current && depth < 32 && !seen.has(current); depth += 1) {
      seen.add(current);
      const prefs = this.sessionPrefs.get(current);
      const mode = prefs?.metadata?.permissions?.mode;
      if (mode === 'ask' || mode === 'safety' || mode === 'auto') return mode;
      const parent = prefs?.parentID
        || prefs?.metadata?.openchamber?.parentID
        || prefs?.metadata?.openchamber?.workflow?.parentSessionId;
      current = typeof parent === 'string' && parent ? this.#toThreadId(parent) : null;
    }
    return this.#readDefaultPermissionMode();
  }

  #resolveCodexPolicies(threadId, { requestedMode, parentID, agent } = {}) {
    const mode = this.#effectivePermissionMode(threadId, { requestedMode, parentID });
    const effectiveAgent = agent ?? (threadId ? this.sessionPrefs.get(threadId)?.agent : null) ?? 'build';
    let approvalPolicy = mode === 'auto' ? 'never' : (mode === 'ask' || mode === 'safety') ? 'on-request' : undefined;
    if (!approvalPolicy && threadId && this.threadAppliedPolicies.get(threadId)?.approvalPolicy === 'never') {
      approvalPolicy = 'on-request';
    }
    let sandbox;
    let sandboxPolicy;
    if (effectiveAgent === 'plan') {
      sandbox = 'read-only';
      sandboxPolicy = { type: 'readOnly' };
    } else if (mode === 'auto') {
      sandbox = 'danger-full-access';
      sandboxPolicy = { type: 'dangerFullAccess' };
    } else {
      sandbox = 'workspace-write';
      sandboxPolicy = { type: 'workspaceWrite', networkAccess: true };
    }
    return { mode, approvalPolicy, sandbox, sandboxPolicy };
  }

  #evaluateRuleset(threadId, action) {
    const prefs = this.sessionPrefs.get(threadId);
    const rules = Array.isArray(prefs?.permissions) ? prefs.permissions : [];
    let effect = null;
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      if (rule.action === action || rule.action === '*') {
        if (rule.effect === 'allow' || rule.effect === 'deny' || rule.effect === 'ask') {
          effect = rule.effect;
        }
      }
    }
    return effect;
  }

  #buildDeveloperInstructions(threadId) {
    this.#ensureStateLoaded();
    const map = this.sessionInstructions.get(threadId);
    if (!map || map.size === 0) return '';
    return [...map.values()].filter(Boolean).join('\n\n');
  }

  #flushResolvedPermissions() {
    for (const [requestID, entry] of [...this.pendingPermissions.entries()]) {
      const threadId = entry.params?.threadId;
      if (!threadId) continue;
      const ruleEffect = this.#evaluateRuleset(threadId, entry.permission.action);
      let decision = null;
      if (ruleEffect === 'deny') decision = 'reject';
      else if (ruleEffect === 'allow') decision = 'once';
      else if (this.#effectivePermissionMode(threadId) === 'auto') decision = 'always';
      if (!decision) continue;
      this.pendingPermissions.delete(requestID);
      const payload = mapPermissionReplyToCodex(entry, decision);
      this.rpc.respond(entry.rpcId, payload);
      this.eventBus.publish('permission.replied', {
        sessionID: entry.permission.sessionID,
        requestID,
      }, { directory: this.#dirForSession(threadId) });
    }
  }

  #settlePendingRequestsForThread(threadId) {
    if (!threadId) return;
    const dir = this.#dirForSession(threadId);
    for (const [requestID, entry] of [...this.pendingPermissions.entries()]) {
      if (entry.params?.threadId !== threadId) continue;
      this.pendingPermissions.delete(requestID);
      this.rpc.respond(entry.rpcId, mapPermissionReplyToCodex(entry, 'reject'));
      this.eventBus.publish('permission.replied', {
        sessionID: entry.permission.sessionID,
        requestID,
      }, { directory: dir });
    }
    for (const [formID, entry] of [...this.pendingForms.entries()]) {
      if (entry.params?.threadId !== threadId) continue;
      this.pendingForms.delete(formID);
      this.rpc.respond(entry.rpcId, { answers: {} });
      this.eventBus.publish('form.cancelled', {
        sessionID: entry.form.sessionID,
        id: formID,
      }, { directory: dir });
    }
  }

  #cleanupThreadState(threadId) {
    const dir = this.#dirForSession(threadId);
    const extId = this.#toSessionId(threadId);
    const activeTurn = this.activeTurns.get(threadId);
    if (activeTurn) {
      for (const itemState of activeTurn.items.values()) {
        this.#clearToolProgressTimer(itemState);
      }
      this.activeTurns.delete(threadId);
    }
    this.#settlePendingRequestsForThread(threadId);
    this.loadedThreads.delete(threadId);
    this.threadDirectories.delete(threadId);
    this.sessionPrefs.delete(threadId);
    this.sessionInstructions.delete(threadId);
    this.threadConfigDirty.delete(threadId);
    this.threadAppliedPolicies.delete(threadId);
    this.pendingSynthetic.delete(threadId);
    this.syntheticHistory.delete(threadId);
    const userMetaMap = this.userMetadataByThread.get(threadId);
    if (userMetaMap) {
      for (const msgId of userMetaMap.keys()) this.userMetadataById.delete(msgId);
      this.userMetadataByThread.delete(threadId);
    }
    this.#persistState();
    this.#deleteSessionAlias(threadId);
    this.eventBus.publish('session.deleted', { sessionID: extId }, { directory: dir });
  }

  #emitToolProgress(threadId, turnState, itemId, itemState) {
    itemState.lastProgressAt = Date.now();
    this.eventBus.publish('session.tool.progress', {
      sessionID: this.#toSessionId(threadId),
      assistantMessageID: turnState.assistantMessageID,
      id: itemId,
      metadata: { output: itemState.output },
    }, { directory: this.#dirForSession(threadId) });
  }

  #clearToolProgressTimer(itemState) {
    if (itemState?.progressTimer) {
      clearTimeout(itemState.progressTimer);
      itemState.progressTimer = null;
    }
  }

  #dirForSession(sessionID, fallback) {
    return this.threadDirectories.get(sessionID) || normalizeDirectory(fallback) || this.defaultDirectory;
  }

  #bindRpcEvents() {
    this.rpc.on('notification', ({ method, params }) => {
      this.#handleNotification(method, params);
    });
    this.rpc.on('serverRequest', ({ id, method, params }) => {
      this.#handleServerRequest(id, method, params);
    });
  }

  async #handleServerRequest(rpcId, method, params) {
    const sessionID = this.#toSessionId(params.threadId);
    if (
      method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval'
      || method === 'item/permissions/requestApproval'
    ) {
      const mapped = mapApprovalToPermission(rpcId, method, params);
      mapped.permission.sessionID = sessionID;
      const directory = this.#dirForSession(params.threadId);
      const ruleEffect = this.#evaluateRuleset(params.threadId, mapped.permission.action);
      if (ruleEffect === 'deny') {
        this.rpc.respond(rpcId, mapPermissionReplyToCodex(mapped, 'reject'));
        return;
      }
      if (ruleEffect === 'allow') {
        this.rpc.respond(rpcId, mapPermissionReplyToCodex(mapped, 'once'));
        return;
      }

      const mode = this.#effectivePermissionMode(params.threadId);
      if (mode === 'auto') {
        this.rpc.respond(rpcId, mapPermissionReplyToCodex(mapped, 'always'));
        return;
      }

      if (mode === 'safety' && process.env.OPENCHAMBER_AGENT_TOOL_URL && process.env.OPENCHAMBER_AGENT_TOOL_TOKEN) {
        try {
          const evalUrl = new URL('/api/openchamber/permission-evaluate', process.env.OPENCHAMBER_AGENT_TOOL_URL);
          const response = await fetch(evalUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${process.env.OPENCHAMBER_AGENT_TOOL_TOKEN}`,
            },
            body: JSON.stringify({
              sessionID,
              agent: this.sessionPrefs.get(params.threadId)?.agent || 'build',
              action: mapped.permission.action,
              resources: mapped.permission.resources,
              metadata: mapped.permission.metadata,
              effect: 'ask',
            }),
            signal: AbortSignal.timeout(6_000),
          });
          if (response.ok) {
            const answer = await response.json().catch(() => null);
            if (answer?.effect === 'allow') {
              this.rpc.respond(rpcId, mapPermissionReplyToCodex(mapped, 'once'));
              return;
            }
            if (typeof answer?.message === 'string' && answer.message) {
              mapped.permission.message = answer.message;
            }
          }
        } catch {
          // Fall back to asking the user on safety-net failure/timeout
        }
      }

      this.pendingPermissions.set(mapped.requestID, mapped);
      this.eventBus.publish('permission.asked', mapped.permission, { directory });
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      const mapped = mapUserInputToForm(rpcId, params);
      mapped.form.sessionID = sessionID;
      this.pendingForms.set(mapped.formID, mapped);
      const directory = this.#dirForSession(params.threadId);
      this.eventBus.publish('form.created', { form: mapped.form }, { directory });
      return;
    }

    this.rpc.respondError(rpcId, -32601, `Unsupported server request: ${method}`);
  }

  #handleEphemeralNotification(method, params) {
    const threadId = params?.threadId || params?.thread?.id;
    const waiter = threadId ? this.ephemeralWaiters.get(threadId) : null;
    if (!waiter) return;

    if (method === 'item/agentMessage/delta') {
      waiter.chunks.push(params.delta || '');
      return;
    }
    if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      if (typeof params.item.text === 'string' && params.item.text.length > 0) {
        waiter.finalText = params.item.text;
      }
      return;
    }
    if (method === 'turn/completed') {
      clearTimeout(waiter.timer);
      this.ephemeralWaiters.delete(threadId);
      if (params.turn?.status === 'failed') {
        waiter.reject(new BridgeHttpError(502, 'UnknownError', params.turn?.error?.message || 'Generation failed'));
      } else {
        waiter.resolve(waiter.finalText ?? waiter.chunks.join(''));
      }
    }
  }

  #handleNotification(method, params) {
    const notifThreadId = params?.threadId || params?.thread?.id;
    if (params?.thread?.ephemeral === true || (notifThreadId && this.ephemeralThreads.has(notifThreadId))) {
      this.#handleEphemeralNotification(method, params);
      return;
    }

    switch (method) {
      case 'thread/started': {
        const thread = params.thread;
        if (!thread?.id) return;
        this.loadedThreads.add(thread.id);
        const dir = normalizeDirectory(thread.cwd) || this.defaultDirectory;
        this.threadDirectories.set(thread.id, dir);
        if (this.creatingSessionDepth > 0) {
          this.deferredThreadStarted.set(thread.id, thread);
          return;
        }
        this.#emitSessionCreated(thread);
        return;
      }
      case 'thread/name/updated': {
        const prefs = this.#getPrefs(params.threadId);
        if (params.threadName) prefs.title = params.threadName;
        this.#persistState();
        this.eventBus.publish('session.renamed', {
          sessionID: this.#toSessionId(params.threadId),
          title: params.threadName || '',
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/archived': {
        const prefs = this.#getPrefs(params.threadId);
        prefs.archived = Date.now();
        this.#persistState();
        this.eventBus.publish('session.archived', { sessionID: this.#toSessionId(params.threadId) }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/unarchived': {
        const prefs = this.#getPrefs(params.threadId);
        delete prefs.archived;
        this.#persistState();
        this.eventBus.publish('session.unarchived', { sessionID: this.#toSessionId(params.threadId) }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/deleted': {
        this.#cleanupThreadState(params.threadId);
        return;
      }
      case 'skills/changed': {
        this.eventBus.publish('skill.updated', {}, { directory: this.defaultDirectory });
        return;
      }
      case 'mcpServer/startupStatus/updated':
      case 'mcpServer/oauthLogin/completed': {
        this.eventBus.publish('mcp.status.changed', { server: params.name || params.serverName || '' }, { directory: this.defaultDirectory });
        return;
      }
      case 'thread/compacted': {
        this.eventBus.publish('session.compaction.ended', {
          sessionID: this.#toSessionId(params.threadId),
          reason: 'manual',
          text: 'Conversation compacted.',
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/reverted': {
        const prefs = this.#getPrefs(params.threadId);
        if (prefs.revert) {
          delete prefs.revert;
          this.#persistState();
          this.eventBus.publish('session.revert.cleared', { sessionID: this.#toSessionId(params.threadId) }, { directory: this.#dirForSession(params.threadId) });
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const tokens = mapCodexTokenUsage(params.tokenUsage);
        const prefs = this.#getPrefs(params.threadId);
        prefs.tokens = tokens;
        this.eventBus.publish('session.usage.updated', {
          sessionID: this.#toSessionId(params.threadId),
          cost: 0,
          tokens,
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'turn/diff/updated': {
        const prefs = this.#getPrefs(params.threadId);
        prefs.lastDiffs = parseUnifiedDiffToFileDiffs(params.diff);
        return;
      }
      case 'serverRequest/resolved': {
        const rpcId = params.requestId;
        if (rpcId === undefined || rpcId === null) return;
        const permID = `per_${rpcId}`;
        const permEntry = this.pendingPermissions.get(permID);
        if (permEntry) {
          this.pendingPermissions.delete(permID);
          const dir = this.#dirForSession(permEntry.params?.threadId || params.threadId);
          this.eventBus.publish('permission.replied', {
            sessionID: permEntry.permission.sessionID,
            requestID: permID,
          }, { directory: dir });
        }
        const formID = `frm_${rpcId}`;
        const formEntry = this.pendingForms.get(formID);
        if (formEntry) {
          this.pendingForms.delete(formID);
          const dir = this.#dirForSession(formEntry.params?.threadId || params.threadId);
          this.eventBus.publish('form.cancelled', {
            sessionID: formEntry.form.sessionID,
            id: formID,
          }, { directory: dir });
        }
        return;
      }
      case 'turn/started': {
        const threadId = params.threadId;
        const turnId = params.turn?.id;
        if (!threadId || !turnId) return;
        const dir = this.#dirForSession(threadId);
        const prefs = this.sessionPrefs.get(threadId) || {};
        const assistantMessageID = `msg_turn_${turnId}`;
        const startedAt = Date.now();
        const model = prefs.model || {
          providerID: this.catalogCache?.defaultProviderId || 'openai',
          id: this.catalogCache?.defaultModel?.id || 'gpt-5',
        };
        const agent = prefs.agent || 'build';

        this.activeTurns.set(threadId, {
          turnId,
          assistantMessageID,
          startedAt,
          firstTokenEmitted: false,
          textOrdinal: 0,
          reasoningOrdinal: 0,
          items: new Map(),
          model,
          agent,
        });

        const sessionID = this.#toSessionId(threadId);
        this.eventBus.publish('session.execution.started', { sessionID }, { directory: dir });
        this.eventBus.publish('session.step.started', {
          sessionID,
          assistantMessageID,
          started: startedAt,
          agent,
          model,
        }, { directory: dir });
        return;
      }
      case 'item/started': {
        const turnState = this.activeTurns.get(params.threadId);
        const item = params.item;
        if (!turnState || !item?.id) return;
        const dir = this.#dirForSession(params.threadId);
        const sessionID = this.#toSessionId(params.threadId);

        if (item.type === 'agentMessage' || item.type === 'plan') {
          const ordinal = turnState.textOrdinal++;
          turnState.items.set(item.id, { kind: 'text', ordinal, text: '' });
          this.eventBus.publish('session.text.started', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        } else if (item.type === 'reasoning') {
          const ordinal = turnState.reasoningOrdinal++;
          turnState.items.set(item.id, { kind: 'reasoning', ordinal, text: '' });
          this.eventBus.publish('session.reasoning.started', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        } else if (isToolThreadItem(item)) {
          if (!turnState.firstTokenEmitted) {
            turnState.firstTokenEmitted = true;
            this.eventBus.publish('session.step.first-token', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
            }, { directory: dir });
          }
          const mapped = mapToolItem(item, { created: Date.now() });
          turnState.items.set(item.id, { kind: 'tool', name: mapped.name, output: '' });
          this.eventBus.publish('session.tool.input.started', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            id: item.id,
            name: mapped.name,
          }, { directory: dir });
          this.eventBus.publish('session.tool.called', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            id: item.id,
            name: mapped.name,
            input: mapped.state.input || {},
            executed: true,
          }, { directory: dir });
        }
        return;
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        const turnState = this.activeTurns.get(params.threadId);
        if (!turnState) return;
        const dir = this.#dirForSession(params.threadId);
        const sessionID = this.#toSessionId(params.threadId);
        if (!turnState.firstTokenEmitted) {
          turnState.firstTokenEmitted = true;
          this.eventBus.publish('session.step.first-token', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
          }, { directory: dir });
        }
        let itemState = turnState.items.get(params.itemId);
        if (!itemState) {
          const ordinal = turnState.textOrdinal++;
          itemState = { kind: 'text', ordinal, text: '' };
          turnState.items.set(params.itemId, itemState);
          this.eventBus.publish('session.text.started', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        }
        const delta = params.delta || '';
        itemState.text += delta;
        this.eventBus.publish('session.text.delta', {
          sessionID,
          assistantMessageID: turnState.assistantMessageID,
          ordinal: itemState.ordinal,
          delta,
        }, { directory: dir });
        return;
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const turnState = this.activeTurns.get(params.threadId);
        if (!turnState) return;
        const dir = this.#dirForSession(params.threadId);
        const sessionID = this.#toSessionId(params.threadId);
        if (!turnState.firstTokenEmitted) {
          turnState.firstTokenEmitted = true;
          this.eventBus.publish('session.step.first-token', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
          }, { directory: dir });
        }
        let itemState = turnState.items.get(params.itemId);
        if (!itemState) {
          const ordinal = turnState.reasoningOrdinal++;
          itemState = { kind: 'reasoning', ordinal, text: '' };
          turnState.items.set(params.itemId, itemState);
          this.eventBus.publish('session.reasoning.started', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        }
        const delta = params.delta || '';
        itemState.text += delta;
        this.eventBus.publish('session.reasoning.delta', {
          sessionID,
          assistantMessageID: turnState.assistantMessageID,
          ordinal: itemState.ordinal,
          delta,
        }, { directory: dir });
        return;
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
      case 'item/mcpToolCall/progress': {
        const turnState = this.activeTurns.get(params.threadId);
        if (!turnState) return;
        const itemState = turnState.items.get(params.itemId);
        if (!itemState) return;
        const chunk = method === 'item/mcpToolCall/progress'
          ? (params.message ? `${params.message}\n` : '')
          : (params.delta || '');
        if (!chunk) return;
        itemState.output = `${itemState.output || ''}${chunk}`;
        if (this.toolProgressMaxBytes > 0 && itemState.output.length > this.toolProgressMaxBytes) {
          itemState.output = itemState.output.slice(-this.toolProgressMaxBytes);
        }
        const elapsed = itemState.lastProgressAt ? Date.now() - itemState.lastProgressAt : Infinity;
        if (this.toolProgressThrottleMs <= 0 || elapsed >= this.toolProgressThrottleMs) {
          this.#clearToolProgressTimer(itemState);
          this.#emitToolProgress(params.threadId, turnState, params.itemId, itemState);
        } else if (!itemState.progressTimer) {
          const delay = Math.max(1, this.toolProgressThrottleMs - elapsed);
          itemState.progressTimer = setTimeout(() => {
            itemState.progressTimer = null;
            if (this.activeTurns.get(params.threadId) !== turnState) return;
            this.#emitToolProgress(params.threadId, turnState, params.itemId, itemState);
          }, delay);
          itemState.progressTimer.unref?.();
        }
        return;
      }
      case 'item/completed': {
        const turnState = this.activeTurns.get(params.threadId);
        const item = params.item;
        if (!turnState || !item?.id) return;
        const dir = this.#dirForSession(params.threadId);
        const sessionID = this.#toSessionId(params.threadId);
        const itemState = turnState.items.get(item.id);

        if (item.type === 'agentMessage' || item.type === 'plan') {
          let targetState = itemState;
          if (!targetState) {
            if (!turnState.firstTokenEmitted) {
              turnState.firstTokenEmitted = true;
              this.eventBus.publish('session.step.first-token', {
                sessionID,
                assistantMessageID: turnState.assistantMessageID,
              }, { directory: dir });
            }
            const ordinal = turnState.textOrdinal++;
            targetState = { kind: 'text', ordinal, text: '' };
            turnState.items.set(item.id, targetState);
            this.eventBus.publish('session.text.started', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              ordinal,
            }, { directory: dir });
          }
          this.eventBus.publish('session.text.ended', {
            sessionID,
            assistantMessageID: turnState.assistantMessageID,
            ordinal: targetState.ordinal,
            text: item.text ?? targetState.text ?? '',
          }, { directory: dir });
        } else if (item.type === 'reasoning') {
          const fullText = [
            ...(Array.isArray(item.summary) ? item.summary : []),
            ...(Array.isArray(item.content) ? item.content : []),
          ].filter(Boolean).join('\n') || itemState?.text || '';
          let targetState = itemState;
          if (!targetState && fullText) {
            if (!turnState.firstTokenEmitted) {
              turnState.firstTokenEmitted = true;
              this.eventBus.publish('session.step.first-token', {
                sessionID,
                assistantMessageID: turnState.assistantMessageID,
              }, { directory: dir });
            }
            const ordinal = turnState.reasoningOrdinal++;
            targetState = { kind: 'reasoning', ordinal, text: '' };
            turnState.items.set(item.id, targetState);
            this.eventBus.publish('session.reasoning.started', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              ordinal,
            }, { directory: dir });
          }
          if (targetState) {
            this.eventBus.publish('session.reasoning.ended', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              ordinal: targetState.ordinal,
              text: fullText,
            }, { directory: dir });
          }
        } else if (isToolThreadItem(item)) {
          this.#clearToolProgressTimer(itemState);
          const effectiveItem = item.type === 'commandExecution' && (item.aggregatedOutput === null || item.aggregatedOutput === undefined || item.aggregatedOutput === '') && itemState?.output
            ? { ...item, aggregatedOutput: itemState.output }
            : item;
          const mapped = mapToolItem(effectiveItem, { created: turnState.startedAt, completed: Date.now() });
          if (!itemState) {
            if (!turnState.firstTokenEmitted) {
              turnState.firstTokenEmitted = true;
              this.eventBus.publish('session.step.first-token', {
                sessionID,
                assistantMessageID: turnState.assistantMessageID,
              }, { directory: dir });
            }
            this.eventBus.publish('session.tool.input.started', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              id: item.id,
              name: mapped.name,
            }, { directory: dir });
            this.eventBus.publish('session.tool.called', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              id: item.id,
              name: mapped.name,
              input: mapped.state.input || {},
              executed: true,
            }, { directory: dir });
          }
          if (mapped.state.status === 'error') {
            this.eventBus.publish('session.tool.failed', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              id: item.id,
              error: mapped.state.error,
              content: mapped.state.content,
              metadata: mapped.state.metadata,
              executed: true,
            }, { directory: dir });
          } else {
            this.eventBus.publish('session.tool.success', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              id: item.id,
              content: mapped.state.content || [],
              metadata: mapped.state.metadata,
              executed: true,
            }, { directory: dir });
          }
        }
        return;
      }
      case 'turn/completed': {
        const turnState = this.activeTurns.get(params.threadId);
        this.activeTurns.delete(params.threadId);
        if (turnState) {
          for (const itemState of turnState.items.values()) {
            this.#clearToolProgressTimer(itemState);
          }
        }
        const dir = this.#dirForSession(params.threadId);
        const sessionID = this.#toSessionId(params.threadId);
        const turn = params.turn || {};
        const status = turn.status;
        const prefs = this.sessionPrefs.get(params.threadId);
        const tokens = prefs?.tokens;
        if (tokens) this.#persistState();

        if (turnState) {
          if (status === 'failed') {
            this.eventBus.publish('session.step.failed', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              finish: 'error',
              error: { type: 'provider', message: turn.error?.message || 'Turn failed' },
              cost: 0,
              ...(tokens ? { tokens } : {}),
            }, { directory: dir });
          } else {
            this.eventBus.publish('session.step.ended', {
              sessionID,
              assistantMessageID: turnState.assistantMessageID,
              finish: status === 'interrupted' ? 'unknown' : 'stop',
              cost: 0,
              ...(tokens ? { tokens } : {}),
            }, { directory: dir });
          }
        }

        if (status === 'failed') {
          this.eventBus.publish('session.execution.failed', {
            sessionID,
            error: { type: 'provider', message: turn.error?.message || 'Turn failed' },
          }, { directory: dir });
        } else if (status === 'interrupted') {
          this.eventBus.publish('session.execution.interrupted', {
            sessionID,
            reason: 'user',
          }, { directory: dir });
        } else {
          this.eventBus.publish('session.execution.succeeded', {
            sessionID,
          }, { directory: dir });
        }
      }
    }
  }

  getInfo() {
    return {
      version: OPENCODE_COMPAT_VERSION,
      pid: process.pid,
      urls: [],
      paths: {
        tmp: os.tmpdir(),
        data: this.rpc.codexHome || os.tmpdir(),
        config: this.rpc.codexHome || os.tmpdir(),
      },
    };
  }

  async getCatalog(directory) {
    const [providerRes, modelRes, configRes] = await Promise.all([
      this.rpc.request('modelProvider/list', {}).catch(() => ({ data: [] })),
      this.rpc.request('model/list', {}).catch(() => ({ data: [] })),
      this.rpc.request('config/read', { cwd: directory || this.defaultDirectory }).catch(() => ({ config: {} })),
    ]);

    const providers = mapProviders(providerRes);
    const defaultProviderId = providerRes?.defaultProviderId || providers[0]?.id || 'openai';
    const contextWindow = configRes?.config?.model_context_window || 200_000;
    const models = mapModels(modelRes, { providerID: defaultProviderId, contextWindow });
    const defaultModel = resolveDefaultModel(models, configRes);

    this.catalogCache = { providers, models, defaultProviderId, defaultModel, configRes };
    return this.catalogCache;
  }

  listAgents() {
    return BUILTIN_AGENTS;
  }

  getAgent(agentID) {
    const agent = BUILTIN_AGENTS.find((a) => a.id === agentID);
    if (!agent) {
      throw new BridgeHttpError(404, 'AgentNotFoundError', `Agent not found: ${agentID}`);
    }
    return agent;
  }

  async getProvider(providerID, directory) {
    const catalog = await this.getCatalog(directory);
    const provider = catalog.providers.find((p) => p.id === providerID);
    if (!provider) {
      throw new BridgeHttpError(404, 'ProviderNotFoundError', `Provider not found: ${providerID}`);
    }
    return provider;
  }

  async listSkills(directory) {
    const res = await this.rpc.request('skills/list', {
      cwds: directory ? [directory] : [this.defaultDirectory],
    }).catch(() => ({ data: [] }));
    const skills = mapSkillList(res);
    for (const skill of skills) {
      if (skill.path) this.skillPathIndex.set(skill.id, skill.path);
    }
    return skills;
  }

  async readSkillFile(skillID, relativePath = 'SKILL.md', directory) {
    let skillPath = this.skillPathIndex.get(skillID);
    if (!skillPath) {
      await this.listSkills(directory);
      skillPath = this.skillPathIndex.get(skillID);
    }
    if (!skillPath) {
      throw new BridgeHttpError(404, 'SkillNotFoundError', `Skill not found: ${skillID}`);
    }
    const skillDir = path.dirname(skillPath);
    const target = path.resolve(skillDir, relativePath || 'SKILL.md');
    if (target !== skillDir && !target.startsWith(`${skillDir}${path.sep}`)) {
      throw new BridgeHttpError(400, 'InvalidRequestError', 'Invalid skill file path');
    }
    try {
      return await fs.promises.readFile(target, 'utf8');
    } catch {
      throw new BridgeHttpError(404, 'FileNotFoundError', `Skill file not found: ${relativePath}`);
    }
  }

  async listMcpServers() {
    const res = await this.rpc.request('mcpServerStatus/list', {}).catch(() => ({ data: [] }));
    const list = Array.isArray(res?.data) ? res.data : [];
    return list.map(mapMcpServerStatus);
  }

  async connectMcpServer(server) {
    await this.rpc.request('config/value/write', {
      keyPath: `mcp_servers.${server}.enabled`,
      value: true,
      mergeStrategy: 'replace',
    }).catch(() => {});
    await this.rpc.request('config/mcpServer/reload', {}).catch(() => {});
    this.eventBus.publish('mcp.status.changed', { server }, { directory: this.defaultDirectory });
  }

  async disconnectMcpServer(server) {
    await this.rpc.request('config/value/write', {
      keyPath: `mcp_servers.${server}.enabled`,
      value: false,
      mergeStrategy: 'replace',
    }).catch(() => {});
    await this.rpc.request('config/mcpServer/reload', {}).catch(() => {});
    this.eventBus.publish('mcp.status.changed', { server }, { directory: this.defaultDirectory });
  }

  async getConfigEntries(directory) {
    const catalog = await this.getCatalog(directory);
    const cfg = catalog.configRes?.config || {};
    const info = {
      ...(cfg.model ? { model: `${catalog.defaultProviderId}/${cfg.model}` } : {}),
      ...(cfg.model_reasoning_effort ? { model_reasoning_effort: cfg.model_reasoning_effort } : {}),
      ...(cfg.approval_policy ? { approval_policy: cfg.approval_policy } : {}),
      ...(cfg.sandbox_mode ? { sandbox_mode: cfg.sandbox_mode } : {}),
    };
    return [
      {
        type: 'document',
        path: path.join(this.rpc.codexHome || os.homedir(), 'config.toml'),
        info,
      },
    ];
  }

  async updateConfig(body = {}, directory) {
    const writes = [];
    if (typeof body.model === 'string' && body.model.trim()) {
      const slash = body.model.indexOf('/');
      if (slash !== -1) {
        const provider = body.model.slice(0, slash);
        const model = body.model.slice(slash + 1);
        writes.push(['model_provider', provider], ['model', model]);
      } else {
        writes.push(['model', body.model.trim()]);
      }
    }
    for (const key of ['model_reasoning_effort', 'approval_policy', 'sandbox_mode']) {
      if (body[key] !== undefined) writes.push([key, body[key]]);
    }
    for (const [keyPath, value] of writes) {
      await this.rpc.request('config/value/write', {
        keyPath,
        value,
        mergeStrategy: 'replace',
      });
    }
    this.catalogCache = null;
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    this.eventBus.publish('config.updated', {}, { directory: dir });
    this.eventBus.publish('model.updated', {}, { directory: dir });
  }

  listCommands() {
    return BUILTIN_COMMANDS;
  }

  async initVcs(directory) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    await execFileAsync('git', ['init'], { cwd: dir, timeout: 10_000, windowsHide: true });
  }

  async listProjects(directory) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    const now = Date.now();
    return [{
      id: projectIdForDirectory(dir),
      directory: dir,
      canonical: dir,
      worktree: dir,
      vcs: 'git',
      time: { created: now, updated: now, active: now },
      sandboxes: [],
    }];
  }

  getLocation(directory) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    return {
      directory: dir,
      project: {
        id: projectIdForDirectory(dir),
        directory: dir,
        canonical: dir,
        worktree: dir,
        vcs: 'git',
        time: { created: Date.now(), updated: Date.now(), active: Date.now() },
        sandboxes: [],
      },
    };
  }

  async getVcs(directory) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: dir,
        timeout: 3_000,
        windowsHide: true,
      });
      return { branch: { current: stdout.trim() } };
    } catch {
      return { branch: {} };
    }
  }

  async listSessions({ directory, limit = 100, cursor, search, archived, parentID, order } = {}) {
    this.#ensureStateLoaded();
    const catalog = this.catalogCache || await this.getCatalog(directory);
    const normalizedDir = directory ? normalizeDirectory(directory) : undefined;
    const baseQuery = {
      ...(normalizedDir ? { cwd: normalizedDir } : {}),
      ...(search ? { searchTerm: search } : {}),
    };

    let threads = [];
    let nextCursor = null;

    if (archived === true) {
      const res = await this.rpc.request('thread/list', {
        limit,
        archived: true,
        ...(cursor ? { cursor } : {}),
        ...baseQuery,
      });
      threads = (Array.isArray(res?.data) ? res.data : []).map((t) => ({ ...t, archived: true }));
      nextCursor = res?.nextCursor || null;
    } else if (archived === false) {
      const res = await this.rpc.request('thread/list', {
        limit,
        archived: false,
        ...(cursor ? { cursor } : {}),
        ...baseQuery,
      });
      threads = Array.isArray(res?.data) ? res.data : [];
      nextCursor = res?.nextCursor || null;
    } else if (cursor) {
      const res = await this.rpc.request('thread/list', {
        limit,
        cursor,
        ...baseQuery,
      });
      threads = Array.isArray(res?.data) ? res.data : [];
      nextCursor = res?.nextCursor || null;
    } else {
      const fetchLimit = Math.max(limit, 100);
      const [activeRes, archivedRes] = await Promise.all([
        this.rpc.request('thread/list', { limit: fetchLimit, archived: false, ...baseQuery }),
        this.rpc.request('thread/list', { limit: fetchLimit, archived: true, ...baseQuery }).catch(() => ({ data: [] })),
      ]);
      const byId = new Map();
      for (const t of Array.isArray(activeRes?.data) ? activeRes.data : []) {
        if (t?.id) byId.set(t.id, t);
      }
      for (const t of Array.isArray(archivedRes?.data) ? archivedRes.data : []) {
        if (t?.id && !byId.has(t.id)) byId.set(t.id, { ...t, archived: true });
      }
      threads = [...byId.values()];
      nextCursor = activeRes?.nextCursor || null;
    }

    let sessions = threads.map((t) => {
      if (t.cwd) this.threadDirectories.set(t.id, normalizeDirectory(t.cwd));
      return mapThreadToSession(t, {
        sessionID: this.#toSessionId(t.id),
        parentID: t.parentThreadId ? this.#toSessionId(t.parentThreadId) : undefined,
        defaultProviderId: catalog.defaultProviderId,
        defaultModelId: catalog.defaultModel?.id,
        localState: this.sessionPrefs.get(t.id),
      });
    });

    if (parentID !== undefined) {
      if (parentID === null || parentID === '') {
        sessions = sessions.filter((s) => !s.parentID);
      } else {
        const targetExt = this.#toSessionId(this.#toThreadId(parentID));
        sessions = sessions.filter((s) => s.parentID === parentID || s.parentID === targetExt);
      }
    }

    if (order === 'asc') {
      sessions.sort((a, b) => (a.time.updated - b.time.updated) || a.id.localeCompare(b.id));
    } else {
      sessions.sort((a, b) => (b.time.updated - a.time.updated) || a.id.localeCompare(b.id));
    }

    if (sessions.length > limit) {
      sessions = sessions.slice(0, limit);
    }

    return {
      data: sessions,
      cursor: nextCursor ? { next: nextCursor } : {},
    };
  }

  getActiveSessions() {
    const active = {};
    for (const threadId of this.activeTurns.keys()) {
      active[this.#toSessionId(threadId)] = { type: 'running' };
    }
    return active;
  }

  async createSession(body = {}, directory) {
    this.#ensureStateLoaded();
    const catalog = this.catalogCache || await this.getCatalog(directory);
    const cwd = normalizeDirectory(body?.location?.directory || directory) || this.defaultDirectory;
    const modelId = body?.model?.id || catalog.defaultModel?.id;
    const providerId = body?.model?.providerID || catalog.defaultProviderId;
    const requestedId = typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : null;
    const requestedMode = body?.metadata?.permissions?.mode;
    const linkedParentID = this.#extractLinkedParentID(body);
    const { approvalPolicy, sandbox } = this.#resolveCodexPolicies(null, {
      requestedMode,
      parentID: linkedParentID,
      agent: body?.agent,
    });

    this.creatingSessionDepth += 1;
    let res;
    try {
      res = await this.rpc.request('thread/start', {
        cwd,
        ...(modelId ? { model: modelId } : {}),
        ...(providerId ? { modelProvider: providerId } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(sandbox ? { sandbox } : {}),
      });
      if (requestedId && res?.thread?.id) {
        this.#bindSessionAlias(requestedId, res.thread.id);
      }
    } finally {
      this.creatingSessionDepth = Math.max(0, this.creatingSessionDepth - 1);
    }

    const thread = res?.thread;
    if (!thread?.id) throw new BridgeHttpError(500, 'UnknownError', 'Failed to create Codex thread');

    this.loadedThreads.add(thread.id);
    this.threadDirectories.set(thread.id, cwd);
    this.threadAppliedPolicies.set(thread.id, { approvalPolicy, sandbox });
    const prefs = this.#getPrefs(thread.id);
    prefs.directory = cwd;
    if (body?.title) prefs.title = body.title;
    if (body?.agent) prefs.agent = body.agent;
    if (body?.model) prefs.model = body.model;
    if (body?.metadata) prefs.metadata = body.metadata;
    if (typeof body?.parentID === 'string' && body.parentID.trim()) prefs.parentID = body.parentID.trim();
    if (Array.isArray(body?.permissions)) prefs.permissions = body.permissions;
    this.#persistState();

    if (this.deferredThreadStarted.has(thread.id)) {
      this.deferredThreadStarted.delete(thread.id);
      this.#emitSessionCreated(thread);
    }
    if (this.creatingSessionDepth === 0 && this.deferredThreadStarted.size > 0) {
      for (const deferred of this.deferredThreadStarted.values()) {
        this.#emitSessionCreated(deferred);
      }
      this.deferredThreadStarted.clear();
    }

    return mapThreadToSession(thread, {
      sessionID: this.#toSessionId(thread.id),
      parentID: thread.parentThreadId ? this.#toSessionId(thread.parentThreadId) : undefined,
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      localState: prefs,
    });
  }

  async getSession(sessionID) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const catalog = this.catalogCache || await this.getCatalog();
    let res;
    try {
      res = await this.rpc.request('thread/read', { threadId, includeTurns: false });
    } catch (error) {
      throw new BridgeHttpError(404, 'SessionNotFoundError', error.message || 'Session not found');
    }
    const thread = res?.thread;
    if (!thread) throw new BridgeHttpError(404, 'SessionNotFoundError', 'Session not found');
    if (thread.cwd) this.threadDirectories.set(thread.id, normalizeDirectory(thread.cwd));
    return mapThreadToSession(thread, {
      sessionID: this.#toSessionId(thread.id),
      parentID: thread.parentThreadId ? this.#toSessionId(thread.parentThreadId) : undefined,
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      localState: this.sessionPrefs.get(thread.id),
    });
  }

  async updateSession(sessionID, body = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    let dirty = false;
    if (typeof body.title === 'string') {
      prefs.title = body.title;
      dirty = true;
      await this.rpc.request('thread/name/set', { threadId, name: body.title }).catch(() => {});
      this.eventBus.publish('session.renamed', { sessionID: extId, title: body.title }, { directory: this.#dirForSession(threadId) });
    }
    if (body.metadata !== undefined) {
      prefs.metadata = body.metadata;
      dirty = true;
      this.threadConfigDirty.add(threadId);
      this.eventBus.publish('session.metadata.updated', { sessionID: extId, metadata: body.metadata }, { directory: this.#dirForSession(threadId) });
      this.#flushResolvedPermissions();
    }
    if (body.permissions !== undefined) {
      prefs.permissions = body.permissions;
      dirty = true;
      this.eventBus.publish('session.permissions', { sessionID: extId, permissions: body.permissions }, { directory: this.#dirForSession(threadId) });
      this.#flushResolvedPermissions();
    }
    if (dirty) this.#persistState();
    if (typeof body.archived === 'boolean') {
      await this.archiveSession(sessionID, body.archived);
    }
  }

  async deleteSession(sessionID) {
    const threadId = this.#toThreadId(sessionID);
    await this.rpc.request('thread/delete', { threadId });
    this.#cleanupThreadState(threadId);
  }

  async archiveSession(sessionID, archived) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    if (archived) {
      await this.rpc.request('thread/archive', { threadId });
      prefs.archived = Date.now();
      this.#persistState();
      this.eventBus.publish('session.archived', { sessionID: extId }, { directory: this.#dirForSession(threadId) });
    } else {
      await this.rpc.request('thread/unarchive', { threadId });
      delete prefs.archived;
      this.#persistState();
      this.eventBus.publish('session.unarchived', { sessionID: extId }, { directory: this.#dirForSession(threadId) });
    }
  }

  viewSession(sessionID, idle) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    prefs.viewed = idle;
    this.#persistState();
    this.eventBus.publish('session.viewed', { sessionID: extId, idle }, { directory: this.#dirForSession(threadId) });
  }

  switchSessionModel(sessionID, model) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    const previous = prefs.model;
    prefs.model = model;
    if (model?.providerID !== previous?.providerID) {
      this.threadConfigDirty.add(threadId);
    }
    this.#persistState();
    this.eventBus.publish('session.model.selected', {
      sessionID: extId,
      model,
      ...(previous ? { previous } : {}),
    }, { directory: this.#dirForSession(threadId) });
  }

  switchSessionAgent(sessionID, agent) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    const previous = prefs.agent;
    prefs.agent = agent;
    this.threadConfigDirty.add(threadId);
    this.#persistState();
    this.eventBus.publish('session.agent.selected', {
      sessionID: extId,
      agent,
      ...(previous ? { previous } : {}),
    }, { directory: this.#dirForSession(threadId) });
  }

  async getSessionMessages(sessionID, { limit, order, cursor, type } = {}) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const catalog = this.catalogCache || await this.getCatalog();
    let res;
    try {
      res = await this.rpc.request('thread/read', { threadId, includeTurns: true });
    } catch (error) {
      throw new BridgeHttpError(404, 'SessionNotFoundError', error.message || 'Session not found');
    }
    const thread = res?.thread;
    if (!thread) throw new BridgeHttpError(404, 'SessionNotFoundError', 'Session not found');
    const prefs = this.sessionPrefs.get(threadId) || {};
    let messages = mapTurnsToMessages(thread, {
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      agent: prefs.agent || 'build',
      syntheticMessages: this.syntheticHistory.get(threadId) || [],
      userMetadataById: this.userMetadataById,
    });

    if (type) {
      const types = new Set(Array.isArray(type) ? type : String(type).split(',').map((t) => t.trim()).filter(Boolean));
      if (types.size > 0) messages = messages.filter((m) => types.has(m.type));
    }

    let decoded = null;
    if (cursor) {
      try {
        decoded = decodeMessageCursor(cursor);
      } catch {
        throw new BridgeHttpError(400, 'InvalidCursorError', 'Invalid cursor');
      }
    }

    const effectiveOrder = decoded?.order || order || 'desc';
    if (effectiveOrder === 'desc') {
      messages = [...messages].reverse();
    }

    let hasPrevious = false;
    let hasNext = false;
    if (decoded?.id) {
      const idx = messages.findIndex((m) => m.id === decoded.id);
      if (idx === -1) {
        return { data: [], cursor: {} };
      }
      if (decoded.direction === 'previous') {
        hasNext = idx < messages.length;
        messages = messages.slice(0, idx);
      } else {
        hasPrevious = idx >= 0;
        messages = messages.slice(idx + 1);
      }
    }

    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0 && messages.length > limit) {
      if (decoded?.direction === 'previous') {
        hasPrevious = true;
        messages = messages.slice(-limit);
      } else {
        hasNext = true;
        messages = messages.slice(0, limit);
      }
    }

    const cursorObj = {};
    if (hasPrevious && messages[0]?.id) {
      cursorObj.previous = encodeMessageCursor(messages[0].id, effectiveOrder, 'previous');
    }
    if (hasNext && messages[messages.length - 1]?.id) {
      cursorObj.next = encodeMessageCursor(messages[messages.length - 1].id, effectiveOrder, 'next');
    }

    return { data: messages, cursor: cursorObj };
  }

  async getSessionContext(sessionID) {
    const { data } = await this.getSessionMessages(sessionID, { order: 'asc' });
    return data;
  }

  async getSessionMessage(sessionID, messageID) {
    const { data } = await this.getSessionMessages(sessionID, { order: 'asc' });
    const found = data.find((m) => m.id === messageID);
    if (!found) throw new BridgeHttpError(404, 'MessageNotFoundError', `Message ${messageID} not found`);
    return found;
  }

  async addSynthetic(sessionID, body = {}, directory) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const dir = this.#dirForSession(threadId, directory);
    const id = body.id || `syn_${Date.now()}`;
    const entry = {
      id,
      type: 'synthetic',
      time: { created: Date.now() },
      text: body.text || '',
      ...(body.description ? { description: body.description } : {}),
      ...(body.metadata ? { metadata: body.metadata } : {}),
    };
    const pending = this.pendingSynthetic.get(threadId) || [];
    pending.push(entry);
    this.pendingSynthetic.set(threadId, pending);

    const history = this.syntheticHistory.get(threadId) || [];
    history.push(entry);
    this.syntheticHistory.set(threadId, history);
    this.#persistState();

    this.eventBus.publish('session.synthetic', {
      sessionID: extId,
      text: entry.text,
      description: entry.description,
      metadata: entry.metadata,
    }, { directory: dir });

    if (body.resume === true && entry.text) {
      await this.#ensureThreadLoaded(threadId, dir);
      const queued = this.pendingSynthetic.get(threadId) || [];
      this.pendingSynthetic.delete(threadId);
      const input = queued.filter((s) => s.text).map((s) => ({ type: 'text', text: s.text }));
      if (input.length > 0) {
        const prefs = this.sessionPrefs.get(threadId) || {};
        const { approvalPolicy, sandboxPolicy } = this.#resolveCodexPolicies(threadId);
        const active = this.activeTurns.get(threadId);
        if (active && body.delivery === 'steer') {
          await this.rpc.request('turn/steer', {
            threadId,
            expectedTurnId: active.turnId,
            input,
          });
        } else {
          await this.rpc.request('turn/start', {
            threadId,
            input,
            cwd: dir,
            ...(prefs.model?.id ? { model: prefs.model.id } : {}),
            ...(prefs.model?.variant ? { effort: prefs.model.variant } : {}),
            ...(approvalPolicy ? { approvalPolicy } : {}),
            ...(sandboxPolicy ? { sandboxPolicy } : {}),
          });
        }
      }
    }

    return {
      id,
      sessionID: extId,
      time: { created: entry.time.created },
      type: 'synthetic',
      delivery: body.delivery || 'queue',
      payload: {
        text: entry.text,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      },
    };
  }

  async #ensureThreadLoaded(threadId, directory) {
    const devInstructions = this.#buildDeveloperInstructions(threadId);
    const { approvalPolicy, sandbox } = this.#resolveCodexPolicies(threadId);
    const prefs = this.sessionPrefs.get(threadId);
    const applied = this.threadAppliedPolicies.get(threadId);
    const policyChanged = !applied
      || applied.approvalPolicy !== approvalPolicy
      || applied.sandbox !== sandbox;

    if (this.loadedThreads.has(threadId)) {
      if (this.threadConfigDirty.has(threadId) || policyChanged) {
        this.threadConfigDirty.delete(threadId);
        await this.rpc.request('thread/resume', {
          threadId,
          ...(directory ? { cwd: normalizeDirectory(directory) } : {}),
          excludeTurns: true,
          ...(prefs?.model?.id ? { model: prefs.model.id } : {}),
          ...(prefs?.model?.providerID ? { modelProvider: prefs.model.providerID } : {}),
          ...(devInstructions ? { developerInstructions: devInstructions } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}),
          ...(sandbox ? { sandbox } : {}),
        }).catch(() => {});
        this.threadAppliedPolicies.set(threadId, { approvalPolicy, sandbox });
      }
      return;
    }
    this.threadConfigDirty.delete(threadId);
    await this.rpc.request('thread/resume', {
      threadId,
      ...(directory ? { cwd: normalizeDirectory(directory) } : {}),
      excludeTurns: true,
      ...(prefs?.model?.id ? { model: prefs.model.id } : {}),
      ...(prefs?.model?.providerID ? { modelProvider: prefs.model.providerID } : {}),
      ...(devInstructions ? { developerInstructions: devInstructions } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(sandbox ? { sandbox } : {}),
    });
    this.loadedThreads.add(threadId);
    this.threadAppliedPolicies.set(threadId, { approvalPolicy, sandbox });
  }

  async sendPrompt(sessionID, body = {}, directory) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const dir = this.#dirForSession(threadId, directory);
    await this.#ensureThreadLoaded(threadId, dir);

    const prefs = this.sessionPrefs.get(threadId) || {};
    const pending = this.pendingSynthetic.get(threadId) || [];
    this.pendingSynthetic.delete(threadId);

    const input = [];
    for (const syn of pending) {
      if (syn.text) input.push({ type: 'text', text: syn.text });
    }
    if (typeof body.text === 'string' && body.text.length > 0) {
      input.push({ type: 'text', text: body.text });
    }
    input.push(...mapPromptFilesToCodexInputs(body.files));

    const inboxSkills = [];
    if (Array.isArray(body.skills) && body.skills.length > 0) {
      const available = await this.listSkills(dir);
      const byId = new Map(available.map((s) => [s.id, s]));
      for (const ref of body.skills) {
        const id = ref?.id;
        const skill = id ? byId.get(id) : undefined;
        if (!skill || !skill.path) {
          this.pendingSynthetic.set(threadId, pending);
          throw new BridgeHttpError(400, 'InvalidRequestError', `Skill not found: ${id || ''}`);
        }
        input.push({ type: 'skill', name: skill.name, path: skill.path });
        inboxSkills.push({ id: skill.id, name: skill.name });
      }
    }

    if (input.length === 0) {
      this.pendingSynthetic.set(threadId, pending);
      throw new BridgeHttpError(400, 'InvalidRequestError', 'Prompt cannot be empty');
    }

    const messageId = body.id || `msg_${Date.now()}`;
    if (body.metadata && typeof body.metadata === 'object') {
      this.userMetadataById.set(messageId, body.metadata);
      let threadMap = this.userMetadataByThread.get(threadId);
      if (!threadMap) {
        threadMap = new Map();
        this.userMetadataByThread.set(threadId, threadMap);
      }
      threadMap.set(messageId, body.metadata);
      this.#persistState();
    }
    const delivery = body.delivery || 'queue';
    const { approvalPolicy, sandbox, sandboxPolicy } = this.#resolveCodexPolicies(threadId);
    const inboxFiles = mapPromptFilesToInboxFiles(body.files);
    const active = this.activeTurns.get(threadId);

    this.eventBus.publish('session.inbox.enqueued', {
      sessionID: extId,
      inboxID: messageId,
      item: {
        type: 'user',
        delivery,
        payload: {
          text: body.text || '',
          files: inboxFiles,
          ...(inboxSkills.length > 0 ? { skills: inboxSkills } : {}),
          ...(body.metadata ? { metadata: body.metadata } : {}),
        },
      },
    }, { directory: dir });

    try {
      if (active && body.delivery === 'steer') {
        await this.rpc.request('turn/steer', {
          threadId,
          expectedTurnId: active.turnId,
          input,
        });
      } else {
        await this.rpc.request('turn/start', {
          threadId,
          input,
          cwd: dir,
          ...(prefs.model?.id ? { model: prefs.model.id } : {}),
          ...(prefs.model?.variant ? { effort: prefs.model.variant } : {}),
          ...(body.id ? { clientUserMessageId: body.id } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}),
          ...(sandboxPolicy ? { sandboxPolicy } : {}),
        });
        this.threadAppliedPolicies.set(threadId, { approvalPolicy, sandbox });
      }
    } catch (error) {
      if (pending.length > 0) {
        const currentPending = this.pendingSynthetic.get(threadId) || [];
        this.pendingSynthetic.set(threadId, [...pending, ...currentPending]);
      }
      this.eventBus.publish('session.inbox.cancelled', {
        sessionID: extId,
        inboxID: messageId,
      }, { directory: dir });
      throw error;
    }

    this.eventBus.publish('session.inbox.delivered', { sessionID: extId, inboxID: messageId }, { directory: dir });

    return {
      id: messageId,
      sessionID: extId,
      time: { created: Date.now() },
      type: 'user',
      delivery,
      payload: { text: body.text || '' },
    };
  }

  async interruptSession(sessionID) {
    const threadId = this.#toThreadId(sessionID);
    const active = this.activeTurns.get(threadId);
    if (!active) return { interrupted: false };
    await this.rpc.request('turn/interrupt', {
      threadId,
      turnId: active.turnId,
    });
    return { interrupted: true };
  }

  getSessionDiff(sessionID) {
    const threadId = this.#toThreadId(sessionID);
    return this.sessionPrefs.get(threadId)?.lastDiffs || [];
  }

  async compactSession(sessionID, { id } = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    await this.#ensureThreadLoaded(threadId);
    this.eventBus.publish('session.compaction.started', {
      sessionID: extId,
      inputID: id,
      reason: 'manual',
    }, { directory: this.#dirForSession(threadId) });
    await this.rpc.request('thread/compact/start', { threadId });
    return {
      id: id || `cmp_${Date.now()}`,
      sessionID: extId,
      time: { created: Date.now() },
      type: 'compaction',
      delivery: 'queue',
      payload: {},
    };
  }

  async forkSession(sessionID, { before, id: requestedId } = {}) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const extParentId = this.#toSessionId(threadId);
    const catalog = this.catalogCache || await this.getCatalog();
    const parentPrefs = this.sessionPrefs.get(threadId) || {};
    const dir = this.#dirForSession(threadId);
    const { approvalPolicy, sandbox } = this.#resolveCodexPolicies(threadId);
    const devInstructions = this.#buildDeveloperInstructions(threadId);

    let lastTurnId;
    if (before) {
      const readRes = await this.rpc.request('thread/read', { threadId, includeTurns: true }).catch(() => null);
      if (readRes?.thread) lastTurnId = resolveLastTurnIdBeforeMessage(readRes.thread, before);
    }

    this.creatingSessionDepth += 1;
    let res;
    try {
      res = await this.rpc.request('thread/fork', {
        threadId,
        cwd: dir,
        ...(lastTurnId ? { lastTurnId } : {}),
        ...(parentPrefs.model?.id ? { model: parentPrefs.model.id } : {}),
        ...(parentPrefs.model?.providerID ? { modelProvider: parentPrefs.model.providerID } : {}),
        ...(devInstructions ? { developerInstructions: devInstructions } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(sandbox ? { sandbox } : {}),
      });
      if (typeof requestedId === 'string' && requestedId.trim() && res?.thread?.id) {
        this.#bindSessionAlias(requestedId.trim(), res.thread.id);
      }
    } finally {
      this.creatingSessionDepth = Math.max(0, this.creatingSessionDepth - 1);
    }

    const thread = res?.thread;
    if (!thread?.id) throw new BridgeHttpError(500, 'UnknownError', 'Failed to fork thread');
    const extChildId = this.#toSessionId(thread.id);
    this.loadedThreads.add(thread.id);
    this.threadDirectories.set(thread.id, dir);
    this.threadAppliedPolicies.set(thread.id, { approvalPolicy, sandbox });

    const childPrefs = this.#getPrefs(thread.id);
    childPrefs.directory = dir;
    childPrefs.parentID = extParentId;
    if (parentPrefs.agent) childPrefs.agent = parentPrefs.agent;
    if (parentPrefs.model) childPrefs.model = { ...parentPrefs.model };
    if (parentPrefs.metadata !== undefined) {
      childPrefs.metadata = JSON.parse(JSON.stringify(parentPrefs.metadata));
    }
    if (Array.isArray(parentPrefs.permissions)) {
      childPrefs.permissions = [...parentPrefs.permissions];
    }
    const parentInstructions = this.sessionInstructions.get(threadId);
    if (parentInstructions && parentInstructions.size > 0) {
      this.sessionInstructions.set(thread.id, new Map(parentInstructions.entries()));
    }
    this.#persistState();

    if (this.deferredThreadStarted.has(thread.id)) {
      this.deferredThreadStarted.delete(thread.id);
      this.#emitSessionCreated(thread);
    }
    if (this.creatingSessionDepth === 0 && this.deferredThreadStarted.size > 0) {
      for (const deferred of this.deferredThreadStarted.values()) {
        this.#emitSessionCreated(deferred);
      }
      this.deferredThreadStarted.clear();
    }

    this.eventBus.publish('session.forked', {
      sessionID: extChildId,
      parentID: extParentId,
      ...(before ? { boundary: { type: 'before', messageID: before } } : {}),
    }, { directory: dir });
    return mapThreadToSession(thread, {
      sessionID: extChildId,
      parentID: extParentId,
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      localState: childPrefs,
    });
  }

  stageRevert(sessionID, { messageID, files } = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    const revert = files === false
      ? { messageID, partID: CONVERSATION_REVERT_MARKER }
      : { messageID };
    prefs.revert = revert;
    this.#persistState();
    this.eventBus.publish('session.revert.staged', { sessionID: extId, revert }, { directory: this.#dirForSession(threadId) });
    return revert;
  }

  conversationOnlyRevert(sessionID, { messageID, clear } = {}) {
    if (clear === true) {
      this.clearRevert(sessionID);
      return null;
    }
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    if (prefs.revert && prefs.revert.partID !== CONVERSATION_REVERT_MARKER) {
      throw new BridgeHttpError(409, 'ConflictError', 'A file rewind is already staged', {
        code: 'openchamber:staged-file-revert',
      });
    }
    const revert = { messageID, partID: CONVERSATION_REVERT_MARKER };
    prefs.revert = revert;
    this.#persistState();
    this.eventBus.publish('session.revert.staged', { sessionID: extId, revert }, { directory: this.#dirForSession(threadId) });
    return revert;
  }

  clearRevert(sessionID) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    delete prefs.revert;
    this.#persistState();
    this.eventBus.publish('session.revert.cleared', { sessionID: extId }, { directory: this.#dirForSession(threadId) });
  }

  async commitRevert(sessionID) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const prefs = this.#getPrefs(threadId);
    const staged = prefs.revert;
    if (!staged?.messageID) return;
    const readRes = await this.rpc.request('thread/read', { threadId, includeTurns: true }).catch(() => null);
    const beforeTurnId = readRes?.thread ? resolveTurnIdForMessage(readRes.thread, staged.messageID) : undefined;
    await this.#ensureThreadLoaded(threadId);
    if (beforeTurnId) {
      await this.rpc.request('thread/revert', { threadId, beforeTurnId });
    }
    delete prefs.revert;
    this.#persistState();
    this.eventBus.publish('session.revert.committed', {
      sessionID: extId,
      to: staged.messageID,
    }, { directory: this.#dirForSession(threadId) });
  }

  moveSession(sessionID, { directory } = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    this.threadDirectories.set(threadId, dir);
    const prefs = this.#getPrefs(threadId);
    prefs.directory = dir;
    this.#persistState();
    this.eventBus.publish('session.moved', {
      sessionID: extId,
      projectID: projectIdForDirectory(dir),
      location: { directory: dir },
    }, { directory: dir });
  }

  async runSessionShell(sessionID, { id, command } = {}, directory) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const dir = this.#dirForSession(threadId, directory);
    await this.#ensureThreadLoaded(threadId, dir);
    const shellID = id || `sh_${Date.now()}`;
    this.eventBus.publish('session.shell.started', {
      sessionID: extId,
      shell: { id: shellID, command, status: 'running' },
    }, { directory: dir });

    let exit = 0;
    let output = '';
    try {
      const res = await this.rpc.request('thread/shellCommand', { threadId, command });
      if (typeof res?.exitCode === 'number') exit = res.exitCode;
      output = `${res?.stdout || ''}${res?.stderr || ''}`;
    } catch {
      const execArgs = process.platform === 'win32'
        ? ['cmd.exe', '/d', '/s', '/c', command]
        : ['/bin/sh', '-c', command];
      const res = await this.rpc.request('command/exec', { command: execArgs, cwd: dir }).catch((err) => ({
        exitCode: 1,
        stderr: err.message,
        stdout: '',
      }));
      exit = typeof res?.exitCode === 'number' ? res.exitCode : 0;
      output = `${res?.stdout || ''}${res?.stderr || ''}`;
    }

    this.eventBus.publish('session.shell.ended', {
      sessionID: extId,
      shell: { id: shellID, command, status: 'exited', exit },
      output: { output, cursor: output.length, size: output.length, truncated: false },
    }, { directory: dir });
  }

  async runSessionCommand(sessionID, { name, text, files } = {}, directory) {
    const threadId = this.#toThreadId(sessionID);
    const dir = this.#dirForSession(threadId, directory);
    if (name === 'compact') {
      await this.compactSession(sessionID);
      return;
    }
    if (name === 'review') {
      await this.#ensureThreadLoaded(threadId, dir);
      const instructions = typeof text === 'string' ? text.trim() : '';
      await this.rpc.request('review/start', {
        threadId,
        target: instructions ? { type: 'custom', instructions } : { type: 'uncommittedChanges' },
        delivery: 'inline',
      });
      return;
    }
    const promptText = `/${name}${text ? ` ${text}` : ''}`;
    await this.sendPrompt(sessionID, { text: promptText, files }, dir);
  }

  putSessionInstruction(sessionID, key, value) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    let map = this.sessionInstructions.get(threadId);
    if (!map) {
      map = new Map();
      this.sessionInstructions.set(threadId, map);
    }
    map.set(key, String(value ?? ''));
    this.threadConfigDirty.add(threadId);
    this.#persistState();
  }

  deleteSessionInstruction(sessionID, key) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    if (this.sessionInstructions.get(threadId)?.delete(key)) {
      this.threadConfigDirty.add(threadId);
      this.#persistState();
    }
  }

  listSessionInstructions(sessionID) {
    this.#ensureStateLoaded();
    const threadId = this.#toThreadId(sessionID);
    const map = this.sessionInstructions.get(threadId);
    if (!map) return [];
    return [...map.entries()].map(([key, value]) => ({ key, value }));
  }

  getSessionStats() {
    return {
      range: { from: 0, to: Date.now() },
      sessions: 0,
      subagents: 0,
      prompts: 0,
      steps: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      tools: { mode: 'none' },
      activeDays: 0,
      streak: 0,
      activity: [],
      models: [],
    };
  }

  listSessionPermissions(sessionID) {
    const extId = this.#toSessionId(this.#toThreadId(sessionID));
    return [...this.pendingPermissions.values()]
      .filter((p) => p.permission.sessionID === extId || p.permission.sessionID === sessionID)
      .map((p) => p.permission);
  }

  listSessionForms(sessionID) {
    const extId = this.#toSessionId(this.#toThreadId(sessionID));
    return [...this.pendingForms.values()]
      .filter((f) => f.form.sessionID === extId || f.form.sessionID === sessionID)
      .map((f) => f.form);
  }

  async generateText({ prompt, model, directory, timeoutMs = 45_000 } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new BridgeHttpError(400, 'InvalidRequestError', 'Prompt is required');
    }
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    const startRes = await this.rpc.request('thread/start', {
      cwd: dir,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ...(model?.id ? { model: model.id } : {}),
      ...(model?.providerID ? { modelProvider: model.providerID } : {}),
    });
    const threadId = startRes?.thread?.id;
    if (!threadId) throw new BridgeHttpError(500, 'UnknownError', 'Failed to start ephemeral generation thread');

    this.ephemeralThreads.add(threadId);
    try {
      const text = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.ephemeralWaiters.delete(threadId);
          reject(new BridgeHttpError(504, 'UnknownError', 'Ephemeral generation timed out'));
        }, timeoutMs);
        this.ephemeralWaiters.set(threadId, { chunks: [], finalText: undefined, resolve, reject, timer });

        this.rpc.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: prompt }],
          effort: model?.variant || 'low',
          sandboxPolicy: { type: 'readOnly' },
        }).catch((err) => {
          clearTimeout(timer);
          this.ephemeralWaiters.delete(threadId);
          reject(err);
        });
      });
      return { text };
    } finally {
      this.ephemeralThreads.delete(threadId);
      this.ephemeralWaiters.delete(threadId);
    }
  }

  listPermissions() {
    return [...this.pendingPermissions.values()].map((p) => p.permission);
  }

  getPermission(sessionID, requestID) {
    const extId = this.#toSessionId(this.#toThreadId(sessionID));
    const entry = this.pendingPermissions.get(requestID);
    if (!entry || (entry.permission.sessionID !== extId && entry.permission.sessionID !== sessionID)) {
      throw new BridgeHttpError(404, 'PermissionNotFoundError', `Permission ${requestID} not found`);
    }
    return entry.permission;
  }

  replyPermission(sessionID, requestID, body = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const entry = this.pendingPermissions.get(requestID);
    if (!entry || (entry.permission.sessionID !== extId && entry.permission.sessionID !== sessionID)) {
      throw new BridgeHttpError(404, 'PermissionNotFoundError', `Permission ${requestID} not found`);
    }
    this.pendingPermissions.delete(requestID);
    const payload = mapPermissionReplyToCodex(entry, body.decision || 'once');
    this.rpc.respond(entry.rpcId, payload);
    this.eventBus.publish('permission.replied', {
      sessionID: extId,
      requestID,
    }, { directory: this.#dirForSession(threadId) });
  }

  listForms() {
    return [...this.pendingForms.values()].map((f) => f.form);
  }

  getForm(sessionID, formID) {
    const extId = this.#toSessionId(this.#toThreadId(sessionID));
    const entry = this.pendingForms.get(formID);
    if (!entry || (entry.form.sessionID !== extId && entry.form.sessionID !== sessionID)) {
      throw new BridgeHttpError(404, 'FormNotFoundError', `Form ${formID} not found`);
    }
    return { ...entry.form, state: { status: 'pending' } };
  }

  async writeTempFile(filePath, buffer, directory) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new BridgeHttpError(400, 'InvalidRequestError', 'path is required');
    }
    const baseDir = normalizeDirectory(directory) || this.defaultDirectory;
    const resolved = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(baseDir, filePath);
    await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
    await fs.promises.writeFile(resolved, buffer);
    return { path: resolved };
  }

  replyForm(sessionID, formID, body = {}) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const entry = this.pendingForms.get(formID);
    if (!entry || (entry.form.sessionID !== extId && entry.form.sessionID !== sessionID)) {
      throw new BridgeHttpError(404, 'FormNotFoundError', `Form ${formID} not found`);
    }
    this.pendingForms.delete(formID);
    this.rpc.respond(entry.rpcId, mapFormAnswerToCodex(body.answer));
    this.eventBus.publish('form.replied', {
      sessionID: extId,
      id: formID,
    }, { directory: this.#dirForSession(threadId) });
  }

  cancelForm(sessionID, formID) {
    const threadId = this.#toThreadId(sessionID);
    const extId = this.#toSessionId(threadId);
    const entry = this.pendingForms.get(formID);
    if (!entry || (entry.form.sessionID !== extId && entry.form.sessionID !== sessionID)) {
      throw new BridgeHttpError(404, 'FormNotFoundError', `Form ${formID} not found`);
    }
    this.pendingForms.delete(formID);
    this.rpc.respond(entry.rpcId, { answers: {} });
    this.eventBus.publish('form.cancelled', {
      sessionID: extId,
      id: formID,
    }, { directory: this.#dirForSession(threadId) });
  }

  async findFiles(query, directory) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    const res = await this.rpc.request('fuzzyFileSearch', {
      query: query || '',
      roots: [dir],
    }).catch(() => ({ files: [] }));
    const files = Array.isArray(res?.files) ? res.files : [];
    return files.map((f) => ({ path: f.path || f }));
  }
}
