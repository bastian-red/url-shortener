/**
 * Requests the body parser or Postgres refuses. They are the sender's mistake, and all
 * of them but malformed JSON used to answer 500.
 */
import { gzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Link, SessionUser } from '@links/shared';

import { bearer, boot, call, newAuthor, randomAddress, type Harness } from './support';

let harness: Harness;
let user: SessionUser;

beforeAll(async () => {
  harness = await boot();
  user = await newAuthor(harness.db, 'bad-input');
});

afterAll(async () => {
  await harness.db.user.delete({ where: { id: user.id } });
  await harness.close();
});

describe('a body the parser refuses', () => {
  const link = (title = '') => JSON.stringify({ url: 'https://example.com', title });
  const big = link('x'.repeat(65_536));
  const tooLarge = { code: 'TOO_LARGE', message: 'The request body is over the limit of 64 KB.' };
  const unread = {
    code: 'INVALID',
    message:
      'The request body has a charset or a content encoding this server does not read. Send JSON in UTF-8.',
  };
  const malformed = { code: 'INVALID', message: 'The request body could not be read as JSON.' };

  it.each<[string, string | Uint8Array<ArrayBuffer>, Record<string, string>, number, object]>([
    ['too large', big, {}, 413, tooLarge],
    [
      'too large once decompressed',
      new Uint8Array(gzipSync(big)),
      { 'content-encoding': 'gzip' },
      413,
      tooLarge,
    ],
    [
      'another charset',
      link(),
      { 'content-type': 'application/json; charset=latin1' },
      415,
      unread,
    ],
    ['an unknown encoding', link(), { 'content-encoding': 'compress' }, 415, unread],
    ['not the gzip it says', link(), { 'content-encoding': 'gzip' }, 400, malformed],
    ['malformed, and does not quote it', '{"password": hunter2}', {}, 400, malformed],
  ])('%s', async (_label, body, headers, status, answer) => {
    const response = await fetch(`${harness.base}/links`, {
      method: 'POST',
      headers: { authorization: bearer(user), 'content-type': 'application/json', ...headers },
      body,
    });
    expect([response.status, await response.json()]).toEqual([status, answer]);
  });
});

describe('a NUL character', () => {
  it('answers 400 and names the field', async () => {
    const created = await call<Link>(harness, 'POST', '/links', {
      user,
      body: { url: 'https://example.com' },
    });
    const signUp = { email: 'nul@links.test', password: 'long-enough-password', name: 'a\0b' };
    const replies = [
      await call(harness, 'POST', '/links', {
        user,
        body: { url: 'https://example.com', title: 'a\0b' },
      }),
      await call(harness, 'PATCH', `/links/${created.body.id}`, { user, body: { title: 'a\0b' } }),
      await call(harness, 'POST', '/auth/sign-up', { body: signUp, address: randomAddress() }),
    ];
    expect(replies.map(({ status, body }) => [status, body])).toEqual(
      ['title', 'title', 'name'].map((field) => [
        400,
        expect.objectContaining({ code: 'INVALID', fields: [field] }),
      ]),
    );
  });
});
