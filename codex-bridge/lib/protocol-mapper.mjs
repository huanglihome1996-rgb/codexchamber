import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const OPENCODE_COMPAT_VERSION = '2.6.7';
export const CONVERSATION_REVERT_MARKER = 'openchamber:conversation-revert:v1';

export const BUILTIN_COMMANDS = [
  { name: 'review', description: 'Run Codex code review on workspace changes' },
  { name: 'compact', description: 'Compact conversation history' },
];

export const BUILTIN_AGENTS = [
  {
    id: 'build',
    name: 'Codex',
    description: 'Default Codex agent with workspace tools',
    mode: 'primary',
    builtIn: true,
    hidden: false,
    request: { settings: {}, headers: {}, body: {} },
    permissions: [],
  },
  {
    id: 'plan',
    name: 'Codex Plan',
    description: 'Read-only planning mode',
    mode: 'primary',
    builtIn: true,
    hidden: false,
    request: { settings: {}, headers: {}, body: {} },
    permissions: [],
  },
];

export const toMs = (value, fallback = Date.now()) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
};

export const normalizeDirectory = (dir) => {
  if (typeof dir !== 'string') return '';
  const trimmed = dir.trim();
  if (!trimmed) return '';
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed.replace(/\\/g, '/');
  }
  return trimmed.replace(/[\\/]+$/, '');
};

const isWindowsPath = (dir) => /^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\');

export const sameDirectory = (a, b) => {
  if (!a || !b) return false;
  const na = normalizeDirectory(a).replace(/\\/g, '/');
  const nb = normalizeDirectory(b).replace(/\\/g, '/');
  if (na === nb) return true;
  if (process.platform === 'win32' || isWindowsPath(a) || isWindowsPath(b)) {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return false;
};

export const projectIdForDirectory = (dir) => {
  const normalized = normalizeDirectory(dir) || process.cwd();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `proj_${hash}`;
};

export const mapProviders = (providerListResult) => {
  const raw = Array.isArray(providerListResult?.data) ? providerListResult.data : [];
  const mapped = raw.map((p) => ({
    id: p.id,
    name: p.name || p.id,
    integrationID: p.id,
    activation: 'enabled',
    package: p.package || '@ai-sdk/openai',
    source: 'builtin',
  }));
  if (mapped.length === 0) {
    mapped.push({
      id: 'openai',
      name: 'OpenAI',
      integrationID: 'openai',
      activation: 'enabled',
      package: '@ai-sdk/openai',
      source: 'builtin',
    });
  }
  return mapped;
};

export const mapModels = (modelListResult, { providerID = 'openai', contextWindow = 200_000 } = {}) => {
  const raw = Array.isArray(modelListResult?.data) ? modelListResult.data : [];
  return raw
    .filter((m) => m && !m.hidden)
    .map((m) => {
      const modelId = m.id || m.model;
      const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
      return {
        id: modelId,
        modelID: modelId,
        providerID,
        name: m.displayName || modelId,
        type: 'chat',
        enabled: true,
        status: 'active',
        capabilities: {
          tools: true,
          reasoning: efforts.length > 0,
          input: Array.isArray(m.inputModalities) && m.inputModalities.length > 0 ? m.inputModalities : ['text'],
          output: ['text'],
        },
        limit: {
          context: contextWindow,
          output: 32_768,
        },
        time: {
          released: typeof m.releasedAt === 'number' ? toMs(m.releasedAt) : Date.UTC(2025, 0, 1),
        },
        cost: [{
          input: 0,
          output: 0,
          cache: { read: 0, write: 0 },
        }],
        variants: efforts.map((e) => ({
          id: e.reasoningEffort,
          name: e.reasoningEffort,
          settings: { reasoningEffort: e.reasoningEffort },
        })),
        _isDefault: Boolean(m.isDefault),
      };
    });
};

export const resolveDefaultModel = (models, configResult) => {
  const configured = configResult?.config?.model;
  if (typeof configured === 'string' && configured.trim()) {
    const matched = models.find((m) => m.id === configured || m.modelID === configured);
    if (matched) return matched;
  }
  return models.find((m) => m._isDefault) || models[0] || null;
};

export const ZERO_TOKENS = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

export const mapCodexTokenUsage = (tokenUsage) => {
  const breakdown = tokenUsage?.total || tokenUsage?.last;
  if (!breakdown || typeof breakdown !== 'object') return { ...ZERO_TOKENS };
  return {
    input: Number(breakdown.inputTokens ?? 0),
    output: Number(breakdown.outputTokens ?? 0),
    reasoning: Number(breakdown.reasoningOutputTokens ?? 0),
    cache: {
      read: Number(breakdown.cachedInputTokens ?? 0),
      write: 0,
    },
  };
};

export const mapThreadToSession = (thread, { defaultProviderId = 'openai', defaultModelId = 'gpt-5', localState = {}, sessionID, parentID } = {}) => {
  const directory = normalizeDirectory(localState.directory || thread.cwd || process.cwd());
  const created = toMs(thread.createdAt);
  const updated = toMs(thread.updatedAt, created);
  const providerID = localState.model?.providerID || thread.modelProvider || defaultProviderId;
  const modelID = localState.model?.id || thread.model || defaultModelId;
  const variant = localState.model?.variant ?? thread.reasoningEffort ?? undefined;
  const id = sessionID || thread.id;
  const resolvedParentID = parentID || localState.parentID || thread.parentThreadId;
  const archivedAt = typeof localState.archived === 'number' && Number.isFinite(localState.archived)
    ? localState.archived
    : (thread.archived === true ? toMs(thread.archivedAt, updated) : undefined);

  const session = {
    id,
    projectID: projectIdForDirectory(directory),
    location: { directory },
    slug: id.slice(0, 8),
    title: localState.title ?? (thread.name || thread.preview || 'New session'),
    agent: localState.agent || 'build',
    model: variant ? { providerID, id: modelID, variant } : { providerID, id: modelID },
    cost: 0,
    tokens: localState.tokens || { ...ZERO_TOKENS },
    time: {
      created,
      updated,
      ...(localState.viewed ? { viewed: localState.viewed } : {}),
      ...(archivedAt !== undefined ? { archived: archivedAt } : {}),
    },
  };
  if (resolvedParentID) session.parentID = resolvedParentID;
  if (localState.metadata) session.metadata = localState.metadata;
  if (Array.isArray(localState.permissions)) session.permissions = localState.permissions;
  if (localState.revert) session.revert = localState.revert;
  return session;
};

const mapChangeKind = (kind) => {
  const type = typeof kind === 'string' ? kind : kind?.type;
  if (type === 'add' || type === 'create') return 'added';
  if (type === 'delete' || type === 'remove') return 'deleted';
  return 'modified';
};

const TOOL_THREAD_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'webSearch',
  'imageView',
  'dynamicToolCall',
]);

