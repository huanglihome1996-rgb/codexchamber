import { sameDirectory } from './protocol-mapper.mjs';

const HEARTBEAT_INTERVAL_MS = 15_000;

export class OpenCodeEventBus {
  constructor() {
    this.clients = new Set();
    this.seq = 0;
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        try {
          client.res.write(': heartbeat\n\n');
        } catch {
          this.clients.delete(client);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  attach(req, res, { directory } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.socket?.setNoDelay?.(true);

    const client = { res, directory: directory || null };
    this.clients.add(client);

    const cleanup = () => {
      this.clients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);

    const connected = this.#buildEnvelope('server.connected', {}, directory);
    res.write(`id: ${connected.id}\ndata: ${JSON.stringify(connected)}\n\n`);
  }

  #buildEnvelope(type, data, directory) {
    const created = Date.now();
    this.seq += 1;
    const id = `evt_${created}_${this.seq}`;
    return {
      id,
      type,
      created,
      ...(directory ? { location: { directory } } : {}),
      data: data ?? {},
    };
  }

  publish(type, data, { directory } = {}) {
    const envelope = this.#buildEnvelope(type, data, directory);
    const frame = `id: ${envelope.id}\ndata: ${JSON.stringify(envelope)}\n\n`;
    for (const client of this.clients) {
      if (client.directory && directory && !sameDirectory(client.directory, directory)) continue;
      try {
        client.res.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
    return envelope;
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        // Ignore already-closed stream
      }
    }
    this.clients.clear();
  }
}
