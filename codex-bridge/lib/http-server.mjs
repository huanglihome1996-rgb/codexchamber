import http from 'node:http';
import { BridgeHttpError } from './bridge-runtime.mjs';
import { OPENCODE_COMPAT_VERSION, normalizeDirectory } from './protocol-mapper.mjs';

const readRawBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const readJsonBody = async (req) => {
  const buf = await readRawBody(req);
  if (buf.length === 0) return {};
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeHttpError(400, 'InvalidRequestError', 'Invalid JSON body');
  }
};

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
};

const sendText = (res, status, text) => {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
};

const sendNoContent = (res) => {
  res.writeHead(204);
  res.end();
};

const extractDirectory = (req, url) => {
  const header = req.headers['x-opencode-directory'];
  if (typeof header === 'string' && header.trim()) {
    try {
      return normalizeDirectory(decodeURIComponent(header));
    } catch {
      return normalizeDirectory(header);
    }
  }
  const locationDir = url.searchParams.get('location[directory]') || url.searchParams.get('directory');
  return locationDir ? normalizeDirectory(locationDir) : '';
};

const checkBasicAuth = (req, password) => {
  if (!password) return true;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Basic ')) return false;
  try {
    const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep === -1) return false;
    const pass = decoded.slice(sep + 1);
    return pass === password;
  } catch {
    return false;
  }
};