export const isToolThreadItem = (item) => Boolean(item && TOOL_THREAD_ITEM_TYPES.has(item.type));

const extractDynamicToolOutputText = (item) => {
  if (item.output !== undefined && item.output !== null) return String(item.output);
  if (!Array.isArray(item.contentItems)) return '';
  return item.contentItems
    .map((c) => (c?.type === 'inputText' ? (c.text || '') : JSON.stringify(c)))
    .filter(Boolean)
    .join('\n');
};

export const mapToolItem = (item, timestamps = {}) => {
  const created = typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)
    ? toMs(item.startedAtMs, timestamps.created ?? Date.now())
    : (timestamps.created ?? Date.now());
  const running = item.status === 'inProgress' || item.status === 'running' || item.status === 'pending';
  const completed = running
    ? undefined
    : (typeof item.completedAtMs === 'number' && Number.isFinite(item.completedAtMs)
        ? toMs(item.completedAtMs, timestamps.completed ?? created)
        : (timestamps.completed ?? created));
  const baseTime = running
    ? { created, ran: created }
    : { created, ran: created, completed };

  switch (item.type) {
    case 'commandExecution': {
      const input = { command: item.command || '', cwd: item.cwd || '' };
      if (running) {
        return {
          type: 'tool',
          id: item.id,
          name: 'shell',
          executed: true,
          time: baseTime,
          state: {
            status: 'running',
            input,
            ...(item.aggregatedOutput ? { metadata: { output: item.aggregatedOutput } } : {}),
          },
        };
      }
      const failed = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
      return {
        type: 'tool',
        id: item.id,
        name: 'shell',
        executed: true,
        time: baseTime,
        state: failed
          ? {
              status: 'error',
              input,
              error: { type: 'tool', message: `Command exited with code ${item.exitCode ?? item.status}` },
              content: item.aggregatedOutput ? [{ type: 'text', text: item.aggregatedOutput }] : [],
              metadata: { exitCode: item.exitCode ?? null },
            }
          : {
              status: 'completed',
              input,
              content: item.aggregatedOutput ? [{ type: 'text', text: item.aggregatedOutput }] : [],
              metadata: { exitCode: item.exitCode ?? 0 },
            },
      };
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes.map((c) => ({
        file: c.path,
        patch: c.diff || '',
        status: mapChangeKind(c.kind),
      }));
      const input = { path: files[0]?.file || '' };
      if (running) {
        return {
          type: 'tool',
          id: item.id,
          name: 'patch',
          executed: true,
          time: baseTime,
          state: {
            status: 'running',
            input,
            metadata: { files },
          },
        };
      }
      const failed = item.status === 'failed' || item.status === 'declined';
      return {
        type: 'tool',
        id: item.id,
        name: 'patch',
        executed: true,
        time: baseTime,
        state: failed
          ? {
              status: 'error',
              input,
              error: { type: 'tool', message: `File change ${item.status}` },
              metadata: { files },
            }
          : {
              status: 'completed',
              input,
              content: [{ type: 'text', text: files.map((f) => `${f.status}: ${f.file}`).join('\n') }],
              metadata: { files },
            },
      };
    }
    case 'mcpToolCall': {
      const toolName = item.server ? `${item.server}:${item.tool}` : (item.tool || 'mcp');
      const input = item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
      if (running) {
        return {
          type: 'tool',
          id: item.id,
          name: toolName,
          executed: true,
          time: baseTime,
          state: {
            status: 'running',
            input,
          },
        };
      }
      const failed = item.status === 'failed' || Boolean(item.error);
      const outputText = typeof item.result === 'string'
        ? item.result
        : item.result?.content?.map((c) => c.text || JSON.stringify(c)).join('\n') || JSON.stringify(item.result ?? '');
      return {
        type: 'tool',
        id: item.id,
        name: toolName,
        executed: true,
        time: baseTime,
        state: failed
          ? {
              status: 'error',
              input,
              error: { type: 'tool', message: item.error?.message || 'MCP tool failed' },
            }
          : {
              status: 'completed',
              input,
              content: outputText ? [{ type: 'text', text: outputText }] : [],
            },
      };
    }
    case 'webSearch':
      return {
        type: 'tool',
        id: item.id,
        name: 'websearch',
        executed: true,
        time: baseTime,
        state: {
          status: 'completed',
          input: { query: item.query || '' },
          content: item.results ? [{ type: 'text', text: JSON.stringify(item.results, null, 2) }] : [],
        },
      };
    case 'imageView':
      return {
        type: 'tool',
        id: item.id,
        name: 'read',
        executed: true,
        time: baseTime,
        state: {
          status: 'completed',
          input: { filePath: item.path || '' },
          content: [{ type: 'text', text: `Viewed image: ${item.path || ''}` }],
        },
      };
    default: {
      const input = item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
      if (running) {
        return {
          type: 'tool',
          id: item.id,
          name: item.tool || item.type || 'tool',
          executed: true,
          time: baseTime,
          state: {
            status: 'running',
            input,
          },
        };
      }
      const failed = item.status === 'failed' || item.success === false;
      const outputText = extractDynamicToolOutputText(item);
      return {
        type: 'tool',
        id: item.id,
        name: item.tool || item.type || 'tool',
        executed: true,
        time: baseTime,
        state: {
          status: failed ? 'error' : 'completed',
          input,
          ...(failed
            ? { error: { type: 'tool', message: 'Tool failed' } }
            : { content: outputText ? [{ type: 'text', text: outputText }] : [] }),
        },
      };
    }
  }
};

