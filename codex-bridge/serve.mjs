import os from 'node:os';
import path from 'node:path';
import { parseArgs, usage } from './lib/args.mjs';
import { CodexRpcClient } from './lib/codex-rpc.mjs';
import { OpenCodeEventBus } from './lib/event-bus.mjs';
import { CodexBridgeRuntime } from './lib/bridge-runtime.mjs';
import { createBridgeHttpServer } from './lib/http-server.mjs';
import { OPENCODE_COMPAT_VERSION } from './lib/protocol-mapper.mjs';

const main = async () => {
  delete process.env.ELECTRON_RUN_AS_NODE;

  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage}\n`);
    process.exit(2);
  }

  if (options.command === 'version') {
    process.stdout.write(`${OPENCODE_COMPAT_VERSION}\n`);
    return;
  }

  if (options.command === 'database-path') {
    process.stdout.write(`${path.join(os.tmpdir(), 'codex-bridge-noop.db')}\n`);
    return;
  }

  if (options.command === 'unsupported') {
    process.stderr.write(`codex-bridge only runs serve, --version, or debug paths db.\n${usage}\n`);
    process.exit(2);
  }

  const password = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD || undefined;
  const openchamberDataDir = process.env.OPENCHAMBER_DATA_DIR || path.join(os.homedir(), '.config', 'openchamber');
  const openchamberSettingsPath = path.join(openchamberDataDir, 'settings.json');
  const rpc = new CodexRpcClient();
  const eventBus = new OpenCodeEventBus();
  const runtime = new CodexBridgeRuntime({ rpc, eventBus, openchamberSettingsPath });

  let shuttingDown = false;
  let server = null;
  rpc.on('exit', (info) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(
      `[codex-bridge] codex app-server exited unexpectedly (code=${info?.code}, signal=${info?.signal})\n`,
    );
    eventBus.close();
    if (server) {
      server.close(() => process.exit(1));
      setTimeout(() => process.exit(1), 1000).unref();
    } else {
      process.exit(1);
    }
  });

  await rpc.start();

  server = createBridgeHttpServer({
    runtime,
    eventBus,
    password,
    cors: options.cors,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.hostname, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const host = typeof addr === 'object' && addr ? addr.address : options.hostname;
  const port = typeof addr === 'object' && addr ? addr.port : options.port;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

  if (options.mode === 'stdio') {
    process.stdout.write(`${JSON.stringify({ url })}\n`);
  } else {
    process.stdout.write(`server listening on ${url}\n`);
  }

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    eventBus.close();
    server.close(() => {
      rpc.close();
      process.exit(0);
    });
    setTimeout(() => {
      rpc.close();
      process.exit(0);
    }, 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (options.mode === 'stdio') {
    process.stdin.once('end', shutdown);
    process.stdin.once('close', shutdown);
    process.stdin.resume();
  }
};

await main();
