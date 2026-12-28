/**
 * The API when Redis or Postgres goes away while it runs, and when it is stopped.
 *
 * This starts the built program, because the question is whether the PROCESS lives and
 * which code it exits with.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';

import type { Link, LinkList, SessionUser } from '@links/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { proxyTo } from './proxy';
import {
  bearer,
  boot,
  call,
  DATABASE_URL,
  eventually,
  newAuthor,
  randomAddress,
  REDIS_URL,
  type Harness,
} from './support';

const PORT = 14_205;

let harness: Harness;
let user: SessionUser;
let link: Link;
let postgres: Awaited<ReturnType<typeof proxyTo>>;
let redis: Awaited<ReturnType<typeof proxyTo>>;
let child: ChildProcess;
let output = '';
/** The program under test, in the shape `call` takes. */
let api: Harness;

async function start(): Promise<void> {
  output = '';
  child = spawn(process.execPath, [join(__dirname, '../dist/main.js')], {
    env: {
      ...process.env,
      DATABASE_URL: postgres.url,
      REDIS_URL: redis.url,
      PORT: '',
      API_PORT: String(PORT),
    },
  });
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (data) => (output += String(data)));
  await healthy();
}

const healthy = () =>
  eventually(
    async () => ((await fetch(`${api.base}/health`).catch(() => null))?.ok ? true : undefined),
    20_000,
    `a healthy API; output: ${output}`,
  );

/** The exit code, or a timeout at the ten seconds Docker allows. */
async function stop(): Promise<number | string | null> {
  child.kill('SIGTERM');
  await once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  return child.exitCode ?? child.signalCode;
}

async function without<T>(
  server: { cut(): void; restore(): Promise<void> },
  run: () => Promise<T>,
) {
  server.cut();
  try {
    return await run();
  } finally {
    await server.restore();
  }
}

const openLive = (signal?: AbortSignal) =>
  fetch(`${api.base}/links/${link.id}/live`, {
    headers: { authorization: bearer(user) },
    ...(signal && { signal }),
  });

beforeAll(async () => {
  harness = await boot();
  api = { ...harness, base: `http://127.0.0.1:${String(PORT)}` };
  user = await newAuthor(harness.db, 'outage');
  link = (
    await call<Link>(harness, 'POST', '/links', { user, body: { url: 'https://example.com' } })
  ).body;
  postgres = await proxyTo(DATABASE_URL);
  redis = await proxyTo(REDIS_URL);
});

afterEach(() => {
  child.kill('SIGKILL');
});

afterAll(async () => {
  postgres.cut();
  redis.cut();
  await harness.db.user.delete({ where: { id: user.id } });
  await harness.close();
});

describe('without Redis', () => {
  it('links and reports can be read, a write says nothing was changed, and it recovers', async () => {
    await start();
    const edit = (title: string) =>
      call<{ code?: string }>(api, 'PATCH', `/links/${link.id}`, { user, body: { title } });
    await without(redis, async () => {
      const list = await call<LinkList>(api, 'GET', '/links', { user });
      expect([list.status, list.body.items.map(({ id }) => id)]).toEqual([200, [link.id]]);
      const range = 'from=2026-01-01T00:00Z&to=2026-01-02T00:00Z';
      const report = await call(api, 'GET', `/links/${link.id}/analytics?${range}`, { user });
      expect(report.status).toBe(200);

      const refused = [
        await edit('during'),
        await call<{ code?: string }>(api, 'POST', '/links', {
          user,
          body: { url: 'https://example.com', slug: 'made-in-an-outage' },
        }),
        await call<{ code?: string }>(api, 'DELETE', `/links/${link.id}`, { user }),
      ];
      expect(refused.map(({ status, body }) => [status, body.code])).toEqual(
        refused.map(() => [503, 'UNAVAILABLE']),
      );
      const rows = await harness.db.link.findMany({
        where: { userId: user.id },
        select: { title: true, deletedAt: true },
      });
      expect(rows).toEqual([{ title: null, deletedAt: null }]);
    });
    await healthy();
    expect((await edit('after')).status).toBe(200);
  });

  it('sign-in still has a budget', async () => {
    await start();
    const address = randomAddress();
    const signIn = async () =>
      (
        await call(api, 'POST', '/auth/sign-in', {
          address,
          body: { email: user.email, password: 'not the password' },
        })
      ).status;
    const answers = await without(redis, async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i += 1) statuses.push(await signIn());
      return statuses;
    });
    expect(answers).toEqual([...Array<number>(10).fill(400), 429]);
  });

  it('a live feed opens once Redis is back', async () => {
    await start();
    let opened = false;
    const feed = await without(redis, async () => {
      // One viewer who does not wait, and one who does.
      const left = new AbortController();
      const gone = openLive(left.signal).catch(() => undefined);
      const waiting = openLive().then((response) => {
        opened = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      left.abort();
      await gone;
      expect(opened).toBe(false);
      return { waiting };
    });
    expect((await feed.waiting).status).toBe(200);
    expect(await stop()).toBe(0);
  });

  it('stops cleanly', async () => {
    await start();
    await without(redis, async () => {
      await eventually(
        async () => ((await fetch(`${api.base}/health`)).status === 503 ? true : undefined),
        5000,
        'a failed health check',
      );
      expect(await stop(), output).toBe(0);
    });
  });
});

describe('without Postgres', () => {
  it('answers 503 with a sentence, recovers, and stops cleanly', async () => {
    await start();
    await without(postgres, async () => {
      const replies = [
        await call(api, 'GET', '/links', { user }),
        await call(api, 'PATCH', `/links/${link.id}`, { user, body: { title: 'x' } }),
        await call(api, 'POST', '/auth/sign-in', {
          body: { email: user.email, password: 'not the password' },
        }),
      ];
      expect(replies.map(({ status, body }) => [status, body])).toEqual(
        replies.map(() => [
          503,
          { code: 'UNAVAILABLE', message: 'The database is not answering. Try again in a moment.' },
        ]),
      );
    });
    await healthy();
    expect((await call(api, 'GET', '/links', { user })).status).toBe(200);
    await without(postgres, async () => expect(await stop(), output).toBe(0));
  });
});

describe('a stop', () => {
  it('ends the open live feeds, and does not wait for them', async () => {
    await start();
    const feed = await openLive();
    const started = Date.now();
    expect(await stop()).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    // Ended, not cut: a cut stream makes this reject.
    expect(await feed.text()).toBe(': connected\n\n');
  });

  it('is not held up by a connection nobody used', async () => {
    await start();
    const silent = connect(PORT, '127.0.0.1');
    silent.on('error', () => undefined);
    await once(silent, 'connect');
    expect(await stop()).toBe(0);
    silent.destroy();
  });
});