const inferImageMime = (uriOrPath) => {
  if (typeof uriOrPath !== 'string') return 'image/png';
  if (uriOrPath.startsWith('data:')) {
    const match = /^data:([^;,]+)/i.exec(uriOrPath);
    if (match?.[1]) return match[1].toLowerCase();
  }
  if (/\.jpe?g$/i.test(uriOrPath)) return 'image/jpeg';
  if (/\.webp$/i.test(uriOrPath)) return 'image/webp';
  if (/\.gif$/i.test(uriOrPath)) return 'image/gif';
  return 'image/png';
};

export const mapTurnsToMessages = (thread, { defaultProviderId = 'openai', defaultModelId = 'gpt-5', agent = 'build', syntheticMessages = [], userMetadataById } = {}) => {
  const synthetics = [...syntheticMessages].sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0));
  let synIdx = 0;
  const messages = [];
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const providerID = thread?.modelProvider || defaultProviderId;
  const modelID = thread?.model || defaultModelId;

  for (const turn of turns) {
    const startedAt = toMs(turn.startedAt, toMs(thread.createdAt));
    while (synIdx < synthetics.length && (synthetics[synIdx]?.time?.created ?? 0) <= startedAt) {
      messages.push(synthetics[synIdx++]);
    }
    const completedAt = turn.completedAt
      ? toMs(turn.completedAt, startedAt)
      : (turn.status !== 'inProgress' ? startedAt : undefined);
    const items = Array.isArray(turn.items) ? turn.items : [];
    const assistantContent = [];

    for (const item of items) {
      if (item.type === 'userMessage') {
        const parts = Array.isArray(item.content) ? item.content : [];
        const text = parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('\n') || '';
        const files = [];
        for (const p of parts) {
          if (p.type === 'image' && p.url) {
            files.push({ source: { type: 'uri', uri: p.url }, mime: inferImageMime(p.url) });
          } else if (p.type === 'localImage' && p.path) {
            let uri = p.path;
            try { uri = pathToFileURL(p.path).href; } catch { /* keep raw path */ }
            files.push({ source: { type: 'uri', uri }, mime: inferImageMime(p.path) });
          }
        }
        const skills = parts
          .filter((p) => p.type === 'skill' && p.name)
          .map((p) => ({ id: p.name, name: p.name }));
        const msgId = item.clientId || item.id;
        const userMeta = userMetadataById instanceof Map
          ? userMetadataById.get(msgId)
          : (userMetadataById && typeof userMetadataById === 'object' ? userMetadataById[msgId] : undefined);
        messages.push({
          id: msgId,
          type: 'user',
          time: { created: startedAt },
          text,
          ...(files.length > 0 ? { files } : {}),
          ...(skills.length > 0 ? { skills } : {}),
          ...(userMeta ? { metadata: userMeta } : {}),
        });
        continue;
      }

      if (item.type === 'agentMessage' || item.type === 'plan') {
        if (item.text) assistantContent.push({ type: 'text', text: item.text });
        continue;
      }

      if (item.type === 'reasoning') {
        const text = [
          ...(Array.isArray(item.summary) ? item.summary : []),
          ...(Array.isArray(item.content) ? item.content : []),
        ].filter(Boolean).join('\n');
        if (text) {
          assistantContent.push({
            type: 'reasoning',
            text,
            time: { created: startedAt, ...(completedAt ? { completed: completedAt } : {}) },
          });
        }
        continue;
      }

      if (isToolThreadItem(item)) {
        assistantContent.push(mapToolItem(item, { created: startedAt, completed: completedAt }));
      }
    }

    if (assistantContent.length > 0 || turn.status !== 'inProgress') {
      const msg = {
        id: `msg_turn_${turn.id}`,
        type: 'assistant',
        time: { created: startedAt, ...(completedAt ? { completed: completedAt } : {}) },
        agent,
        model: { providerID, id: modelID },
        ...(turn.status !== 'inProgress'
          ? { finish: turn.status === 'failed' ? 'error' : turn.status === 'interrupted' ? 'unknown' : 'stop' }
          : {}),
        content: assistantContent,
      };
      if (turn.error?.message) {
        msg.error = { type: 'provider', message: turn.error.message };
      }
      messages.push(msg);
    }
  }

  while (synIdx < synthetics.length) {
    messages.push(synthetics[synIdx++]);
  }

  return messages;
};

