import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapApprovalToPermission,
  mapCodexTokenUsage,
  mapFormAnswerToCodex,
  mapMcpServerStatus,
  mapModels,
  mapPermissionReplyToCodex,
  mapProviders,
  mapSkillList,
  mapThreadToSession,
  mapToolItem,
  mapTurnsToMessages,
  mapUserInputToForm,
  normalizeDirectory,
  resolveDefaultModel,
  resolveLastTurnIdBeforeMessage,
  resolveTurnIdForMessage,
  toMs,
} from '../lib/protocol-mapper.mjs';

describe('protocol-mapper', () => {
  it('converts Unix seconds to milliseconds', () => {
    assert.equal(toMs(1700000000), 1700000000000);
    assert.equal(toMs(1700000000123), 1700000000123);
  });

  it('normalizes directories without stripping drive roots', () => {
    assert.equal(normalizeDirectory('D:\\code\\repo\\'), 'D:\\code\\repo');
    assert.equal(normalizeDirectory('C:\\'), 'C:/');
    assert.equal(normalizeDirectory('/repo/app/'), '/repo/app');
  });

  it('maps providers, models with reasoning variants, and resolves default', () => {
    const providers = mapProviders({ data: [{ id: 'custom', name: 'My Codex' }] });
    assert.equal(providers[0].id, 'custom');
    assert.equal(providers[0].name, 'My Codex');

    const models = mapModels({
      data: [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT 6.3 Astra',
          hidden: false,
          isDefault: true,
          inputModalities: ['text', 'image'],
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
        },
        { id: 'hidden-model', hidden: true },
      ],
    }, { providerID: 'custom' });

    assert.equal(models.length, 1);
    assert.equal(models[0].providerID, 'custom');
    assert.deepEqual(models[0].variants.map((v) => v.id), ['low', 'high']);

    const def = resolveDefaultModel(models, { config: { model: 'gpt-6.3-astra' } });
    assert.equal(def?.id, 'gpt-6.3-astra');
  });

  it('maps thread to OpenCode SessionInfo with ms timestamps', () => {
    const session = mapThreadToSession({
      id: 'thr_123',
      cwd: 'D:\\repo\\app',
      createdAt: 1700000000,
      updatedAt: 1700000010,
      modelProvider: 'custom',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      preview: 'Fix bug',
    });
    assert.equal(session.id, 'thr_123');
    assert.equal(session.location.directory, 'D:\\repo\\app');
    assert.equal(session.time.created, 1700000000000);
    assert.equal(session.time.updated, 1700000010000);
    assert.equal(session.model.variant, 'high');
    assert.equal(session.title, 'Fix bug');
  });

  it('maps commandExecution and fileChange items to shell and patch tools', () => {
    const shell = mapToolItem({
      type: 'commandExecution',
      id: 'cmd_1',
      command: 'git status',
      cwd: '/repo',
      status: 'completed',
      exitCode: 0,
      aggregatedOutput: 'clean',
    });
    assert.equal(shell.name, 'shell');
    assert.equal(shell.state.status, 'completed');
    assert.equal(shell.state.content[0].text, 'clean');

    const patch = mapToolItem({
      type: 'fileChange',
      id: 'fc_1',
      status: 'completed',
      changes: [{ path: 'src/a.ts', kind: 'update', diff: '+hello' }],
    });
    assert.equal(patch.name, 'patch');
    assert.equal(patch.state.metadata.files[0].file, 'src/a.ts');
    assert.equal(patch.state.metadata.files[0].status, 'modified');
  });

  it('maps turns to user and assistant messages', () => {
    const messages = mapTurnsToMessages({
      id: 'thr_1',
      createdAt: 1700000000,
      modelProvider: 'openai',
      model: 'gpt-5',
      turns: [
        {
          id: 'turn_1',
          status: 'completed',
          startedAt: 1700000001,
          completedAt: 1700000005,
          items: [
            { type: 'userMessage', id: 'u1', clientId: 'msg_u1', content: [{ type: 'text', text: 'hi' }] },
            { type: 'reasoning', id: 'r1', summary: ['thinking'], content: [] },
            { type: 'agentMessage', id: 'a1', text: 'hello!' },
          ],
        },
      ],
    });
    assert.equal(messages.length, 2);
    assert.equal(messages[0].type, 'user');
    assert.equal(messages[0].id, 'msg_u1');
    assert.equal(messages[1].type, 'assistant');
    assert.deepEqual(messages[1].model, { providerID: 'openai', id: 'gpt-5' });
    assert.equal(messages[1].content.length, 2);
  });

  it('resolves turn IDs for revert and fork boundaries', () => {
    const thread = {
      turns: [
        { id: 't1', items: [{ type: 'userMessage', id: 'u1', clientId: 'msg_u1' }] },
        { id: 't2', items: [{ type: 'userMessage', id: 'u2', clientId: 'msg_u2' }] },
      ],
    };
    assert.equal(resolveTurnIdForMessage(thread, 'msg_u2'), 't2');
    assert.equal(resolveTurnIdForMessage(thread, 'msg_turn_t1'), 't1');
    assert.equal(resolveLastTurnIdBeforeMessage(thread, 'msg_u2'), 't1');
    assert.equal(resolveLastTurnIdBeforeMessage(thread, 'msg_u1'), undefined);
  });

  it('maps skills and MCP server status', () => {
    const skills = mapSkillList({
      data: [{
        cwd: '/repo',
        skills: [
          { name: 'deploy', description: 'Deploy app', path: '/repo/.agents/skills/deploy/SKILL.md', scope: 'repo', enabled: true },
          { name: 'deploy', description: 'Duplicate', path: '/home/.codex/skills/deploy/SKILL.md', scope: 'user', enabled: true },
        ],
      }],
    });
    assert.equal(skills.length, 1);
    assert.equal(skills[0].id, 'deploy');

    assert.deepEqual(mapMcpServerStatus({ name: 'fs', tools: { read: {} } }).status, { status: 'connected' });
    assert.deepEqual(mapMcpServerStatus({ name: 'bad', toolsError: 'boom' }).status, { status: 'failed', error: 'boom' });
    assert.deepEqual(mapMcpServerStatus({ name: 'off', authStatus: 'notLoggedIn' }).status, { status: 'needs_auth', error: 'Authentication required' });
  });

  it('maps token usage, approvals, and user input forms', () => {
    const tokens = mapCodexTokenUsage({
      total: { inputTokens: 100, outputTokens: 20, reasoningOutputTokens: 5, cachedInputTokens: 50 },
    });
    assert.deepEqual(tokens, { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } });

    const perm = mapApprovalToPermission(9, 'item/commandExecution/requestApproval', {
      threadId: 'thr_1',
      command: 'rm -rf tmp',
      reason: 'Need cleanup',
    });
    assert.equal(perm.permission.action, 'shell');
    assert.deepEqual(mapPermissionReplyToCodex(perm, 'always'), { decision: 'acceptForSession' });

    const form = mapUserInputToForm(10, {
      threadId: 'thr_1',
      questions: [{ id: 'q1', header: 'Choice', question: 'Pick one', options: [{ label: 'A', description: 'Opt A' }] }],
    });
    assert.equal(form.form.fields[0].key, 'q1');
    assert.deepEqual(mapFormAnswerToCodex({ q1: 'A' }), { answers: { q1: { answers: ['A'] } } });
  });
});
