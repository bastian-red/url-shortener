/**
 * Postgres going away under a running worker. The worker used to exit: `pg` emits
 * 'error' on a dropped connection, and nothing listened.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';

import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { CLICK_STREAM } from '@links/shared';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? '';
const HEALTH_PORT = 14_203;
const COUNT = 200;

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
const redis = new Redis(REDIS_URL, { lazyConnect: true });
const userId = `coutageuser${String(Date.now())}`.padEnd(25, '0');
const linkId = `coutagelink${String(Date.now())}`.padEnd(25, '0');
let worker: ChildProcess | undefined;
let output = '';

/** The real Postgres behind a port this test can close, so the other suites keep theirs. */
const target = new URL(DATABASE_URL);
const open = new Set<Socket>();
const proxy = createServer((client) => {
  const upstream = connect(Number(target.port || 5432), target.hostname);
  for (const socket of [client, upstream]) {
    open.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      open.delete(socket);
      client.destroy();
      upstream.destroy();
    });
  }
  client.pipe(upstream).pipe(client);
});
const listen = (port: number) => new Promise<void>((resolve) => proxy.listen(port, resolve));
const cut = () =>
  new Promise<void>((resolve) => {
    proxy.close(() => resolve());
    for (const socket of open) socket.destroy();
  });

async function click(): Promise<void> {
  const pipeline = redis.pipeline();
  for (let i = 0; i < COUNT; i += 1) {
    const event = { v: 1, link: linkId, slug: 'outage', ts: Date.now(), ip: '', ua: 'x', ref: '' };
    pipeline.xadd(CLICK_STREAM, '*', ...Object.entries({ ...event, lang: '' }).flat());
  }
  await pipeline.exec();
}

const stored = async () =>
  (
    await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM clicks WHERE link_id = $1', [
      linkId,
    ])
  ).rows[0]?.n;
const health = async () => (await fetch(`http://127.0.0.1:${String(HEALTH_PORT)}/health`)).json();
const postgres = (status: string) =>
  expect.objectContaining({
    checks: expect.arrayContaining([expect.objectContaining({ name: 'postgres', status })]),
  });

beforeAll(async () => {
  await redis.connect();
  await redis.del(CLICK_STREAM);
  await pool.query(
    `INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Outage', 'x')`,
    [userId, `${userId}@links.test`],
  );
  await pool.query(
    `INSERT INTO links (id, user_id, slug, url) VALUES ($1, $2, $3, 'https://example.com')`,
    [linkId, userId, `outage-${String(Date.now())}`],
  );
});

afterAll(async () => {
  worker?.kill('SIGKILL');
  await cut();
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  await redis.del(CLICK_STREAM);
  await pool.end();
  redis.disconnect();
});

it('stays up without Postgres, and stores the clicks that arrived meanwhile once it is back', async () => {
  await listen(0);
  const { port } = proxy.address() as AddressInfo;
  const url = new URL(DATABASE_URL);
  url.host = `localhost:${String(port)}`;
  worker = spawn(process.execPath, [join(__dirname, '..', 'dist', 'main.js')], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: url.toString(),
      REDIS_URL,
      VISITOR_HASH_SECRET: 'integration-visitor-secret',
      GEOIP_DB_PATH: '/nonexistent',
      WORKER_HEALTH_PORT: String(HEALTH_PORT),
      WORKER_BLOCK_MS: '50',
      WORKER_CLAIM_IDLE_MS: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [worker.stdout, worker.stderr])
    stream?.on('data', (chunk: Buffer) => (output += chunk.toString()));

  await click();
  await vi.waitFor(async () => expect(await stored()).toBe(COUNT), { timeout: 15_000 });

  await cut();
  await click();
  await vi.waitFor(async () => expect(await health()).toEqual(postgres('fail')), {
    timeout: 5_000,
  });
  await vi.waitFor(() => expect(output).toContain('batch_failed'), { timeout: 5_000 });
  expect(output).toContain('postgres_connection_lost');

  await listen(port);
  await vi.waitFor(async () => expect(await stored()).toBe(2 * COUNT), { timeout: 15_000 });
  expect(await health()).toEqual(postgres('ok'));
  expect(worker.exitCode).toBeNull();
}, 60_000);