export const mapApprovalToPermission = (rpcId, method, params) => {
  const requestID = `per_${rpcId}`;
  const sessionID = params.threadId;
  if (method === 'item/commandExecution/requestApproval') {
    return {
      requestID,
      method,
      rpcId,
      params,
      permission: {
        id: requestID,
        sessionID,
        action: 'shell',
        resources: [params.command || 'command'],
        ...(params.reason ? { description: params.reason } : {}),
        metadata: {
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.command ? { command: params.command } : {}),
        },
      },
    };
  }
  if (method === 'item/fileChange/requestApproval') {
    return {
      requestID,
      method,
      rpcId,
      params,
      permission: {
        id: requestID,
        sessionID,
        action: 'patch',
        resources: [params.grantRoot || 'workspace'],
        ...(params.reason ? { description: params.reason } : {}),
      },
    };
  }
  return {
    requestID,
    method,
    rpcId,
    params,
    permission: {
      id: requestID,
      sessionID,
      action: 'permission',
      resources: [params.cwd || 'workspace'],
      ...(params.reason ? { description: params.reason } : {}),
    },
  };
};

export const mapPermissionReplyToCodex = (pending, decision) => {
  if (pending.method === 'item/permissions/requestApproval') {
    if (decision === 'reject') return { permissions: {}, scope: 'turn' };
    return {
      permissions: pending.params.permissions || {},
      scope: decision === 'always' ? 'session' : 'turn',
    };
  }
  if (decision === 'always') return { decision: 'acceptForSession' };
  if (decision === 'once') return { decision: 'accept' };
  return { decision: 'decline' };
};

