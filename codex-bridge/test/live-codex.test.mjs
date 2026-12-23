import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servePath = path.resolve(__dirname, '..', 'serve.mjs');

describe('live codex-bridge', () => {
  it('prints OpenCode 2.x compatible version with --version', () => {
    const res = spawnSync(process.execPath, [servePath, '--version'], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0);
    assert.match(res.stdout.trim(), /^2\.\d+\.\d+$/);
  });

  it('starts against real codex app-server and serves /api/info, /api/plugin, /api/model, /api/provider, /api/event', async () => {
    const child = spawn(process.execPath, [servePath, 'serve', '--port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const baseUrl = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timeout starting codex-bridge: ${stderr}`)), 15_000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const match = stdout.match(/server listening on\s+(https?:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`codex-bridge exited early (${code}): ${stderr}`));
      });
    });

    try {
      const info = await fetch(`${baseUrl}/api/info`).then((r) => r.json());
      assert.match(info.version, /^2\./);

      const plugins = await fetch(`${baseUrl}/api/plugin`).then((r) => r.json());
      assert.ok(plugins.data.length >= 1);

      const providers = await fetch(`${baseUrl}/api/provider`).then((r) => r.json());
      assert.ok(Array.isArray(providers.data) && providers.data.length >= 1);

      const models = await fetch(`${baseUrl}/api/model`).then((r) => r.json());
      assert.ok(Array.isArray(models.data) && models.data.length >= 1);

      const def = await fetch(`${baseUrl}/api/model/default`).then((r) => r.json());
      assert.ok(def.data && def.data.id);

      const agents = await fetch(`${baseUrl}/api/agent`).then((r) => r.json());
      assert.deepEqual(agents.data.map((a) => a.id), ['build', 'plan']);

      const sessions = await fetch(`${baseUrl}/api/session?limit=5`).then((r) => r.json());
      assert.ok(Array.isArray(sessions.data));

      const skills = await fetch(`${baseUrl}/api/skill`).then((r) => r.json());
      assert.ok(Array.isArray(skills.data));
      if (skills.data.length > 0) {
        const firstSkill = skills.data[0];
        const skillText = await fetch(`${baseUrl}/api/experimental/skill/${encodeURIComponent(firstSkill.id)}/file/SKILL.md`);
        assert.equal(skillText.status, 200);
        assert.ok((await skillText.text()).length > 0);
      }

      const mcp = await fetch(`${baseUrl}/api/mcp`).then((r) => r.json());
      assert.ok(Array.isArray(mcp.data));

      const commands = await fetch(`${baseUrl}/api/command`).then((r) => r.json());
      assert.ok(Array.isArray(commands.data) && commands.data.length >= 2);

      const imgModels = await fetch(`${baseUrl}/api/model?types=image`).then((r) => r.json());
      assert.deepEqual(imgModels.data, []);

      const openapi = await fetch(`${baseUrl}/openapi.json`).then((r) => r.json());
      assert.ok(openapi.paths['/api/session/{sessionID}/revert/conversation-only']);

      const sseController = new AbortController();
      const sse = await fetch(`${baseUrl}/api/event`, { signal: sseController.signal });
      assert.equal(sse.status, 200);
      const reader = sse.body.getReader();
      const { value } = await reader.read();
      const firstChunk = new TextDecoder().decode(value);
      assert.ok(firstChunk.includes('server.connected'));
      sseController.abort();
    } finally {
      child.kill('SIGTERM');
    }
  });
});
