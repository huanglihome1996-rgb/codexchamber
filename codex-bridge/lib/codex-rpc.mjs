import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isExecutable = (candidate) => {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') {
      const ext = path.extname(candidate).toLowerCase();
      return !ext || ['.exe', '.cmd', '.bat', '.com'].includes(ext);
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const resolveCodexBinary = () => {
  const explicit = process.env.CODEX_BINARY?.trim();
  if (explicit && isExecutable(explicit)) return explicit;

  const searchPath = process.env.PATH || '';
  const dirs = searchPath.split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex']
    : ['codex'];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }

  const home = os.homedir();
  const fallbacks = process.platform === 'win32'
    ? [
        process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'codex.cmd') : null,
        path.join(home, '.bun', 'bin', 'codex.exe'),
        path.join(home, '.bun', 'bin', 'codex.cmd'),
        path.join(home, '.local', 'bin', 'codex.exe'),
        path.join(home, 'scoop', 'shims', 'codex.exe'),
        path.join(home, 'scoop', 'shims', 'codex.cmd'),
      ]
    : [
        path.join(home, '.local', 'bin', 'codex'),
        path.join(home, '.npm-global', 'bin', 'codex'),
        path.join(home, '.bun', 'bin', 'codex'),
        path.join(home, 'bin', 'codex'),
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        '/usr/bin/codex',
      ];
  for (const candidate of fallbacks) {
    if (candidate && isExecutable(candidate)) return candidate;
  }

  return process.platform === 'win32' ? 'codex.cmd' : 'codex';
};

const createStdioTransport = ({ binary, cwd, env }) => {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const spawnBin = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : binary;
  const spawnArgs = isWinCmd
    ? ['/d', '/s', '/c', 'call', binary, 'app-server', '--listen', 'stdio://']
    : ['app-server', '--listen', 'stdio://'];

  const child = spawn(spawnBin, spawnArgs, {
    cwd: cwd || process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buffer = '';
  let messageHandler = null;
  let exitHandler = null;
  let stderrTail = '';

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      messageHandler?.(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-8192);
  });

  child.on('exit', (code, signal) => {
    exitHandler?.({ code, signal, stderrTail });
  });

  child.on('error', (error) => {
    exitHandler?.({ code: null, signal: null, error, stderrTail });
  });

  return {
    send(line) {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${line}\n`);
      }
    },
    onMessage(fn) {
      messageHandler = fn;
    },
    onExit(fn) {
      exitHandler = fn;
    },
    close() {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        try {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          return;
        } catch {
          // Fall through to child.kill
        }
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-dead process
      }
    },
  };
};

export class CodexRpcClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.binary = options.binary ?? null;
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? {};
    this.transportFactory = options.transport ?? null;
    this.transport = null;
    this.nextId = 1;
    this.pending = new Map();
    this.started = false;
    this.closed = false;
    this.codexHome = null;
    this.userAgent = null;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const binary = this.binary || resolveCodexBinary();
    this.transport = typeof this.transportFactory === 'function'
      ? this.transportFactory()
      : (this.transportFactory || createStdioTransport({ binary, cwd: this.cwd, env: this.env }));

    this.transport.onMessage((line) => this.#handleLine(line));
    this.transport.onExit((info) => this.#handleExit(info));

    const initResult = await this.request('initialize', {
      clientInfo: {
        name: 'codexchamber',
        title: 'CodexChamber',
        version: '0.1.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.codexHome = initResult?.codexHome ?? null;
    this.userAgent = initResult?.userAgent ?? null;
    this.notify('initialized', {});
  }

  #handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    if (hasId && hasMethod) {
      this.emit('serverRequest', { id: msg.id, method: msg.method, params: msg.params ?? {} });
      return;
    }

    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `Codex RPC error (${msg.error.code ?? 'unknown'})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasMethod) {
      this.emit('notification', { method: msg.method, params: msg.params ?? {} });
    }
  }

  #handleExit(info) {
    if (this.closed) return;
    this.closed = true;
    const reason = info?.error?.message || `Codex app-server exited (code=${info?.code}, signal=${info?.signal})`;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
    this.emit('exit', info);
  }

  request(method, params = {}, timeoutMs = 60_000) {
    if (this.closed) return Promise.reject(new Error('Codex RPC client is closed'));
    if (!this.transport) return Promise.reject(new Error('Codex RPC client is not started'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timeout for ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  notify(method, params = {}) {
    if (this.closed || !this.transport) return;
    this.transport.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  respond(id, result) {
    if (this.closed || !this.transport) return;
    this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  respondError(id, code, message) {
    if (this.closed || !this.transport) return;
    this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Codex RPC client closed'));
      this.pending.delete(id);
    }
    this.transport?.close();
  }
}
