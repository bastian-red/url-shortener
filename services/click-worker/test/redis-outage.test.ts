/**
 * Redis going away under a running worker. A stop used to wait for Redis to come back,
 * so Docker killed the worker.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { CLICK_STREAM } from '@links/shared';

import { proxyTo } from './proxy';

const REDIS_URL = process.env.REDIS_URL ?? '';
const HEALTH_PORT = 14_204;
const BASE = `http://127.0.0.1:${String(HEALTH_PORT)}`;

const redis = new Redis(REDIS_URL, { lazyConnect: true });
let redisProxy: Awaited<ReturnType<typeof proxyTo>>;
let worker: ChildProcess | undefined;

function start(): { child: ChildProcess; output: () => string } {
  let output = '';
  const child = spawn(process.execPath, [join(__dirname, '..', 'dist', 'main.js')], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: redisProxy.url,
      VISITOR_HASH_SECRET: 'integration-visitor-secret',
      GEOIP_DB_PATH: '/nonexistent',
      WORKER_HEALTH_PORT: String(HEALTH_PORT),
      WORKER_BLOCK_MS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  worker = child;
  return { child, output: () => output };
}

/** The exit code, or a timeout at the ten seconds Docker allows. */
async function stop(child: ChildProcess): Promise<number | string | null> {
  child.kill('SIGTERM');
  await once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  return child.exitCode ?? child.signalCode;
}

const redisCheck = async () => {
  const response = await fetch(`${BASE}/health`);
  const { checks } = (await response.json()) as { checks: { name: string; status: string }[] };
  return [response.status, checks.find(({ name }) => name === 'redis')?.status];
};
/** Entries the worker has not dealt with: it deletes the ones it has. */
const waiting = () => redis.xlen(CLICK_STREAM);
// Not a click, so it goes to the dead letters and needs no link in the database.
const add = () => redis.xadd(CLICK_STREAM, '*', 'v', 'outage');

beforeAll(async () => {
  await redis.connect();
  redisProxy = await proxyTo(REDIS_URL);
});

afterEach(() => {
  worker?.kill('SIGKILL');
});

afterAll(async () => {
  redisProxy.cut();
  await redis.del(CLICK_STREAM, `${CLICK_STREAM}:dead`);
  redis.disconnect();
});

it('goes on when Redis is back, and stops cleanly while it is gone', async () => {
  const { child, output } = start();
  await vi.waitFor(() => expect(output()).toContain('"started"'), { timeout: 15_000 });

  redisProxy.cut();
  await vi.waitFor(async () => expect(await redisCheck()).toEqual([503, 'fail']), {
    timeout: 5_000,
  });
  expect((await fetch(`${BASE}/stats`)).status).toBe(503);
  await add();
  await redisProxy.restore();
  await vi.waitFor(async () => expect(await waiting()).toBe(0), { timeout: 10_000 });
  expect(await redisCheck()).toEqual([expect.any(Number), 'ok']);

  redisProxy.cut();
  try {
    await vi.waitFor(async () => expect(await redisCheck()).toEqual([503, 'fail']), {
      timeout: 5_000,
    });
    expect(await stop(child), output()).toBe(0);
  } finally {
    await redisProxy.restore();
  }
});

it('can be stopped while it waits for a Redis that was never there', async () => {
  redisProxy.cut();
  try {
    const { child, output } = start();
    await vi.waitFor(async () => expect(await redisCheck()).toEqual([503, 'fail']), {
      timeout: 15_000,
    });
    expect(await stop(child), output()).toBe(0);
  } finally {
    await redisProxy.restore();
  }
});

it('makes its consumer group again when Redis comes back empty', async () => {
  const { output } = start();
  await vi.waitFor(() => expect(output()).toContain('"started"'), { timeout: 15_000 });
  await redis.del(CLICK_STREAM);
  await add();
  await vi.waitFor(async () => expect(await waiting()).toBe(0), { timeout: 10_000 });
});
