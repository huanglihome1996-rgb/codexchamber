import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CodexRpcClient } from '../lib/codex-rpc.mjs';
import { OpenCodeEventBus } from '../lib/event-bus.mjs';
import { CodexBridgeRuntime } from '../lib/bridge-runtime.mjs';
import { createBridgeHttpServer } from '../lib/http-server.mjs';

const createFakeTransport = (handler) => {
  let onMessage = null;
  let onExit = null;
  return {
    send(line) {
      const msg = JSON.parse(line);
      handler(msg, (reply) => onMessage?.(JSON.stringify(reply)));
    },
    onMessage(fn) { onMessage = fn; },
    onExit(fn) { onExit = fn; },
    emitNotification(method, params) {
      onMessage?.(JSON.stringify({ method, params }));
    },
    emitServerRequest(id, method, params) {
      onMessage?.(JSON.stringify({ id, method, params }));
    },
    close() { onExit?.({ code: 0, signal: null }); },
  };
};

describe('bridge-server integration', () => {
  let server;
  let eventBus;
  let rpc;

  afterEach(async () => {
    eventBus?.close();
    if (server) await new Promise((r) => server.close(r));
    rpc?.close();
  });

  it('serves OpenCode 2.x endpoints, SSE stream, approvals, forms, and interrupt', async () => {
    const rpcCalls = [];
    const rpcReplies = [];
    let transport;

    transport = createFakeTransport((msg, reply) => {
      if (msg.method) rpcCalls.push(msg.method);
      if (!msg.method && msg.id !== undefined) {
        rpcReplies.push(msg);
        return;
      }
      switch (msg.method) {
        case 'initialize':
          reply({ id: msg.id, result: { codexHome: '/tmp/codex', userAgent: 'codexchamber' } });
          break;
        case 'modelProvider/list':
          reply({ id: msg.id, result: { data: [{ id: 'openai', name: 'OpenAI' }], defaultProviderId: 'openai' } });
          break;
        case 'model/list':
          reply({ id: msg.id, result: { data: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } });
          break;
        case 'config/read':
          reply({ id: msg.id, result: { config: { model: 'gpt-5' } } });
          break;
        case 'thread/start':
          reply({ id: msg.id, result: { thread: { id: 'thr_1', cwd: '/repo', createdAt: 1700000000, updatedAt: 1700000000 } } });
          break;
        case 'turn/start':
          reply({ id: msg.id, result: { turn: { id: 'turn_1', status: 'inProgress', items: [] } } });
          setImmediate(() => {
            transport.emitNotification('turn/started', { threadId: 'thr_1', turn: { id: 'turn_1' } });
            transport.emitNotification('item/started', { threadId: 'thr_1', item: { id: 'r_1', type: 'reasoning' } });
            transport.emitNotification('item/reasoning/textDelta', { threadId: 'thr_1', itemId: 'r_1', delta: 'thinking...' });
            transport.emitNotification('item/completed', { threadId: 'thr_1', item: { id: 'r_1', type: 'reasoning', content: ['thinking...'] } });
            transport.emitNotification('item/started', { threadId: 'thr_1', item: { id: 't_1', type: 'commandExecution', command: 'ls' } });
            transport.emitServerRequest(99, 'item/commandExecution/requestApproval', { threadId: 'thr_1', itemId: 't_1', command: 'ls' });
            transport.emitServerRequest(100, 'item/tool/requestUserInput', { threadId: 'thr_1', itemId: 'u_1', isBlocking: true, questions: [{ id: 'q1', header: 'Env', question: 'Which env?' }] });
            transport.emitNotification('item/agentMessage/delta', { threadId: 'thr_1', itemId: 'm_1', delta: 'Done!' });
            transport.emitNotification('item/completed', { threadId: 'thr_1', item: { id: 'm_1', type: 'agentMessage', text: 'Done!' } });
            transport.emitNotification('thread/tokenUsage/updated', { threadId: 'thr_1', tokenUsage: { total: { inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 2, cachedInputTokens: 0 } } });
            transport.emitNotification('turn/completed', { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } });
          });
          break;
        case 'turn/interrupt':
          reply({ id: msg.id, result: {} });
          break;
        default:
          reply({ id: msg.id, result: {} });
      }
    });

    rpc = new CodexRpcClient({ transport });
    await rpc.start();
    eventBus = new OpenCodeEventBus();
    const runtime = new CodexBridgeRuntime({ rpc, eventBus, defaultDirectory: '/repo' });
    server = createBridgeHttpServer({ runtime, eventBus, password: 'secret' });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Basic ${Buffer.from('opencode:secret').toString('base64')}`,
      'Content-Type': 'application/json',
      'x-opencode-directory': encodeURIComponent('/repo'),
    };

    const unauth = await fetch(`${base}/api/info`);
    assert.equal(unauth.status, 401);

    const info = await fetch(`${base}/api/info`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(info.version, '2.6.6');

    const plugins = await fetch(`${base}/api/plugin`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(plugins.data.length, 1);

    // Connect SSE
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/event`, { headers: authHeaders, signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const receivedEvents = [];

    const readLoop = (async () => {
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) receivedEvents.push(JSON.parse(dataLine.slice(5).trim()));
        }
        if (receivedEvents.some((e) => e.type === 'session.execution.succeeded')) break;
      }
    })();

    const created = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Test' }),
    }).then((r) => r.json());
    assert.equal(created.data.id, 'thr_1');

    const promptRes = await fetch(`${base}/api/session/thr_1/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'msg_1', text: 'hello' }),
    });
    assert.equal(promptRes.status, 200);

    await readLoop;
    sseController.abort();

    const types = receivedEvents.map((e) => e.type);
    assert.ok(types.includes('server.connected'));
    assert.ok(types.includes('session.execution.started'));
    assert.ok(types.includes('session.step.first-token'));
    assert.ok(types.includes('session.reasoning.delta'));
    assert.ok(types.includes('session.text.delta'));
    assert.ok(types.includes('permission.asked'));
    assert.ok(types.includes('form.created'));
    assert.ok(types.includes('session.usage.updated'));
    assert.ok(types.includes('session.execution.succeeded'));

    // Reply to permission and form
    const permReply = await fetch(`${base}/api/session/thr_1/permission/per_99/reply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'once' }),
    });
    assert.equal(permReply.status, 204);

    const formReply = await fetch(`${base}/api/session/thr_1/form/frm_100/reply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ answer: { q1: 'prod' } }),
    });
    assert.equal(formReply.status, 204);

    assert.deepEqual(rpcReplies.find((r) => r.id === 99)?.result, { decision: 'accept' });
    assert.deepEqual(rpcReplies.find((r) => r.id === 100)?.result, { answers: { q1: { answers: ['prod'] } } });
    assert.ok(rpcCalls.includes('turn/start'));
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('bridge-server Phase 2 routes', () => {
  let server;
  let eventBus;
  let rpc;

  afterEach(async () => {
    eventBus?.close();
    if (server) await new Promise((r) => server.close(r));
    rpc?.close();
  });

  it('supports skills, MCP control, config write, revert, fork, compact, move, shell, command, and ephemeral generate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-p2-'));
    const skillDir = path.join(tmpDir, 'skills', 'deploy');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFile, '# Deploy Skill\nRun deploy.', 'utf8');

    const rpcCalls = [];
    let transport;

    transport = createFakeTransport((msg, reply) => {
      if (msg.method) rpcCalls.push({ method: msg.method, params: msg.params });
      if (!msg.method && msg.id !== undefined) return;
      switch (msg.method) {
        case 'initialize':
          reply({ id: msg.id, result: { codexHome: tmpDir, userAgent: 'codexchamber' } });
          break;
        case 'modelProvider/list':
          reply({ id: msg.id, result: { data: [{ id: 'openai', name: 'OpenAI' }], defaultProviderId: 'openai' } });
          break;
        case 'model/list':
          reply({ id: msg.id, result: { data: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true }] } });
          break;
        case 'config/read':
          reply({ id: msg.id, result: { config: { model: 'gpt-5' } } });
          break;
        case 'skills/list':
          reply({ id: msg.id, result: { data: [{ cwd: tmpDir, skills: [{ name: 'deploy', description: 'Deploy', path: skillFile, scope: 'repo', enabled: true }] }] } });
          break;
        case 'thread/read':
          reply({
            id: msg.id,
            result: {
              thread: {
                id: msg.params.threadId,
                cwd: tmpDir,
                createdAt: 1700000000,
                updatedAt: 1700000000,
                turns: [
                  { id: 't1', status: 'completed', items: [{ type: 'userMessage', id: 'u1', clientId: 'msg_1', content: [{ type: 'text', text: 'first' }] }] },
                  { id: 't2', status: 'completed', items: [{ type: 'userMessage', id: 'u2', clientId: 'msg_2', content: [{ type: 'text', text: 'second' }] }] },
                ],
              },
            },
          });
          break;
        case 'thread/start':
          reply({ id: msg.id, result: { thread: { id: 'thr_eph_1', ephemeral: Boolean(msg.params.ephemeral), cwd: tmpDir, createdAt: 1700000000, updatedAt: 1700000000 } } });
          break;
        case 'turn/start':
          reply({ id: msg.id, result: { turn: { id: 'turn_eph_1', status: 'inProgress', items: [] } } });
          if (msg.params.threadId === 'thr_eph_1') {
            setImmediate(() => {
              transport.emitNotification('item/agentMessage/delta', { threadId: 'thr_eph_1', itemId: 'm_e', delta: 'Short Title' });
              transport.emitNotification('item/completed', { threadId: 'thr_eph_1', item: { id: 'm_e', type: 'agentMessage', text: 'Short Title' } });
              transport.emitNotification('turn/completed', { threadId: 'thr_eph_1', turn: { id: 'turn_eph_1', status: 'completed' } });
            });
          }
          break;
        case 'thread/fork':
          reply({ id: msg.id, result: { thread: { id: 'thr_fork_1', cwd: tmpDir, createdAt: 1700000000, updatedAt: 1700000000 } } });
          break;
        case 'thread/shellCommand':
          reply({ id: msg.id, result: { exitCode: 0, stdout: 'ok\n', stderr: '' } });
          break;
        default:
          reply({ id: msg.id, result: {} });
      }
    });

    rpc = new CodexRpcClient({ transport });
    await rpc.start();
    eventBus = new OpenCodeEventBus();
    const runtime = new CodexBridgeRuntime({ rpc, eventBus, defaultDirectory: tmpDir });
    server = createBridgeHttpServer({ runtime, eventBus });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json', 'x-opencode-directory': encodeURIComponent(tmpDir) };

    // 1. /openapi.json & ?types=image
    const openapi = await fetch(`${base}/openapi.json`).then((r) => r.json());
    assert.ok(openapi.paths['/api/session/{sessionID}/revert/conversation-only'].post);

    const imgModels = await fetch(`${base}/api/model?types=image`, { headers }).then((r) => r.json());
    assert.deepEqual(imgModels.data, []);

    // 2. Skill file read & traversal guard
    const skillBody = await fetch(`${base}/api/experimental/skill/deploy/file/SKILL.md`, { headers }).then((r) => r.text());
    assert.ok(skillBody.includes('Deploy Skill'));
    const traversal = await fetch(`${base}/api/experimental/skill/deploy/file/%2e%2e%2f%2e%2e%2fsecret.txt`, { headers });
    assert.equal(traversal.status, 400);

    // 3. MCP connect/disconnect & Config PATCH
    assert.equal((await fetch(`${base}/api/experimental/mcp/fs/connect`, { method: 'POST', headers })).status, 204);
    assert.equal((await fetch(`${base}/api/config`, { method: 'PATCH', headers, body: JSON.stringify({ model: 'openai/gpt-5' }) })).status, 204);
    assert.ok(rpcCalls.some((c) => c.method === 'config/mcpServer/reload'));
    assert.ok(rpcCalls.some((c) => c.method === 'config/value/write' && c.params.keyPath === 'model'));

    // 4. Revert stage, 409 conflict on conversation-only, clear, and commit
    assert.equal((await fetch(`${base}/api/session/thr_1/revert/stage`, { method: 'POST', headers, body: JSON.stringify({ messageID: 'msg_2' }) })).status, 200);
    const conflict = await fetch(`${base}/api/session/thr_1/revert/conversation-only`, { method: 'POST', headers, body: JSON.stringify({ messageID: 'msg_2' }) });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'openchamber:staged-file-revert');
    assert.equal((await fetch(`${base}/api/session/thr_1/revert/commit`, { method: 'POST', headers })).status, 204);
    assert.ok(rpcCalls.some((c) => c.method === 'thread/revert' && c.params.beforeTurnId === 't2'));

    // 5. Fork with before boundary, compact, move, shell, command(review)
    const forked = await fetch(`${base}/api/session/thr_1/fork`, { method: 'POST', headers, body: JSON.stringify({ before: 'msg_2' }) }).then((r) => r.json());
    assert.equal(forked.data.id, 'thr_fork_1');
    assert.ok(rpcCalls.some((c) => c.method === 'thread/fork' && c.params.lastTurnId === 't1'));

    assert.equal((await fetch(`${base}/api/session/thr_1/compact`, { method: 'POST', headers, body: JSON.stringify({}) })).status, 200);
    assert.equal((await fetch(`${base}/api/session/thr_1/move`, { method: 'POST', headers, body: JSON.stringify({ directory: tmpDir }) })).status, 204);
    assert.equal((await fetch(`${base}/api/session/thr_1/shell`, { method: 'POST', headers, body: JSON.stringify({ command: 'echo ok' }) })).status, 204);
    assert.equal((await fetch(`${base}/api/session/thr_1/command`, { method: 'POST', headers, body: JSON.stringify({ name: 'review', text: 'check' }) })).status, 204);
    assert.ok(rpcCalls.some((c) => c.method === 'review/start'));

    // 6. Ephemeral generate/text
    const gen = await fetch(`${base}/api/experimental/generate/text`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'Name this session' }),
    }).then((r) => r.json());
    assert.equal(gen.data.text, 'Short Title');

    // 7. Real @opencode/client 2.6.6 SDK contract check (when installed in monorepo)
    const { OpenCode } = await import('@opencode/client');
    const sdk = OpenCode.make({
      baseUrl: base,
      headers: { 'x-opencode-directory': encodeURIComponent(tmpDir) },
    });
    const modelsRes = await sdk.model.list();
    assert.ok(Array.isArray(modelsRes.data) && modelsRes.data.length > 0);
    assert.ok(Array.isArray(modelsRes.data[0].cost));
    assert.ok(modelsRes.data[0].cost.find((e) => !e.tier));
    assert.equal(typeof modelsRes.data[0].time.released, 'number');

    const providersRes = await sdk.provider.list();
    assert.ok(Array.isArray(providersRes.data) && typeof providersRes.data[0].package === 'string');

    const agentsRes = await sdk.agent.list();
    assert.ok(Array.isArray(agentsRes.data) && Array.isArray(agentsRes.data[0].permissions));

    const creds = await sdk.credential.list();
    assert.ok(Array.isArray(creds));

    const automations = await sdk.experimental.automation.list();
    assert.ok(Array.isArray(automations));

    const limits = await sdk.experimental.usage.limits();
    assert.equal(limits.data, null);

    const stats = await sdk.experimental.session.stats();
    assert.equal(stats.tools.mode, 'none');

    const genSdk = await sdk.experimental.generate.text({ prompt: 'Name this session' });
    assert.equal(genSdk.text, 'Short Title');

    const diffSdk = await sdk.session.diff({ sessionID: 'thr_1' });
    assert.ok(Array.isArray(diffSdk));

    const inboxSdk = await sdk.session.inbox.list({ sessionID: 'thr_1' });
    assert.ok(Array.isArray(inboxSdk));

    // 8. Client-supplied sessionID alias (draft-first send)
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/event`, { headers, signal: sseController.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const sseEvents = [];
    const readSse = (async () => {
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(5).trim()));
        }
        if (sseEvents.some((e) => e.type === 'session.created' && e.data?.sessionID === 'ses_custom_123')) break;
      }
    })();

    const aliased = await sdk.session.create({ id: 'ses_custom_123', title: 'Draft' });
    assert.equal(aliased.id, 'ses_custom_123');
    transport.emitNotification('thread/started', {
      thread: { id: 'thr_eph_1', cwd: tmpDir, createdAt: 1700000000, updatedAt: 1700000000 },
    });
    await readSse;
    sseController.abort();

    const fetchedAlias = await sdk.session.get({ sessionID: 'ses_custom_123' });
    assert.equal(fetchedAlias.id, 'ses_custom_123');
    const promptAlias = await sdk.session.prompt({ sessionID: 'ses_custom_123', text: 'hello' });
    assert.equal(promptAlias.sessionID, 'ses_custom_123');

    // 9. experimental.job.list returns array (.flatMap works) + cancel
    const jobs = await sdk.experimental.job.list({ status: 'running', kind: 'shell' });
    assert.equal(Array.isArray(jobs), true);
    assert.deepEqual(jobs.flatMap((j) => [j.id]), []);
    await sdk.experimental.job.cancel({ id: 'job_1', quiet: true });

    // 10. auto permission mode: approvalPolicy='never', immediate auto-respond, inheritance, and flush
    await sdk.session.update({
      sessionID: 'ses_custom_123',
      metadata: { permissions: { mode: 'auto' }, openchamber: { lead: { at: 12345 } } },
    });
    await sdk.session.prompt({ sessionID: 'ses_custom_123', text: 'run cmd' });
    const lastTurnStart = rpcCalls.filter((r) => r.method === 'turn/start').at(-1);
    assert.equal(lastTurnStart.params.approvalPolicy, 'never');

    // Simulate Codex sending approval request on auto session -> bridge responds immediately without permission.asked
    transport.emitServerRequest(901, 'item/commandExecution/requestApproval', {
      threadId: 'thr_eph_1',
      command: 'echo hi',
      cwd: tmpDir,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await sdk.permission.request.list()).data.length, 0);

    // 11. Lead instructions via developerInstructions (not userMessage) & synthetic({ resume: true })
    await sdk.experimental.session.instructions.entry.put({
      sessionID: 'ses_custom_123',
      key: 'openchamber.lead',
      value: 'Lead rules here',
    });
    await sdk.session.synthetic({
      sessionID: 'ses_custom_123',
      text: 'User answered digest',
      resume: true,
    });
    const synTurn = rpcCalls.filter((r) => r.method === 'turn/start').at(-1);
    assert.equal(synTurn.params.input.some((i) => i.text?.includes('Lead rules here')), false);
    assert.equal(synTurn.params.input.some((i) => i.text?.includes('User answered digest')), true);

    // 12. session.context, agent.get, provider.get, experimental.file.write, and stubbed endpoints
    const ctx = await sdk.session.context({ sessionID: 'ses_custom_123' });
    assert.equal(Array.isArray(ctx), true);
    const agent = await sdk.agent.get({ agentID: 'build' });
    assert.equal(agent.data.id, 'build');
    const prov = await sdk.provider.get({ providerID: 'openai' });
    assert.equal(prov.data.id, 'openai');
    const written = await sdk.experimental.file.write({ path: 'note.txt', payload: Buffer.from('hello') });
    assert.equal(typeof written.data.path, 'string');
    assert.equal((await sdk.pty.list()).data.length, 0);
    assert.equal((await sdk.websearch.providers()).data.length, 0);
    assert.equal((await sdk.plugin.gui({})).data.length, 0);
    assert.equal((await sdk.plugin.check()).data.length, 1);
    assert.equal((await sdk.mcp.resource.catalog()).data.length, 0);
    assert.equal((await sdk.worktree.list({ projectID: 'proj_1' })).data.length, 0);
    assert.equal((await sdk.reference.list()).data.length, 0);
    await sdk.session.background({ sessionID: 'ses_custom_123' });
    await sdk.session.inbox.cancel({ sessionID: 'ses_custom_123', inboxID: 'inb_1' });

    // 13. session.update({ archived: true/false }) & session.list({ archived })
    await sdk.session.update({ sessionID: 'ses_custom_123', archived: true });
    const archivedSession = await sdk.session.get({ sessionID: 'ses_custom_123' });
    assert.equal(typeof archivedSession.time.archived, 'number');
    const archivedList = await sdk.session.list({ archived: true });
    assert.equal(archivedList.data.every((s) => typeof s.time.archived === 'number'), true);
    await sdk.session.update({ sessionID: 'ses_custom_123', archived: false });
    const unarchivedSession = await sdk.session.get({ sessionID: 'ses_custom_123' });
    assert.equal(unarchivedSession.time.archived, undefined);

    // 14. Persistence across runtime restart
    const runtime2 = new CodexBridgeRuntime({ rpc: rpc2Compat(rpc, tmpDir), eventBus: new OpenCodeEventBus(), defaultDirectory: tmpDir });
    const persistedSession = await runtime2.getSession('ses_custom_123');
    assert.equal(persistedSession.metadata?.openchamber?.lead?.at, 12345);
    assert.equal(persistedSession.metadata?.permissions?.mode, 'auto');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

