import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeRoot = path.resolve(__dirname, '..');
const stageScript = path.join(bridgeRoot, 'scripts', 'stage.mjs');
const syncCheckScript = path.join(bridgeRoot, 'scripts', 'sync-check.mjs');

const shimLaunch = (args) => {
  if (process.platform === 'win32') {
    const shim = path.join(bridgeRoot, 'bin', 'codex-opencode.cmd');
    return { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'call', shim, ...args] };
  }
  return { bin: path.join(bridgeRoot, 'bin', 'codex-opencode'), args };
};

describe('Phase 3 packaging, shims, and sync-check', () => {
  it('CLI shim reports 2.x version with --version', () => {
    const { bin, args } = shimLaunch(['--version']);
    const res = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0);
    assert.match(res.stdout.trim(), /^2\.\d+\.\d+$/);
  });

  it('CLI shim serve --stdio prints JSON URL, answers /api/info, and exits cleanly when stdin closes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stdio-test-'));
    try {
      const fakeCodexJs = path.join(tmpDir, 'fake-codex.mjs');
      fs.writeFileSync(fakeCodexJs, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { codexHome: '/tmp', userAgent: 'fake' } }) + '\\n');
  }
});
`, 'utf8');
      const fakeBin = process.platform === 'win32'
        ? path.join(tmpDir, 'fake-codex.cmd')
        : path.join(tmpDir, 'fake-codex');
      if (process.platform === 'win32') {
        fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeCodexJs}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(fakeBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeCodexJs}" "$@"\n`, { mode: 0o755 });
      }

      const { bin, args } = shimLaunch(['serve', '--stdio', '--port', '0']);
      const child = spawn(bin, args, {
        env: { ...process.env, CODEX_BINARY: fakeBin },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const url = await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for --stdio URL: ${stderr}`)), 15_000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          for (const line of stdout.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed.url) {
                clearTimeout(timer);
                resolve(parsed.url);
                return;
              }
            } catch {
              // Wait for complete line
            }
          }
        });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        child.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Exited early (${code}): ${stderr}`));
        });
      });

      const info = await fetch(`${url}/api/info`).then((r) => r.json());
      assert.match(info.version, /^2\.\d+\.\d+$/);

      const exitCode = await new Promise((resolve) => {
        child.once('exit', (code) => resolve(code));
        child.stdin.end();
      });
      assert.equal(exitCode, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stage.mjs copies runtime files, excludes test/scripts, and passes --version', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stage-test-'));
    try {
      const res = spawnSync(process.execPath, [stageScript, '--out', tmpOut], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(fs.existsSync(path.join(tmpOut, 'serve.mjs')));
      assert.ok(fs.existsSync(path.join(tmpOut, 'lib', 'http-server.mjs')));
      assert.ok(fs.existsSync(path.join(tmpOut, 'bin', 'codex-opencode.cmd')));
      assert.ok(!fs.existsSync(path.join(tmpOut, 'test')));
      assert.ok(!fs.existsSync(path.join(tmpOut, 'scripts')));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('sync-check.mjs --no-test verifies version compatibility and all 5 upstream hooks', () => {
    const res = spawnSync(process.execPath, [syncCheckScript, '--no-test'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  });

  it('serve.mjs strips ELECTRON_RUN_AS_NODE and exits non-zero if codex app-server exits unexpectedly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-serve-guard-'));
    try {
      const fakeCodexJs = path.join(tmpDir, 'fake-codex.mjs');
      fs.writeFileSync(fakeCodexJs, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { codexHome: process.env.ELECTRON_RUN_AS_NODE || 'CLEAN', userAgent: 'fake' },
    }) + '\\n');
    setTimeout(() => process.exit(42), 150);
  }
});
`, 'utf8');

      const fakeBin = process.platform === 'win32'
        ? path.join(tmpDir, 'fake-codex.cmd')
        : path.join(tmpDir, 'fake-codex');
      if (process.platform === 'win32') {
        fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeCodexJs}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(fakeBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeCodexJs}" "$@"\n`, { mode: 0o755 });
      }

      const servePath = path.join(bridgeRoot, 'serve.mjs');
      const child = spawn(process.execPath, [servePath, 'serve', '--port', '0'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CODEX_BINARY: fakeBin },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const baseUrl = await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for serve.mjs: ${stderr}`)), 10_000);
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
          reject(new Error(`serve.mjs exited before listening (${code}): ${stderr}`));
        });
      });

      const info = await fetch(`${baseUrl}/api/info`).then((r) => r.json());
      assert.equal(info.paths.data, 'CLEAN');

      const exitCode = await new Promise((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      assert.notEqual(exitCode, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
