import { createWorkerApp } from './worker/app.js';
import { connectTcp, lookupAll } from './worker/tcp.js';
import type { RelayWorkerPair } from './worker/app.js';

const app = createWorkerApp({
  lookup: lookupAll,
  connectTcp,
  createWebSocketPair: () => new WebSocketPair() as unknown as RelayWorkerPair,
});

export default app;
