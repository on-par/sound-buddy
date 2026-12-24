// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// One UDP socket for every query a console watch makes (ADR-0175).
// queryConsole opens and closes a socket per request, so a watch polling ~145
// /node paths a second looked to the console like a new client each time, and
// the console silently ignores clients past its cap (ADR-0063). createSocket()
// here hands out light clients over one real socket, so the poll and the
// heartbeat stay a single client. queryConsole needs no change: it already
// matches replies by address and node path.

import * as dgram from 'dgram';
import type { ConsoleDiscoveryDeps, ConsoleDiscoverySocket } from './console-discovery';

export const CONSOLE_WATCH_STOPPED_ERROR = 'console watch stopped';

type MessageListener = (msg: Buffer, rinfo: { address: string }) => void;
type ErrorListener = (err: Error) => void;

interface Client {
  message: MessageListener[];
  error: ErrorListener[];
  onBound: Array<() => void>;
}

export interface SharedConsoleSocket {
  createSocket: () => ConsoleDiscoverySocket;
  close: () => void;
}

export function createSharedConsoleSocket(deps: ConsoleDiscoveryDeps, ip: string): SharedConsoleSocket {
  const clients = new Set<Client>();
  let raw: ConsoleDiscoverySocket | null = null;
  let bound = false;
  let closed = false;

  const retire = (err: Error): void => {
    raw?.close();
    raw = null;
    bound = false;
    const waiting = [...clients];
    clients.clear();
    for (const client of waiting) for (const listener of client.error) listener(err);
  };

  const open = (): ConsoleDiscoverySocket => {
    const socket = deps.createSocket?.() ?? (dgram.createSocket('udp4') as unknown as ConsoleDiscoverySocket);
    raw = socket;
    socket.on('message', (msg, rinfo) => {
      for (const client of [...clients]) for (const listener of client.message) listener(msg, rinfo);
    });
    // A dead socket (network change, sleep) is dropped here; the next query opens a fresh one.
    socket.on('error', (err: Error & { code?: string }) => {
      const code = err.code ?? err.message;
      if (raw !== socket) {
        deps.log(`console-shared-socket: ignoring an error on a closed socket for ${ip}: ${code}`);
        return;
      }
      deps.log(`console-shared-socket: socket error ${code} for ${ip}; reopening on the next query`);
      retire(err);
    });
    socket.bind(() => {
      bound = true;
      for (const client of [...clients]) for (const cb of client.onBound.splice(0)) cb();
    });
    return socket;
  };

  return {
    createSocket: () => {
      if (closed) throw new Error(CONSOLE_WATCH_STOPPED_ERROR);
      const socket = raw ?? open();
      const client: Client = { message: [], error: [], onBound: [] };
      clients.add(client);
      return {
        bind: (cb) => {
          if (bound) cb();
          else client.onBound.push(cb);
        },
        setBroadcast: (flag) => socket.setBroadcast(flag),
        send: (msg, port, address) => socket.send(msg, port, address),
        on: (event: 'message' | 'error', listener: MessageListener | ErrorListener) => {
          if (event === 'message') client.message.push(listener as MessageListener);
          else client.error.push(listener as ErrorListener);
        },
        close: () => {
          clients.delete(client);
        },
      };
    },
    close: () => {
      closed = true;
      retire(new Error(CONSOLE_WATCH_STOPPED_ERROR));
    },
  };
}