export const mapUserInputToForm = (rpcId, params) => {
  const formID = `frm_${rpcId}`;
  const questions = Array.isArray(params.questions) ? params.questions : [];
  const fields = questions.map((q) => ({
    key: q.id,
    type: 'string',
    title: q.header || q.question,
    ...(q.header && q.question && q.header !== q.question ? { description: q.question } : {}),
    required: true,
    ...(Array.isArray(q.options) && q.options.length > 0
      ? {
          options: q.options.map((opt) => ({
            value: opt.label,
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
          })),
          allowCustom: Boolean(q.isOther),
        }
      : {}),
  }));

  return {
    formID,
    rpcId,
    params,
    form: {
      id: formID,
      sessionID: params.threadId,
      title: questions[0]?.header || 'Input required',
      fields,
    },
  };
};

export const mapFormAnswerToCodex = (answer) => {
  const answers = {};
  if (answer && typeof answer === 'object') {
    for (const [key, val] of Object.entries(answer)) {
      const list = Array.isArray(val) ? val.map(String) : val === undefined || val === null ? [] : [String(val)];
      answers[key] = { answers: list };
    }
  }
  return { answers };
};

const decodeDataUriText = (uri) => {
  const comma = uri.indexOf(',');
  if (comma === -1) return '';
  const meta = uri.slice(5, comma).toLowerCase();
  const body = uri.slice(comma + 1);
  if (meta.includes(';base64')) {
    return Buffer.from(body, 'base64').toString('utf8');
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
};

export const mapPromptFilesToCodexInputs = (files) => {
  if (!Array.isArray(files) || files.length === 0) return [];
  const inputs = [];
  for (const file of files) {
    if (typeof file?.data === 'string' && file.data) {
      const mime = typeof file.mime === 'string' ? file.mime : '';
      if (mime.startsWith('image/')) {
        const url = file.data.startsWith('data:') ? file.data : `data:${mime};base64,${file.data}`;
        inputs.push({ type: 'image', url });
        continue;
      }
      if (mime.startsWith('text/')) {
        const b64 = file.data.includes(',') ? file.data.slice(file.data.indexOf(',') + 1) : file.data;
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        inputs.push({ type: 'text', text: `[Attached file: ${file.name || 'file'}]\n${decoded}` });
        continue;
      }
    }
    const uri = file?.uri || (file?.source?.type === 'uri' ? file.source.uri : '');
    if (typeof uri !== 'string' || !uri) continue;
    const isImage = uri.startsWith('data:image/') || /\.(png|jpe?g|gif|webp)$/i.test(file.name || uri);
    if (isImage) {
      if (uri.startsWith('file://')) {
        try {
          inputs.push({ type: 'localImage', path: fileURLToPath(uri) });
          continue;
        } catch {
          // Fall back to image URL
        }
      }
      inputs.push({ type: 'image', url: uri });
    } else if (uri.startsWith('data:text/')) {
      const decoded = decodeDataUriText(uri);
      inputs.push({ type: 'text', text: `[Attached file: ${file.name || 'file'}]\n${decoded}` });
    } else {
      inputs.push({ type: 'text', text: `[Attached file: ${file.name || uri}]` });
    }
  }
  return inputs;
};

export const mapPromptFilesToInboxFiles = (files) => {
  if (!Array.isArray(files) || files.length === 0) return [];
  const mapped = [];
  for (const file of files) {
    const uri = file?.uri
      || (file?.source?.type === 'uri' ? file.source.uri : '')
      || (typeof file?.data === 'string' && file.data
        ? (file.data.startsWith('data:') ? file.data : `data:${file.mime || 'application/octet-stream'};base64,${file.data}`)
        : '');
    if (!uri) continue;
    const mime = typeof file?.mime === 'string' && file.mime ? file.mime : inferImageMime(file?.name || uri);
    mapped.push({
      source: { type: 'uri', uri },
      mime,
      ...(file?.name ? { name: file.name } : {}),
    });
  }
  return mapped;
};

export const parseUnifiedDiffToFileDiffs = (diff) => {
  if (Array.isArray(diff)) return diff;
  if (typeof diff !== 'string' || !diff.trim()) return [];
  const normalized = diff.replace(/\r\n/g, '\n');
  const sections = normalized.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const results = [];
  for (const section of sections) {
    const lines = section.split('\n');
    let file = '';
    let status = 'modified';
    let additions = 0;
    let deletions = 0;
    let inHunk = false;

    for (const line of lines) {
      if (line.startsWith('new file mode ')) {
        status = 'added';
      } else if (line.startsWith('deleted file mode ')) {
        status = 'deleted';
      } else if (line.startsWith('--- ')) {
        const raw = line.slice(4).trim();
        if (raw === '/dev/null') status = 'added';
        else if (!file && raw.startsWith('a/')) file = raw.slice(2);
      } else if (line.startsWith('+++ ')) {
        const raw = line.slice(4).trim();
        if (raw === '/dev/null') status = 'deleted';
        else file = raw.startsWith('b/') ? raw.slice(2) : raw;
      } else if (line.startsWith('diff --git ') && !file) {
        const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        if (match?.[2]) file = match[2];
      } else if (line.startsWith('@@ ')) {
        inHunk = true;
      } else if (inHunk) {
        if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
        else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
      }
    }

    if (file || additions > 0 || deletions > 0) {
      results.push({
        file: file || 'unknown',
        patch: section.trimEnd(),
        additions,
        deletions,
        status,
      });
    }
  }
  return results;
};

export const resolveTurnIdForMessage = (thread, messageID) => {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  for (const turn of turns) {
    if (`msg_turn_${turn.id}` === messageID) return turn.id;
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (item.type === 'userMessage' && (item.clientId === messageID || item.id === messageID)) {
        return turn.id;
      }
    }
  }
  return undefined;
};