function rpc2Compat(rpcClient, codexHome) {
  return {
    codexHome,
    on: () => {},
    request: (method, params) => rpcClient.request(method, params),
    respond: () => {},
    respondError: () => {},
  };
}

describe('bridge-server permission/sandbox sync and tool progress throttling', () => {
  let server;
  let eventBus;
  let rpc;

  afterEach(async () => {
    eventBus?.close();
    if (server) await new Promise((r) => server.close(r));
    rpc?.close();
  });

  it('syncs sandbox/approvalPolicy across settings fallback, explicit overrides, agent switches, inheritance, and throttles tool progress', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-perm-'));
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ permissionDefaultMode: 'auto' }), 'utf8');

    const rpcCalls = [];
    let threadCounter = 0;
    let transport;

    transport = createFakeTransport((msg, reply) => {
      if (msg.method) rpcCalls.push({ method: msg.method, params: msg.params });
      if (!msg.method && msg.id !== undefined) return;
      switch (msg.method) {
        case 'initialize':
          reply({ id: msg.id, result: { codexHome: tmpDir, userAgent: 'codexchamber' } });
          break;
        case 'modelProvider/list':
          reply({ id: msg.id, result: { data: [{ id: 'openai', name: 'OpenAI' }], defaultProviderId: 'openai' } });
          break;
        case 'model/list':
          reply({ id: msg.id, result: { data: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true }] } });
          break;
        case 'config/read':
          reply({ id: msg.id, result: { config: { model: 'gpt-5' } } });
          break;
        case 'thread/start': {
          threadCounter += 1;
          reply({ id: msg.id, result: { thread: { id: `thr_p_${threadCounter}`, cwd: tmpDir, createdAt: 1700000000, updatedAt: 1700000000 } } });
          break;
        }
        case 'turn/start':
          reply({ id: msg.id, result: { turn: { id: `turn_${rpcCalls.length}`, status: 'inProgress', items: [] } } });
          break;
        default:
          reply({ id: msg.id, result: {} });
      }
    });

    rpc = new CodexRpcClient({ transport });
    await rpc.start();
    eventBus = new OpenCodeEventBus();
    const runtime = new CodexBridgeRuntime({
      rpc,
      eventBus,
      defaultDirectory: tmpDir,
      openchamberSettingsPath: settingsPath,
      toolProgressThrottleMs: 100,
      toolProgressMaxBytes: 1024,
    });
    server = createBridgeHttpServer({ runtime, eventBus });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json', 'x-opencode-directory': encodeURIComponent(tmpDir) };

    try {
      // 1. New session without metadata.permissions.mode falls back to settings.json permissionDefaultMode='auto'
      const created = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Auto Fallback' }),
      }).then((r) => r.json());
      const sid = created.data.id;
      assert.equal(sid, 'thr_p_1');

      const firstThreadStart = rpcCalls.filter((c) => c.method === 'thread/start').at(-1);
      assert.equal(firstThreadStart.params.approvalPolicy, 'never');
      assert.equal(firstThreadStart.params.sandbox, 'danger-full-access');

      await fetch(`${base}/api/session/${sid}/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'turn 1' }),
      });
      const firstTurnStart = rpcCalls.filter((c) => c.method === 'turn/start').at(-1);
      assert.equal(firstTurnStart.params.approvalPolicy, 'never');
      assert.deepEqual(firstTurnStart.params.sandboxPolicy, { type: 'dangerFullAccess' });

      // 2. Child session created with parentID inherits auto mode
      const child = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Child', parentID: sid }),
      }).then((r) => r.json());
      assert.equal(child.data.id, 'thr_p_2');
      const childThreadStart = rpcCalls.filter((c) => c.method === 'thread/start').at(-1);
      assert.equal(childThreadStart.params.approvalPolicy, 'never');
      assert.equal(childThreadStart.params.sandbox, 'danger-full-access');

      // 3. Switch agent to plan -> readOnly, then back to build -> dangerFullAccess
      await fetch(`${base}/api/session/${sid}/agent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ agent: 'plan' }),
      });
      await fetch(`${base}/api/session/${sid}/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'plan turn' }),
      });
      const planResume = rpcCalls.filter((c) => c.method === 'thread/resume').at(-1);
      assert.equal(planResume.params.sandbox, 'read-only');
      const planTurn = rpcCalls.filter((c) => c.method === 'turn/start').at(-1);
      assert.deepEqual(planTurn.params.sandboxPolicy, { type: 'readOnly' });

      await fetch(`${base}/api/session/${sid}/agent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ agent: 'build' }),
      });
      await fetch(`${base}/api/session/${sid}/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'build turn' }),
      });
      const buildResume = rpcCalls.filter((c) => c.method === 'thread/resume').at(-1);
      assert.equal(buildResume.params.sandbox, 'danger-full-access');
      const buildTurn = rpcCalls.filter((c) => c.method === 'turn/start').at(-1);
      assert.deepEqual(buildTurn.params.sandboxPolicy, { type: 'dangerFullAccess' });

      // 4. Explicit update to 'ask' overrides settings.json default
      await fetch(`${base}/api/session/${sid}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ metadata: { permissions: { mode: 'ask' } } }),
      });
      await fetch(`${base}/api/session/${sid}/synthetic`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'synthetic resume', resume: true }),
      });
      const askResume = rpcCalls.filter((c) => c.method === 'thread/resume').at(-1);
      assert.equal(askResume.params.approvalPolicy, 'on-request');
      assert.equal(askResume.params.sandbox, 'workspace-write');
      const askTurn = rpcCalls.filter((c) => c.method === 'turn/start').at(-1);
      assert.equal(askTurn.params.approvalPolicy, 'on-request');
      assert.deepEqual(askTurn.params.sandboxPolicy, { type: 'workspaceWrite', networkAccess: true });

      // 5. Rapid outputDelta stream is throttled and tail-capped
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/event`, { headers, signal: sseController.signal });
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      const progressEvents = [];
      let doneReading = false;
      const readLoop = (async () => {
        let buf = '';
        while (!doneReading) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            const evt = JSON.parse(dataLine.slice(5).trim());
            if (evt.type === 'session.tool.progress') progressEvents.push(evt);
            if (evt.type === 'session.execution.succeeded') doneReading = true;
          }
        }
      })();

      transport.emitNotification('turn/started', { threadId: sid, turn: { id: 'turn_prog' } });
      transport.emitNotification('item/started', { threadId: sid, item: { id: 'cmd_1', type: 'commandExecution', command: 'seq 200' } });
      const chunk = 'x'.repeat(300);
      for (let i = 0; i < 200; i += 1) {
        transport.emitNotification('item/commandExecution/outputDelta', { threadId: sid, itemId: 'cmd_1', delta: chunk });
      }
      transport.emitNotification('item/completed', { threadId: sid, item: { id: 'cmd_1', type: 'commandExecution', command: 'seq 200', exitCode: 0, aggregatedOutput: 'final' } });
      transport.emitNotification('turn/completed', { threadId: sid, turn: { id: 'turn_prog', status: 'completed' } });

      await readLoop;
      sseController.abort();

      assert.ok(progressEvents.length >= 1 && progressEvents.length < 10, `expected throttled progress events, got ${progressEvents.length}`);
      for (const evt of progressEvents) {
        assert.ok(evt.data.metadata.output.length <= 1024);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