export const createBridgeHttpServer = ({ runtime, eventBus, password, cors = [] }) => {
  const applyCors = (req, res) => {
    const origin = req.headers.origin;
    if (origin && (cors.length === 0 || cors.includes('*') || cors.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-opencode-directory, x-opencode-directory-encoding, x-openchamber-part-shells, x-openchamber-roots-only, x-openchamber-machine-head');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
  };

  return http.createServer(async (req, res) => {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      sendNoContent(res);
      return;
    }

    if (!checkBasicAuth(req, password)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="opencode"');
      sendJson(res, 401, { _tag: 'UnauthorizedError', message: 'Unauthorized' });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const directory = extractDirectory(req, url);
    const loc = directory ? { directory } : { directory: runtime.defaultDirectory };

    try {
      if (method === 'GET' && pathname === '/api/info') {
        sendJson(res, 200, runtime.getInfo());
        return;
      }

      if (method === 'GET' && pathname === '/openapi.json') {
        sendJson(res, 200, {
          openapi: '3.1.0',
          info: { title: 'codex-bridge', version: OPENCODE_COMPAT_VERSION },
          paths: {
            '/api/session/{sessionID}/revert/conversation-only': { post: {} },
          },
        });
        return;
      }

      if (method === 'GET' && (pathname === '/api/event' || pathname === '/api/global/event')) {
        eventBus.attach(req, res, { directory: pathname === '/api/global/event' ? null : (directory || null) });
        return;
      }

      if (method === 'GET' && pathname === '/api/plugin') {
        sendJson(res, 200, {
          location: loc,
          data: [{ id: 'codex-runtime', source: { type: 'builtin' }, features: {}, state: { status: 'active' } }],
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/plugin/gui') {
        sendJson(res, 200, { location: loc, data: [] });
        return;
      }

      if (method === 'POST' && pathname === '/api/plugin/check') {
        sendJson(res, 200, {
          location: loc,
          data: [{ id: 'codex-runtime', source: { type: 'builtin' }, features: {}, state: { status: 'active' } }],
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/plugin/update') {
        sendNoContent(res);
        return;
      }

      if (method === 'GET' && pathname === '/api/agent') {
        sendJson(res, 200, { location: loc, data: runtime.listAgents() });
        return;
      }

      const agentMatch = pathname.match(/^\/api\/agent\/([^/]+)$/);
      if (agentMatch && method === 'GET') {
        sendJson(res, 200, { location: loc, data: runtime.getAgent(decodeURIComponent(agentMatch[1])) });
        return;
      }

      if (method === 'GET' && pathname === '/api/provider') {
        const catalog = await runtime.getCatalog(directory);
        sendJson(res, 200, { location: loc, data: catalog.providers });
        return;
      }

      const providerMatch = pathname.match(/^\/api\/provider\/([^/]+)$/);
      if (providerMatch && method === 'GET') {
        sendJson(res, 200, { location: loc, data: await runtime.getProvider(decodeURIComponent(providerMatch[1]), directory) });
        return;
      }

      if (method === 'GET' && pathname === '/api/model') {
        const catalog = await runtime.getCatalog(directory);
        const typeParams = url.searchParams.getAll('types').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
        const models = typeParams.length > 0
          ? catalog.models.filter((m) => typeParams.includes(m.type))
          : catalog.models;
        sendJson(res, 200, { location: loc, data: models });
        return;
      }

      if (method === 'GET' && pathname === '/api/model/default') {
        const catalog = await runtime.getCatalog(directory);
        sendJson(res, 200, { location: loc, data: catalog.defaultModel });
        return;
      }

      if (pathname === '/api/config' || pathname === '/api/experimental/config') {
        if (method === 'GET' && pathname === '/api/config') {
          sendJson(res, 200, await runtime.getConfigEntries(directory));
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          await runtime.updateConfig(body, directory);
          sendNoContent(res);
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/skill') {
        sendJson(res, 200, { location: loc, data: await runtime.listSkills(directory) });
        return;
      }

      if (method === 'GET' && pathname === '/api/mcp') {
        sendJson(res, 200, { location: loc, data: await runtime.listMcpServers() });
        return;
      }

      if (method === 'GET' && pathname === '/api/mcp/resource') {
        sendJson(res, 200, { location: loc, data: [] });
        return;
      }

      if (method === 'GET' && pathname === '/api/project') {
        sendJson(res, 200, await runtime.listProjects(directory));
        return;
      }

      if (method === 'GET' && pathname === '/api/location') {
        sendJson(res, 200, runtime.getLocation(directory));
        return;
      }

      if (method === 'GET' && pathname === '/api/vcs') {
        sendJson(res, 200, { location: loc, data: await runtime.getVcs(directory) });
        return;
      }

      if (method === 'GET' && (pathname === '/api/file/find' || pathname === '/api/fs/find')) {
        const q = url.searchParams.get('query') || '';
        sendJson(res, 200, { location: loc, data: await runtime.findFiles(q, directory) });
        return;
      }

      if (method === 'POST' && pathname === '/api/vcs/init') {
        await runtime.initVcs(directory);
        sendNoContent(res);
        return;
      }

      if (method === 'GET' && pathname === '/api/command') {
        sendJson(res, 200, { location: loc, data: runtime.listCommands() });
        return;
      }

      const skillFileMatch = pathname.match(/^\/api\/experimental\/skill\/([^/]+)\/file(?:\/(.*))?$/);
      if (skillFileMatch && method === 'GET') {
        const skillID = decodeURIComponent(skillFileMatch[1]);
        const relPath = skillFileMatch[2] ? decodeURIComponent(skillFileMatch[2]) : 'SKILL.md';
        const content = await runtime.readSkillFile(skillID, relPath, directory);
        sendText(res, 200, content);
        return;
      }

      const mcpActionMatch = pathname.match(/^\/api\/experimental\/mcp\/([^/]+)\/(connect|disconnect)$/);
      if (mcpActionMatch && method === 'POST') {
        const serverName = decodeURIComponent(mcpActionMatch[1]);
        if (mcpActionMatch[2] === 'connect') await runtime.connectMcpServer(serverName);
        else await runtime.disconnectMcpServer(serverName);
        sendNoContent(res);
        return;
      }

      if (method === 'POST' && pathname === '/api/experimental/generate/text') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { data: await runtime.generateText({ ...body, directory }) });
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/usage/limits') {
        sendJson(res, 200, { location: loc, data: null });
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/session/stats') {
        sendJson(res, 200, { data: runtime.getSessionStats() });
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/automation') {
        sendJson(res, 200, { data: [] });
        return;
      }

      const instrListMatch = pathname.match(/^\/api\/experimental\/session\/([^/]+)\/instructions\/entries$/);
      if (instrListMatch && method === 'GET') {
        sendJson(res, 200, { data: runtime.listSessionInstructions(decodeURIComponent(instrListMatch[1])) });
        return;
      }

      const instrMatch = pathname.match(/^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/);
      if (instrMatch) {
        const sid = decodeURIComponent(instrMatch[1]);
        const key = decodeURIComponent(instrMatch[2]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          runtime.putSessionInstruction(sid, key, body.value ?? '');
          sendNoContent(res);
          return;
        }
        if (method === 'DELETE') {
          runtime.deleteSessionInstruction(sid, key);
          sendNoContent(res);
          return;
        }
      }

      if (method === 'GET' && (pathname === '/api/integration' || pathname === '/api/shell' || pathname === '/api/pty' || pathname === '/api/websearch/provider' || pathname === '/api/worktree' || pathname === '/api/reference')) {
        sendJson(res, 200, { location: loc, data: [] });
        return;
      }

      if (method === 'GET' && pathname === '/api/credential') {
        sendJson(res, 200, { data: [] });
        return;
      }

      if (method === 'GET' && pathname === '/api/permission/saved') {
        sendJson(res, 200, { data: [] });
        return;
      }

      if (method === 'GET' && pathname === '/api/config/shell') {
        sendJson(res, 200, []);
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/job') {
        sendJson(res, 200, { data: [] });
        return;
      }

      if (method === 'POST' && /^\/api\/experimental\/job\/[^/]+\/cancel$/.test(pathname)) {
        sendNoContent(res);
        return;
      }

      if (method === 'POST' && pathname === '/api/experimental/fs/write') {
        const filePath = url.searchParams.get('path') || '';
        const buf = await readRawBody(req);
        const written = await runtime.writeTempFile(filePath, buf, directory);
        sendJson(res, 200, { location: loc, data: written });
        return;
      }

      if ((method === 'POST' || method === 'DELETE') && pathname === '/api/experimental/fs/watch') {
        sendNoContent(res);
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/migration/v1') {
        sendJson(res, 200, { status: 'completed', migrated: 0 });
        return;
      }

      if (method === 'GET' && pathname === '/api/experimental/flag') {
        sendJson(res, 200, {});
        return;
      }

      const assetMatch = pathname.match(/^\/api\/experimental\/session\/([^/]+)\/asset$/);
      if (assetMatch && method === 'GET') {
        sendJson(res, 200, { data: [] });
        return;
      }

      const waitMatch = pathname.match(/^\/api\/experimental\/session\/([^/]+)\/wait$/);
      if (waitMatch && method === 'POST') {
        sendNoContent(res);
        return;
      }

      const shellMatch = pathname.match(/^\/api\/shell\/([^/]+)(?:\/output)?$/);
      if (shellMatch) {
        if (method === 'DELETE' && !pathname.endsWith('/output')) {
          sendNoContent(res);
          return;
        }
        if (method === 'GET') {
          throw new BridgeHttpError(404, 'ShellNotFoundError', `Shell not found: ${decodeURIComponent(shellMatch[1])}`);
        }
      }

      if (pathname === '/api/debug/location') {
        if (method === 'GET') {
          sendJson(res, 200, [loc]);
          return;
        }
        if (method === 'DELETE') {
          sendNoContent(res);
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/permission/request') {
        sendJson(res, 200, { location: loc, data: runtime.listPermissions() });
        return;
      }

      if (method === 'GET' && pathname === '/api/form') {
        sendJson(res, 200, { location: loc, data: runtime.listForms() });
        return;
      }

      if (method === 'GET' && pathname === '/api/session/active') {
        sendJson(res, 200, { data: runtime.getActiveSessions() });
        return;
      }

      if (pathname === '/api/session') {
        if (method === 'GET') {
          const limit = Number(url.searchParams.get('limit') || 100);
          const cursor = url.searchParams.get('cursor') || undefined;
          const search = url.searchParams.get('search') || undefined;
          const order = url.searchParams.get('order') || undefined;
          const archivedParam = url.searchParams.get('archived');
          const archived = archivedParam === 'true' ? true : archivedParam === 'false' ? false : undefined;
          const parentID = url.searchParams.has('parentID') ? (url.searchParams.get('parentID') || null) : undefined;
          sendJson(res, 200, await runtime.listSessions({ directory, limit, cursor, search, archived, parentID, order }));
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const session = await runtime.createSession(body, directory);
          sendJson(res, 200, { data: session });
          return;
        }
      }

      const sessionMatch = pathname.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/);
      if (sessionMatch) {
        const sessionID = decodeURIComponent(sessionMatch[1]);
        const sub = sessionMatch[2] || '';

        if (!sub) {
          if (method === 'GET') {
            sendJson(res, 200, { data: await runtime.getSession(sessionID) });
            return;
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            await runtime.updateSession(sessionID, body);
            sendNoContent(res);
            return;
          }
          if (method === 'DELETE') {
            await runtime.deleteSession(sessionID);
            sendNoContent(res);
            return;
          }
        }

        if (sub === 'archive' && method === 'POST') {
          await runtime.archiveSession(sessionID, true);
          sendNoContent(res);
          return;
        }
        if (sub === 'unarchive' && method === 'POST') {
          await runtime.archiveSession(sessionID, false);
          sendNoContent(res);
          return;
        }
        if (sub === 'view' && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.viewSession(sessionID, Number(body.idle ?? Date.now()));
          sendNoContent(res);
          return;
        }
        if (sub === 'model' && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.switchSessionModel(sessionID, body.model);
          sendNoContent(res);
          return;
        }
        if (sub === 'agent' && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.switchSessionAgent(sessionID, body.agent);
          sendNoContent(res);
          return;
        }
        if (sub === 'message' && method === 'GET') {
          const limitParam = url.searchParams.get('limit');
          const limit = limitParam !== null ? Number(limitParam) : undefined;
          const order = url.searchParams.get('order') || undefined;
          const cursor = url.searchParams.get('cursor') || undefined;
          const typeParams = url.searchParams.getAll('type').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
          sendJson(res, 200, await runtime.getSessionMessages(sessionID, {
            limit,
            order,
            cursor,
            type: typeParams.length > 0 ? typeParams : undefined,
          }));
          return;
        }
        if (sub === 'context' && method === 'GET') {
          sendJson(res, 200, { data: await runtime.getSessionContext(sessionID) });
          return;
        }
        const msgMatch = sub.match(/^message\/([^/]+)$/);
        if (msgMatch && method === 'GET') {
          sendJson(res, 200, { data: await runtime.getSessionMessage(sessionID, decodeURIComponent(msgMatch[1])) });
          return;
        }
        if (sub === 'inbox' && method === 'GET') {
          sendJson(res, 200, { data: [] });
          return;
        }
        if (/^inbox\/[^/]+$/.test(sub) && (method === 'DELETE' || method === 'PATCH')) {
          sendNoContent(res);
          return;
        }
        if (sub === 'background' && method === 'POST') {
          sendNoContent(res);
          return;
        }
        if (sub === 'synthetic' && method === 'POST') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { data: await runtime.addSynthetic(sessionID, body, directory) });
          return;
        }
        if (sub === 'prompt' && method === 'POST') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { data: await runtime.sendPrompt(sessionID, body, directory) });
          return;
        }
        if (sub === 'interrupt' && method === 'POST') {
          sendJson(res, 200, await runtime.interruptSession(sessionID));
          return;
        }
        if (sub === 'diff' && method === 'GET') {
          sendJson(res, 200, { data: runtime.getSessionDiff(sessionID) });
          return;
        }
        if (sub === 'compact' && method === 'POST') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { data: await runtime.compactSession(sessionID, body) });
          return;
        }
        if (sub === 'fork' && method === 'POST') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { data: await runtime.forkSession(sessionID, body) });
          return;
        }
        if (sub === 'revert/stage' && method === 'POST') {
          const body = await readJsonBody(req);
          sendJson(res, 200, { data: runtime.stageRevert(sessionID, body) });
          return;
        }
        if (sub === 'revert/conversation-only' && method === 'POST') {
          const body = await readJsonBody(req);
          const revert = runtime.conversationOnlyRevert(sessionID, body);
          if (revert === null) sendNoContent(res);
          else sendJson(res, 200, { data: revert });
          return;
        }
        if ((sub === 'revert/clear' && method === 'POST') || (sub === 'revert' && method === 'DELETE')) {
          runtime.clearRevert(sessionID);
          sendNoContent(res);
          return;
        }
        if (sub === 'revert/commit' && method === 'POST') {
          await runtime.commitRevert(sessionID);
          sendNoContent(res);
          return;
        }
        if (sub === 'move' && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.moveSession(sessionID, body);
          sendNoContent(res);
          return;
        }
        if (sub === 'shell' && method === 'POST') {
          const body = await readJsonBody(req);
          await runtime.runSessionShell(sessionID, body, directory);
          sendNoContent(res);
          return;
        }
        if (sub === 'command' && method === 'POST') {
          const body = await readJsonBody(req);
          await runtime.runSessionCommand(sessionID, body, directory);
          sendNoContent(res);
          return;
        }
        if (sub === 'generate' && method === 'POST') {
          const body = await readJsonBody(req);
          const gen = await runtime.generateText({ prompt: body.prompt, directory });
          sendJson(res, 200, {
            data: {
              ...gen,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              cost: 0,
            },
          });
          return;
        }

        if (sub === 'permission' && method === 'GET') {
          sendJson(res, 200, { data: runtime.listSessionPermissions(sessionID) });
          return;
        }
        const permGetMatch = sub.match(/^permission\/([^/]+)$/);
        if (permGetMatch && method === 'GET') {
          sendJson(res, 200, { data: runtime.getPermission(sessionID, decodeURIComponent(permGetMatch[1])) });
          return;
        }
        const permReplyMatch = sub.match(/^permission\/([^/]+)\/reply$/);
        if (permReplyMatch && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.replyPermission(sessionID, decodeURIComponent(permReplyMatch[1]), body);
          sendNoContent(res);
          return;
        }

        if (sub === 'form' && method === 'GET') {
          sendJson(res, 200, { data: runtime.listSessionForms(sessionID) });
          return;
        }
        const formGetMatch = sub.match(/^form\/([^/]+)$/);
        if (formGetMatch && method === 'GET') {
          sendJson(res, 200, { data: runtime.getForm(sessionID, decodeURIComponent(formGetMatch[1])) });
          return;
        }
        const formReplyMatch = sub.match(/^form\/([^/]+)\/reply$/);
        if (formReplyMatch && method === 'POST') {
          const body = await readJsonBody(req);
          runtime.replyForm(sessionID, decodeURIComponent(formReplyMatch[1]), body);
          sendNoContent(res);
          return;
        }
        const formCancelMatch = sub.match(/^form\/([^/]+)\/cancel$/);
        if (formCancelMatch && method === 'POST') {
          runtime.cancelForm(sessionID, decodeURIComponent(formCancelMatch[1]));
          sendNoContent(res);
          return;
        }
        const formDeleteMatch = sub.match(/^form\/([^/]+)$/);
        if (formDeleteMatch && method === 'DELETE') {
          runtime.cancelForm(sessionID, decodeURIComponent(formDeleteMatch[1]));
          sendNoContent(res);
          return;
        }
      }

      sendJson(res, 404, { _tag: 'InvalidRequestError', message: `Route not found: ${method} ${pathname}` });
    } catch (error) {
      if (error instanceof BridgeHttpError) {
        sendJson(res, error.status, { _tag: error.tag, message: error.message, ...(error.extra || {}) });
        return;
      }
      sendJson(res, 500, {
        _tag: 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
};
