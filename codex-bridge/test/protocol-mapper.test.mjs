import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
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

  it('sets finite time.completed on settled turns with null completedAt and omits it on inProgress turns', () => {
    const messages = mapTurnsToMessages({
      id: 'thr_1',
      createdAt: 1700000000,
      turns: [
        {
          id: 't_interrupted',
          status: 'interrupted',
          startedAt: 1700000001,
          completedAt: null,
          items: [
            { type: 'userMessage', id: 'u1', clientId: 'msg_u1', content: [{ type: 'text', text: 'hi' }] },
            { type: 'agentMessage', id: 'a1', text: 'partial' },
          ],
        },
        {
          id: 't_running',
          status: 'inProgress',
          startedAt: 1700000010,
          completedAt: null,
          items: [
            { type: 'userMessage', id: 'u2', clientId: 'msg_u2', content: [{ type: 'text', text: 'next' }] },
            { type: 'agentMessage', id: 'a2', text: 'working' },
          ],
        },
      ],
    });
    assert.equal(messages[1].time.completed, 1700000001000);
    assert.equal(messages[1].finish, 'unknown');
    assert.equal(messages[3].time.completed, undefined);
    assert.equal(messages[3].finish, undefined);
  });

  it('maps inProgress tools to running without time.completed, extracts dynamicToolCall contentItems, and maps plan items', () => {
    const cmd = mapToolItem({ id: 'c1', type: 'commandExecution', command: 'npm test', status: 'inProgress', startedAtMs: 1700000000500 });
    assert.equal(cmd.state.status, 'running');
    assert.equal(cmd.time.completed, undefined);
    assert.equal(cmd.time.created, 1700000000500);

    const fc = mapToolItem({ id: 'f1', type: 'fileChange', status: 'inProgress', changes: [{ path: 'a.ts', kind: 'update', diff: '' }] });
    assert.equal(fc.state.status, 'running');
    assert.equal(fc.time.completed, undefined);

    const mcp = mapToolItem({ id: 'm1', type: 'mcpToolCall', server: 'gh', tool: 'issue', status: 'inProgress', arguments: { id: 1 } });
    assert.equal(mcp.state.status, 'running');
    assert.equal(mcp.time.completed, undefined);

    const dynRunning = mapToolItem({ id: 'd1', type: 'dynamicToolCall', tool: 'custom', status: 'inProgress', arguments: { x: 1 } });
    assert.equal(dynRunning.state.status, 'running');
    assert.equal(dynRunning.time.completed, undefined);

    const dynDone = mapToolItem({
      id: 'd2',
      type: 'dynamicToolCall',
      tool: 'custom',
      status: 'completed',
      arguments: {},
      contentItems: [{ type: 'inputText', text: 'line1' }, { type: 'inputText', text: 'line2' }],
    });
    assert.equal(dynDone.state.status, 'completed');
    assert.equal(dynDone.state.content[0].text, 'line1\nline2');

    const messages = mapTurnsToMessages({
      id: 'thr_plan',
      createdAt: 1700000000,
      turns: [{
        id: 't1',
        status: 'completed',
        startedAt: 1700000005,
        completedAt: 1700000006,
        items: [
          { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'plan it' }] },
          { type: 'plan', id: 'p1', text: 'Step 1: do X' },
        ],
      }],
    });
    assert.deepEqual(messages[1].content, [{ type: 'text', text: 'Step 1: do X' }]);
  });

  it('interleaves syntheticMessages chronologically by time.created', () => {
    const messages = mapTurnsToMessages(
      {
        id: 'thr_syn',
        createdAt: 1700000000,
        turns: [
          { id: 't1', status: 'completed', startedAt: 1700000010, completedAt: 1700000011, items: [{ type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 't1' }] }] },
          { id: 't2', status: 'completed', startedAt: 1700000030, completedAt: 1700000031, items: [{ type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 't2' }] }] },
        ],
      },
      {
        syntheticMessages: [
          { id: 'syn_before', type: 'synthetic', time: { created: 1700000005000 }, text: 'before' },
          { id: 'syn_mid', type: 'synthetic', time: { created: 1700000020000 }, text: 'mid' },
          { id: 'syn_after', type: 'synthetic', time: { created: 1700000040000 }, text: 'after' },
        ],
      },
    );
    assert.deepEqual(messages.map((m) => m.id), ['syn_before', 'u1', 'msg_turn_t1', 'syn_mid', 'u2', 'msg_turn_t2', 'syn_after']);
  });

  it('parses unified diffs into FileDiffInfo[] and handles non-base64 data URIs and inbox files', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,2 @@',
      '+line1',
      '+line2',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,1 @@',
      '-old1',
      '-old2',
      '+new1',
      'diff --git a/src/c.ts b/src/c.ts',
      'deleted file mode 100644',
      '--- a/src/c.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n');
    const parsed = parseUnifiedDiffToFileDiffs(diff);
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], { file: 'src/a.ts', patch: parsed[0].patch, additions: 2, deletions: 0, status: 'added' });
    assert.deepEqual(parsed[1], { file: 'src/b.ts', patch: parsed[1].patch, additions: 1, deletions: 2, status: 'modified' });
    assert.deepEqual(parsed[2], { file: 'src/c.ts', patch: parsed[2].patch, additions: 0, deletions: 1, status: 'deleted' });

    const inputs = mapPromptFilesToCodexInputs([
      { uri: 'data:text/plain,hello%20world', name: 'note.txt' },
    ]);
    assert.equal(inputs[0].type, 'text');
    assert.ok(inputs[0].text.includes('hello world'));

    const inbox = mapPromptFilesToInboxFiles([
      { uri: 'data:image/png;base64,AAA', name: 'pic.png' },
    ]);
    assert.deepEqual(inbox, [{ source: { type: 'uri', uri: 'data:image/png;base64,AAA' }, mime: 'image/png', name: 'pic.png' }]);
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
