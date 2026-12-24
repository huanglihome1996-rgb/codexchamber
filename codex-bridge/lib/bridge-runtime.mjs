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
  mapApprovalToPermission,
  mapCodexTokenUsage,
  mapFormAnswerToCodex,
  mapMcpServerStatus,
  mapModels,
  mapPermissionReplyToCodex,
  mapPromptFilesToCodexInputs,
  mapProviders,
  mapSkillList,
  mapThreadToSession,
  mapToolItem,
  mapTurnsToMessages,
  mapUserInputToForm,
  normalizeDirectory,
  projectIdForDirectory,
  resolveDefaultModel,
  resolveLastTurnIdBeforeMessage,
  resolveTurnIdForMessage,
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

export class CodexBridgeRuntime {
  constructor({ rpc, eventBus, defaultDirectory = process.cwd() }) {
    this.rpc = rpc;
    this.eventBus = eventBus;
    this.defaultDirectory = normalizeDirectory(defaultDirectory) || process.cwd();

    this.loadedThreads = new Set();
    this.threadDirectories = new Map();
    this.sessionPrefs = new Map();
    this.pendingSynthetic = new Map();
    this.syntheticHistory = new Map();
    this.activeTurns = new Map();
    this.pendingPermissions = new Map();
    this.pendingForms = new Map();
    this.ephemeralThreads = new Set();
    this.ephemeralWaiters = new Map();
    this.sessionInstructions = new Map();
    this.skillPathIndex = new Map();
    this.catalogCache = null;

    this.#bindRpcEvents();
  }

  #getPrefs(sessionID) {
    let prefs = this.sessionPrefs.get(sessionID);
    if (!prefs) {
      prefs = {};
      this.sessionPrefs.set(sessionID, prefs);
    }
    return prefs;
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