export const resolveLastTurnIdBeforeMessage = (thread, beforeMessageID) => {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const targetTurnId = resolveTurnIdForMessage(thread, beforeMessageID);
  if (!targetTurnId) return undefined;
  const idx = turns.findIndex((t) => t.id === targetTurnId);
  if (idx <= 0) return undefined;
  return turns[idx - 1].id;
};

export const mapSkillList = (skillsListRes) => {
  const entries = Array.isArray(skillsListRes?.data) ? skillsListRes.data : [];
  const seen = new Set();
  const skills = [];
  for (const group of entries) {
    for (const s of group?.skills || []) {
      const id = s?.name;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      skills.push({
        id,
        name: id,
        description: s.description || s.shortDescription || '',
        path: s.path,
        scope: s.scope,
        enabled: s.enabled !== false,
        content: '',
      });
    }
  }
  return skills;
};

export const mapMcpServerStatus = (entry) => {
  let status = { status: 'connected' };
  if (entry?.toolsError || entry?.runtimeStatus?.type === 'failed') {
    status = { status: 'failed', error: String(entry?.toolsError || 'MCP server failed') };
  } else if (entry?.authStatus === 'notLoggedIn') {
    status = { status: 'needs_auth', error: 'Authentication required' };
  } else if (entry?.runtimeStatus?.type === 'disabled' || entry?.runtimeStatus?.type === 'stopped') {
    status = { status: 'disabled' };
  }
  return {
    name: entry?.name || '',
    status,
    tools: entry?.tools && typeof entry.tools === 'object' ? Object.keys(entry.tools) : [],
  };
};