  #handleServerRequest(rpcId, method, params) {
    if (
      method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval'
      || method === 'item/permissions/requestApproval'
    ) {
      const mapped = mapApprovalToPermission(rpcId, method, params);
      this.pendingPermissions.set(mapped.requestID, mapped);
      const directory = this.#dirForSession(params.threadId);
      this.eventBus.publish('permission.asked', mapped.permission, { directory });
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      const mapped = mapUserInputToForm(rpcId, params);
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
        const session = mapThreadToSession(thread, {
          defaultProviderId: this.catalogCache?.defaultProviderId,
          defaultModelId: this.catalogCache?.defaultModel?.id,
          localState: this.sessionPrefs.get(thread.id),
        });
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
        }, { directory: dir });
        return;
      }
      case 'thread/name/updated': {
        const prefs = this.#getPrefs(params.threadId);
        if (params.threadName) prefs.title = params.threadName;
        this.eventBus.publish('session.renamed', {
          sessionID: params.threadId,
          title: params.threadName || '',
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/archived': {
        const prefs = this.#getPrefs(params.threadId);
        prefs.archived = Date.now();
        this.eventBus.publish('session.archived', { sessionID: params.threadId }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/unarchived': {
        const prefs = this.#getPrefs(params.threadId);
        delete prefs.archived;
        this.eventBus.publish('session.unarchived', { sessionID: params.threadId }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/deleted': {
        this.loadedThreads.delete(params.threadId);
        this.eventBus.publish('session.deleted', { sessionID: params.threadId }, { directory: this.#dirForSession(params.threadId) });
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
          sessionID: params.threadId,
          reason: 'manual',
          text: 'Conversation compacted.',
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'thread/reverted': {
        const prefs = this.#getPrefs(params.threadId);
        if (prefs.revert) {
          delete prefs.revert;
          this.eventBus.publish('session.revert.cleared', { sessionID: params.threadId }, { directory: this.#dirForSession(params.threadId) });
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const tokens = mapCodexTokenUsage(params.tokenUsage);
        const prefs = this.#getPrefs(params.threadId);
        prefs.tokens = tokens;
        this.eventBus.publish('session.usage.updated', {
          sessionID: params.threadId,
          cost: 0,
          tokens,
        }, { directory: this.#dirForSession(params.threadId) });
        return;
      }
      case 'turn/diff/updated': {
        const prefs = this.#getPrefs(params.threadId);
        prefs.lastDiffs = Array.isArray(params.diff) ? params.diff : [];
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

        this.eventBus.publish('session.execution.started', { sessionID: threadId }, { directory: dir });
        this.eventBus.publish('session.step.started', {
          sessionID: threadId,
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

        if (item.type === 'agentMessage') {
          const ordinal = turnState.textOrdinal++;
          turnState.items.set(item.id, { kind: 'text', ordinal, text: '' });
          this.eventBus.publish('session.text.started', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        } else if (item.type === 'reasoning') {
          const ordinal = turnState.reasoningOrdinal++;
          turnState.items.set(item.id, { kind: 'reasoning', ordinal, text: '' });
          this.eventBus.publish('session.reasoning.started', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        } else if (item.type !== 'userMessage') {
          const mapped = mapToolItem(item, { created: Date.now() });
          turnState.items.set(item.id, { kind: 'tool', name: mapped.name, output: '' });
          this.eventBus.publish('session.tool.input.started', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            id: item.id,
            name: mapped.name,
          }, { directory: dir });
          this.eventBus.publish('session.tool.called', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            id: item.id,
            name: mapped.name,
            input: mapped.state.input || {},
            executed: true,
          }, { directory: dir });
        }
        return;
      }
      case 'item/agentMessage/delta': {
        const turnState = this.activeTurns.get(params.threadId);
        if (!turnState) return;
        const dir = this.#dirForSession(params.threadId);
        if (!turnState.firstTokenEmitted) {
          turnState.firstTokenEmitted = true;
          this.eventBus.publish('session.step.first-token', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
          }, { directory: dir });
        }
        let itemState = turnState.items.get(params.itemId);
        if (!itemState) {
          const ordinal = turnState.textOrdinal++;
          itemState = { kind: 'text', ordinal, text: '' };
          turnState.items.set(params.itemId, itemState);
          this.eventBus.publish('session.text.started', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        }
        const delta = params.delta || '';
        itemState.text += delta;
        this.eventBus.publish('session.text.delta', {
          sessionID: params.threadId,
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
        if (!turnState.firstTokenEmitted) {
          turnState.firstTokenEmitted = true;
          this.eventBus.publish('session.step.first-token', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
          }, { directory: dir });
        }
        let itemState = turnState.items.get(params.itemId);
        if (!itemState) {
          const ordinal = turnState.reasoningOrdinal++;
          itemState = { kind: 'reasoning', ordinal, text: '' };
          turnState.items.set(params.itemId, itemState);
          this.eventBus.publish('session.reasoning.started', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal,
          }, { directory: dir });
        }
        const delta = params.delta || '';
        itemState.text += delta;
        this.eventBus.publish('session.reasoning.delta', {
          sessionID: params.threadId,
          assistantMessageID: turnState.assistantMessageID,
          ordinal: itemState.ordinal,
          delta,
        }, { directory: dir });
        return;
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const turnState = this.activeTurns.get(params.threadId);
        if (!turnState) return;
        const itemState = turnState.items.get(params.itemId);
        if (itemState) {
          itemState.output = `${itemState.output || ''}${params.delta || ''}`;
          this.eventBus.publish('session.tool.progress', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            id: params.itemId,
            metadata: { output: itemState.output },
          }, { directory: this.#dirForSession(params.threadId) });
        }
        return;
      }
      case 'item/completed': {
        const turnState = this.activeTurns.get(params.threadId);
        const item = params.item;
        if (!turnState || !item?.id) return;
        const dir = this.#dirForSession(params.threadId);
        const itemState = turnState.items.get(item.id);

        if (item.type === 'agentMessage' && itemState) {
          this.eventBus.publish('session.text.ended', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal: itemState.ordinal,
            text: item.text ?? itemState.text,
          }, { directory: dir });
        } else if (item.type === 'reasoning' && itemState) {
          const fullText = [
            ...(Array.isArray(item.summary) ? item.summary : []),
            ...(Array.isArray(item.content) ? item.content : []),
          ].filter(Boolean).join('\n') || itemState.text;
          this.eventBus.publish('session.reasoning.ended', {
            sessionID: params.threadId,
            assistantMessageID: turnState.assistantMessageID,
            ordinal: itemState.ordinal,
            text: fullText,
          }, { directory: dir });
        } else if (item.type !== 'userMessage') {
          const mapped = mapToolItem(item, { created: turnState.startedAt, completed: Date.now() });
          if (mapped.state.status === 'error') {
            this.eventBus.publish('session.tool.failed', {
              sessionID: params.threadId,
              assistantMessageID: turnState.assistantMessageID,
              id: item.id,
              error: mapped.state.error,
              content: mapped.state.content,
              metadata: mapped.state.metadata,
              executed: true,
            }, { directory: dir });
          } else {
            this.eventBus.publish('session.tool.success', {
              sessionID: params.threadId,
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
        const dir = this.#dirForSession(params.threadId);
        const turn = params.turn || {};
        const status = turn.status;
        const prefs = this.sessionPrefs.get(params.threadId);
        const tokens = prefs?.tokens;

        if (turnState) {
          if (status === 'failed') {
            this.eventBus.publish('session.step.failed', {
              sessionID: params.threadId,
              assistantMessageID: turnState.assistantMessageID,
              finish: 'error',
              error: { type: 'provider', message: turn.error?.message || 'Turn failed' },
              cost: 0,
              ...(tokens ? { tokens } : {}),
            }, { directory: dir });
          } else {
            this.eventBus.publish('session.step.ended', {
              sessionID: params.threadId,
              assistantMessageID: turnState.assistantMessageID,
              finish: status === 'interrupted' ? 'unknown' : 'stop',
              cost: 0,
              ...(tokens ? { tokens } : {}),
            }, { directory: dir });
          }
        }

        if (status === 'failed') {
          this.eventBus.publish('session.execution.failed', {
            sessionID: params.threadId,
            error: { type: 'provider', message: turn.error?.message || 'Turn failed' },
          }, { directory: dir });
        } else if (status === 'interrupted') {
          this.eventBus.publish('session.execution.interrupted', {
            sessionID: params.threadId,
            reason: 'user',
          }, { directory: dir });
        } else {
          this.eventBus.publish('session.execution.succeeded', {
            sessionID: params.threadId,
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

  async listSessions({ directory, limit = 100, cursor, search } = {}) {
    const catalog = this.catalogCache || await this.getCatalog(directory);
    const res = await this.rpc.request('thread/list', {
      limit,
      ...(cursor ? { cursor } : {}),
      ...(directory ? { cwd: normalizeDirectory(directory) } : {}),
      ...(search ? { searchTerm: search } : {}),
    });
    const threads = Array.isArray(res?.data) ? res.data : [];
    const sessions = threads.map((t) => {
      if (t.cwd) this.threadDirectories.set(t.id, normalizeDirectory(t.cwd));
      return mapThreadToSession(t, {
        defaultProviderId: catalog.defaultProviderId,
        defaultModelId: catalog.defaultModel?.id,
        localState: this.sessionPrefs.get(t.id),
      });
    });
    return {
      data: sessions,
      cursor: res?.nextCursor ? { next: res.nextCursor } : {},
    };
  }

  getActiveSessions() {
    const active = {};
    for (const threadId of this.activeTurns.keys()) {
      active[threadId] = { type: 'running' };
    }
    return active;
  }

  async createSession(body = {}, directory) {
    const catalog = this.catalogCache || await this.getCatalog(directory);
    const cwd = normalizeDirectory(body?.location?.directory || directory) || this.defaultDirectory;
    const modelId = body?.model?.id || catalog.defaultModel?.id;
    const providerId = body?.model?.providerID || catalog.defaultProviderId;
    const res = await this.rpc.request('thread/start', {
      cwd,
      ...(modelId ? { model: modelId } : {}),
      ...(providerId ? { modelProvider: providerId } : {}),
    });
    const thread = res?.thread;
    if (!thread?.id) throw new BridgeHttpError(500, 'UnknownError', 'Failed to create Codex thread');

    this.loadedThreads.add(thread.id);
    this.threadDirectories.set(thread.id, cwd);
    const prefs = this.#getPrefs(thread.id);
    if (body?.title) prefs.title = body.title;
    if (body?.agent) prefs.agent = body.agent;
    if (body?.model) prefs.model = body.model;
    if (body?.metadata) prefs.metadata = body.metadata;

    return mapThreadToSession(thread, {
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      localState: prefs,
    });
  }

  async getSession(sessionID) {
    const catalog = this.catalogCache || await this.getCatalog();
    let res;
    try {
      res = await this.rpc.request('thread/read', { threadId: sessionID, includeTurns: false });
    } catch (error) {
      throw new BridgeHttpError(404, 'SessionNotFoundError', error.message || 'Session not found');
    }
    const thread = res?.thread;
    if (!thread) throw new BridgeHttpError(404, 'SessionNotFoundError', 'Session not found');
    if (thread.cwd) this.threadDirectories.set(thread.id, normalizeDirectory(thread.cwd));
    return mapThreadToSession(thread, {
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      localState: this.sessionPrefs.get(thread.id),
    });
  }

  async updateSession(sessionID, body = {}) {
    const prefs = this.#getPrefs(sessionID);
    if (typeof body.title === 'string') {
      prefs.title = body.title;
      await this.rpc.request('thread/name/set', { threadId: sessionID, name: body.title }).catch(() => {});
      this.eventBus.publish('session.renamed', { sessionID, title: body.title }, { directory: this.#dirForSession(sessionID) });
    }
    if (body.metadata !== undefined) {
      prefs.metadata = body.metadata;
      this.eventBus.publish('session.metadata.updated', { sessionID, metadata: body.metadata }, { directory: this.#dirForSession(sessionID) });
    }
  }

  async deleteSession(sessionID) {
    await this.rpc.request('thread/delete', { threadId: sessionID });
    this.loadedThreads.delete(sessionID);
    this.eventBus.publish('session.deleted', { sessionID }, { directory: this.#dirForSession(sessionID) });
  }

  async archiveSession(sessionID, archived) {
    const prefs = this.#getPrefs(sessionID);
    if (archived) {
      await this.rpc.request('thread/archive', { threadId: sessionID });
      prefs.archived = Date.now();
      this.eventBus.publish('session.archived', { sessionID }, { directory: this.#dirForSession(sessionID) });
    } else {
      await this.rpc.request('thread/unarchive', { threadId: sessionID });
      delete prefs.archived;
      this.eventBus.publish('session.unarchived', { sessionID }, { directory: this.#dirForSession(sessionID) });
    }
  }

  viewSession(sessionID, idle) {
    const prefs = this.#getPrefs(sessionID);
    prefs.viewed = idle;
    this.eventBus.publish('session.viewed', { sessionID, idle }, { directory: this.#dirForSession(sessionID) });
  }

  switchSessionModel(sessionID, model) {
    const prefs = this.#getPrefs(sessionID);
    const previous = prefs.model;
    prefs.model = model;
    this.eventBus.publish('session.model.selected', {
      sessionID,
      model,
      ...(previous ? { previous } : {}),
    }, { directory: this.#dirForSession(sessionID) });
  }

  switchSessionAgent(sessionID, agent) {
    const prefs = this.#getPrefs(sessionID);
    const previous = prefs.agent;
    prefs.agent = agent;
    this.eventBus.publish('session.agent.selected', {
      sessionID,
      agent,
      ...(previous ? { previous } : {}),
    }, { directory: this.#dirForSession(sessionID) });
  }

  async getSessionMessages(sessionID) {
    const catalog = this.catalogCache || await this.getCatalog();
    let res;
    try {
      res = await this.rpc.request('thread/read', { threadId: sessionID, includeTurns: true });
    } catch (error) {
      throw new BridgeHttpError(404, 'SessionNotFoundError', error.message || 'Session not found');
    }
    const thread = res?.thread;
    if (!thread) throw new BridgeHttpError(404, 'SessionNotFoundError', 'Session not found');
    const prefs = this.sessionPrefs.get(sessionID) || {};
    const messages = mapTurnsToMessages(thread, {
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
      agent: prefs.agent || 'build',
      syntheticMessages: this.syntheticHistory.get(sessionID) || [],
    });
    return { data: messages, cursor: {} };
  }

  async getSessionMessage(sessionID, messageID) {
    const { data } = await this.getSessionMessages(sessionID);
    const found = data.find((m) => m.id === messageID);
    if (!found) throw new BridgeHttpError(404, 'MessageNotFoundError', `Message ${messageID} not found`);
    return found;
  }

  addSynthetic(sessionID, body = {}) {
    const id = body.id || `syn_${Date.now()}`;
    const entry = {
      id,
      type: 'synthetic',
      time: { created: Date.now() },
      text: body.text || '',
      ...(body.description ? { description: body.description } : {}),
      ...(body.metadata ? { metadata: body.metadata } : {}),
    };
    const pending = this.pendingSynthetic.get(sessionID) || [];
    pending.push(entry);
    this.pendingSynthetic.set(sessionID, pending);

    const history = this.syntheticHistory.get(sessionID) || [];
    history.push(entry);
    this.syntheticHistory.set(sessionID, history);

    this.eventBus.publish('session.synthetic', {
      sessionID,
      text: entry.text,
      description: entry.description,
      metadata: entry.metadata,
    }, { directory: this.#dirForSession(sessionID) });

    return {
      id,
      sessionID,
      time: { created: entry.time.created },
      type: 'synthetic',
      delivery: 'queue',
      payload: {
        text: entry.text,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      },
    };
  }

  async #ensureThreadLoaded(sessionID, directory) {
    if (this.loadedThreads.has(sessionID)) return;
    await this.rpc.request('thread/resume', {
      threadId: sessionID,
      ...(directory ? { cwd: normalizeDirectory(directory) } : {}),
      excludeTurns: true,
    });
    this.loadedThreads.add(sessionID);
  }

  async sendPrompt(sessionID, body = {}, directory) {
    const dir = this.#dirForSession(sessionID, directory);
    await this.#ensureThreadLoaded(sessionID, dir);

    const prefs = this.sessionPrefs.get(sessionID) || {};
    const pending = this.pendingSynthetic.get(sessionID) || [];
    this.pendingSynthetic.delete(sessionID);

    const input = [];
    const instructions = this.sessionInstructions.get(sessionID);
    if (instructions && instructions.size > 0) {
      input.push({ type: 'text', text: [...instructions.values()].join('\n\n') });
    }
    for (const syn of pending) {
      if (syn.text) input.push({ type: 'text', text: syn.text });
    }
    if (typeof body.text === 'string' && body.text.length > 0) {
      input.push({ type: 'text', text: body.text });
    }
    input.push(...mapPromptFilesToCodexInputs(body.files));

    if (Array.isArray(body.skills) && body.skills.length > 0) {
      const available = await this.listSkills(dir);
      const byId = new Map(available.map((s) => [s.id, s]));
      for (const ref of body.skills) {
        const id = ref?.id;
        const skill = id ? byId.get(id) : undefined;
        if (!skill || !skill.path) {
          throw new BridgeHttpError(400, 'InvalidRequestError', `Skill not found: ${id || ''}`);
        }
        input.push({ type: 'skill', name: skill.name, path: skill.path });
      }
    }

    if (input.length === 0) {
      throw new BridgeHttpError(400, 'InvalidRequestError', 'Prompt cannot be empty');
    }

    const messageId = body.id || `msg_${Date.now()}`;
    const delivery = body.delivery || 'queue';
    const active = this.activeTurns.get(sessionID);
    if (active && body.delivery === 'steer') {
      await this.rpc.request('turn/steer', {
        threadId: sessionID,
        expectedTurnId: active.turnId,
        input,
      });
      this.eventBus.publish('session.inbox.enqueued', {
        sessionID,
        inboxID: messageId,
        item: { type: 'user', delivery, payload: { text: body.text || '', files: [] } },
      }, { directory: dir });
      this.eventBus.publish('session.inbox.delivered', { sessionID, inboxID: messageId }, { directory: dir });
      return {
        id: messageId,
        sessionID,
        time: { created: Date.now() },
        type: 'user',
        delivery,
        payload: { text: body.text || '' },
      };
    }

    const isPlan = prefs.agent === 'plan';
    await this.rpc.request('turn/start', {
      threadId: sessionID,
      input,
      cwd: dir,
      ...(prefs.model?.id ? { model: prefs.model.id } : {}),
      ...(prefs.model?.variant ? { effort: prefs.model.variant } : {}),
      ...(body.id ? { clientUserMessageId: body.id } : {}),
      ...(isPlan ? { sandboxPolicy: { type: 'readOnly' } } : {}),
    });

    this.eventBus.publish('session.inbox.enqueued', {
      sessionID,
      inboxID: messageId,
      item: { type: 'user', delivery, payload: { text: body.text || '', files: [] } },
    }, { directory: dir });
    this.eventBus.publish('session.inbox.delivered', { sessionID, inboxID: messageId }, { directory: dir });

    return {
      id: messageId,
      sessionID,
      time: { created: Date.now() },
      type: 'user',
      delivery,
      payload: { text: body.text || '' },
    };
  }

  async interruptSession(sessionID) {
    const active = this.activeTurns.get(sessionID);
    if (!active) return { interrupted: false };
    await this.rpc.request('turn/interrupt', {
      threadId: sessionID,
      turnId: active.turnId,
    });
    return { interrupted: true };
  }

  getSessionDiff(sessionID) {
    return this.sessionPrefs.get(sessionID)?.lastDiffs || [];
  }

  async compactSession(sessionID, { id } = {}) {
    await this.#ensureThreadLoaded(sessionID);
    this.eventBus.publish('session.compaction.started', {
      sessionID,
      inputID: id,
      reason: 'manual',
    }, { directory: this.#dirForSession(sessionID) });
    await this.rpc.request('thread/compact/start', { threadId: sessionID });
    return {
      id: id || `cmp_${Date.now()}`,
      sessionID,
      time: { created: Date.now() },
      type: 'compaction',
      delivery: 'queue',
      payload: {},
    };
  }

  async forkSession(sessionID, { before } = {}) {
    const catalog = this.catalogCache || await this.getCatalog();
    let lastTurnId;
    if (before) {
      const readRes = await this.rpc.request('thread/read', { threadId: sessionID, includeTurns: true }).catch(() => null);
      if (readRes?.thread) lastTurnId = resolveLastTurnIdBeforeMessage(readRes.thread, before);
    }
    const res = await this.rpc.request('thread/fork', {
      threadId: sessionID,
      ...(lastTurnId ? { lastTurnId } : {}),
    });
    const thread = res?.thread;
    if (!thread?.id) throw new BridgeHttpError(500, 'UnknownError', 'Failed to fork thread');
    this.loadedThreads.add(thread.id);
    const dir = this.#dirForSession(sessionID);
    this.threadDirectories.set(thread.id, dir);
    this.eventBus.publish('session.forked', {
      sessionID: thread.id,
      parentID: sessionID,
      ...(before ? { boundary: { type: 'before', messageID: before } } : {}),
    }, { directory: dir });
    return mapThreadToSession(thread, {
      defaultProviderId: catalog.defaultProviderId,
      defaultModelId: catalog.defaultModel?.id,
    });
  }

  stageRevert(sessionID, { messageID, files } = {}) {
    const prefs = this.#getPrefs(sessionID);
    const revert = files === false
      ? { messageID, partID: CONVERSATION_REVERT_MARKER }
      : { messageID };
    prefs.revert = revert;
    this.eventBus.publish('session.revert.staged', { sessionID, revert }, { directory: this.#dirForSession(sessionID) });
    return revert;
  }

  conversationOnlyRevert(sessionID, { messageID, clear } = {}) {
    if (clear === true) {
      this.clearRevert(sessionID);
      return null;
    }
    const prefs = this.#getPrefs(sessionID);
    if (prefs.revert && prefs.revert.partID !== CONVERSATION_REVERT_MARKER) {
      throw new BridgeHttpError(409, 'ConflictError', 'A file rewind is already staged', {
        code: 'openchamber:staged-file-revert',
      });
    }
    const revert = { messageID, partID: CONVERSATION_REVERT_MARKER };
    prefs.revert = revert;
    this.eventBus.publish('session.revert.staged', { sessionID, revert }, { directory: this.#dirForSession(sessionID) });
    return revert;
  }

  clearRevert(sessionID) {
    const prefs = this.#getPrefs(sessionID);
    delete prefs.revert;
    this.eventBus.publish('session.revert.cleared', { sessionID }, { directory: this.#dirForSession(sessionID) });
  }

  async commitRevert(sessionID) {
    const prefs = this.#getPrefs(sessionID);
    const staged = prefs.revert;
    if (!staged?.messageID) return;
    const readRes = await this.rpc.request('thread/read', { threadId: sessionID, includeTurns: true }).catch(() => null);
    const beforeTurnId = readRes?.thread ? resolveTurnIdForMessage(readRes.thread, staged.messageID) : undefined;
    await this.#ensureThreadLoaded(sessionID);
    if (beforeTurnId) {
      await this.rpc.request('thread/revert', { threadId: sessionID, beforeTurnId });
    }
    delete prefs.revert;
    this.eventBus.publish('session.revert.committed', {
      sessionID,
      to: staged.messageID,
    }, { directory: this.#dirForSession(sessionID) });
  }

  moveSession(sessionID, { directory } = {}) {
    const dir = normalizeDirectory(directory) || this.defaultDirectory;
    this.threadDirectories.set(sessionID, dir);
    const prefs = this.#getPrefs(sessionID);
    prefs.directory = dir;
    this.eventBus.publish('session.moved', {
      sessionID,
      projectID: projectIdForDirectory(dir),
      location: { directory: dir },
    }, { directory: dir });
  }

  async runSessionShell(sessionID, { id, command } = {}, directory) {
    const dir = this.#dirForSession(sessionID, directory);
    await this.#ensureThreadLoaded(sessionID, dir);
    const shellID = id || `sh_${Date.now()}`;
    this.eventBus.publish('session.shell.started', {
      sessionID,
      shell: { id: shellID, command, status: 'running' },
    }, { directory: dir });

    let exit = 0;
    let output = '';
    try {
      const res = await this.rpc.request('thread/shellCommand', { threadId: sessionID, command });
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
      sessionID,
      shell: { id: shellID, command, status: 'exited', exit },
      output: { output, cursor: output.length, size: output.length, truncated: false },
    }, { directory: dir });
  }

  async runSessionCommand(sessionID, { name, text, files } = {}, directory) {
    const dir = this.#dirForSession(sessionID, directory);
    if (name === 'compact') {
      await this.compactSession(sessionID);
      return;
    }
    if (name === 'review') {
      await this.#ensureThreadLoaded(sessionID, dir);
      const instructions = typeof text === 'string' ? text.trim() : '';
      await this.rpc.request('review/start', {
        threadId: sessionID,
        target: instructions ? { type: 'custom', instructions } : { type: 'uncommittedChanges' },
        delivery: 'inline',
      });
      return;
    }
    const promptText = `/${name}${text ? ` ${text}` : ''}`;
    await this.sendPrompt(sessionID, { text: promptText, files }, dir);
  }

  putSessionInstruction(sessionID, key, value) {
    let map = this.sessionInstructions.get(sessionID);
    if (!map) {
      map = new Map();
      this.sessionInstructions.set(sessionID, map);
    }
    map.set(key, String(value ?? ''));
  }

  deleteSessionInstruction(sessionID, key) {
    this.sessionInstructions.get(sessionID)?.delete(key);
  }

  listSessionInstructions(sessionID) {
    const map = this.sessionInstructions.get(sessionID);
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
    return [...this.pendingPermissions.values()]
      .filter((p) => p.permission.sessionID === sessionID)
      .map((p) => p.permission);
  }

  listSessionForms(sessionID) {
    return [...this.pendingForms.values()]
      .filter((f) => f.form.sessionID === sessionID)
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
    const entry = this.pendingPermissions.get(requestID);
    if (!entry || entry.permission.sessionID !== sessionID) {
      throw new BridgeHttpError(404, 'PermissionNotFoundError', `Permission ${requestID} not found`);
    }
    return entry.permission;
  }

  replyPermission(sessionID, requestID, body = {}) {
    const entry = this.pendingPermissions.get(requestID);
    if (!entry || entry.permission.sessionID !== sessionID) {
      throw new BridgeHttpError(404, 'PermissionNotFoundError', `Permission ${requestID} not found`);
    }
    this.pendingPermissions.delete(requestID);
    const payload = mapPermissionReplyToCodex(entry, body.decision || 'once');
    this.rpc.respond(entry.rpcId, payload);
    this.eventBus.publish('permission.replied', {
      sessionID,
      requestID,
    }, { directory: this.#dirForSession(sessionID) });
  }

  listForms() {
    return [...this.pendingForms.values()].map((f) => f.form);
  }

  replyForm(sessionID, formID, body = {}) {
    const entry = this.pendingForms.get(formID);
    if (!entry || entry.form.sessionID !== sessionID) {
      throw new BridgeHttpError(404, 'FormNotFoundError', `Form ${formID} not found`);
    }
    this.pendingForms.delete(formID);
    this.rpc.respond(entry.rpcId, mapFormAnswerToCodex(body.answer));
    this.eventBus.publish('form.replied', {
      sessionID,
      id: formID,
    }, { directory: this.#dirForSession(sessionID) });
  }

  cancelForm(sessionID, formID) {
    const entry = this.pendingForms.get(formID);
    if (!entry || entry.form.sessionID !== sessionID) {
      throw new BridgeHttpError(404, 'FormNotFoundError', `Form ${formID} not found`);
    }
    this.pendingForms.delete(formID);
    this.rpc.respond(entry.rpcId, { answers: {} });
    this.eventBus.publish('form.cancelled', {
      sessionID,
      id: formID,
    }, { directory: this.#dirForSession(sessionID) });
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
