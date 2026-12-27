import { describe, expect, it } from 'vitest';

import {
  LINK_SLUG_SHAPE,
  LINK_SLUG_UNIQUE,
  LINK_URL_SCHEME,
  UNIQUE_INDEXES,
  USER_EMAIL_UNIQUE,
} from './constraints';
import {
  isCheckViolation,
  isForeignKeyViolation,
  isNotFound,
  isUnavailable,
  isUniqueViolation,
  violatedUniqueIndex,
} from './errors';

/**
 * The fields the predicates read, copied from real errors: each constraint was
 * broken against a real Postgres, through the typed client and through raw SQL.
 * Prisma's own code differs between the two; the Postgres error does not.
 */
const prismaError = (code: string, originalCode: string, originalMessage: string) => ({
  code,
  message: 'Invalid `prisma.link.create()` invocation',
  meta: { driverAdapterError: { cause: { originalCode, originalMessage } } },
});

const unique = (code: string, index: string) =>
  prismaError(code, '23505', `duplicate key value violates unique constraint "${index}"`);

const check = (code: string, constraint: string) =>
  prismaError(
    code,
    '23514',
    `new row for relation "links" violates check constraint "${constraint}"`,
  );

const foreignKey = (code: string) =>
  prismaError(
    code,
    '23503',
    'insert or update on table "links" violates foreign key constraint "links_user_id_fkey"',
  );

const NOT_FOUND = {
  code: 'P2025',
  message: 'An operation failed because it depends on one or more records that were required',
  meta: { modelName: 'Link', operation: 'an update' },
};

describe.each([
  ['the typed client', 'P2002', 'P2039', 'P2003'],
  ['raw SQL', 'P2010', 'P2010', 'P2010'],
])('an error from %s', (_from, uniqueCode, checkCode, foreignKeyCode) => {
  it.each(Object.values(UNIQUE_INDEXES))('names the unique index %s', (name) => {
    expect(isUniqueViolation(unique(uniqueCode, name))).toBe(true);
    expect(violatedUniqueIndex(unique(uniqueCode, name), name)).toBe(true);
  });

  it('does not match a different unique index', () => {
    // A sign-up with a taken address must not read as a taken slug.
    expect(violatedUniqueIndex(unique(uniqueCode, USER_EMAIL_UNIQUE), LINK_SLUG_UNIQUE)).toBe(
      false,
    );
    expect(violatedUniqueIndex(unique(uniqueCode, `${LINK_SLUG_UNIQUE}2`), LINK_SLUG_UNIQUE)).toBe(
      false,
    );
  });

  it('is a CHECK violation, and only the one it names', () => {
    const error = check(checkCode, LINK_SLUG_SHAPE);
    expect(isCheckViolation(error)).toBe(true);
    expect(isCheckViolation(error, LINK_SLUG_SHAPE)).toBe(true);
    expect(isCheckViolation(error, LINK_URL_SCHEME)).toBe(false);
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('is a foreign key violation', () => {
    const error = foreignKey(foreignKeyCode);
    expect(isForeignKeyViolation(error, 'links_user_id_fkey')).toBe(true);
    expect(isUniqueViolation(error)).toBe(false);
    expect(isCheckViolation(error)).toBe(false);
  });
});

describe('isNotFound', () => {
  it('is P2025 and nothing else', () => {
    expect(isNotFound(NOT_FOUND)).toBe(true);
    expect(isNotFound(unique('P2002', LINK_SLUG_UNIQUE))).toBe(false);
  });
});

describe('isUnavailable', () => {
  const unreachable = { kind: 'DatabaseNotReachable', host: '127.0.0.1', port: 5432 };
  it.each([
    [
      'a refused connection',
      { code: 'P1001', meta: { driverAdapterError: { cause: unreachable } } },
    ],
    [
      'the same from raw SQL',
      { code: 'P2010', meta: { driverAdapterError: { cause: unreachable } } },
    ],
    ['a dropped connection', new Error('Connection terminated unexpectedly')],
    [
      'a server that accepts and never answers',
      new Error('Connection terminated due to connection timeout'),
    ],
    [
      'a transaction whose connection dropped',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    [
      'a server shutting down',
      prismaError('P2010', '57P01', 'terminating connection due to administrator command'),
    ],
  ])('is %s', (_what, error) => {
    expect(isUnavailable(error)).toBe(true);
  });

  it('is not an answer Postgres gave, nor something else that broke', () => {
    for (const error of [NOT_FOUND, unique('P2002', LINK_SLUG_UNIQUE), new Error('x'), null, 'x'])
      expect(isUnavailable(error)).toBe(false);
  });
});

describe('nothing here throws on a value that is not a database error', () => {
  it.each([[null], [undefined], ['a string'], [{}], [new Error('connect ECONNREFUSED')]])(
    'says no to %s',
    (value) => {
      expect(isUniqueViolation(value)).toBe(false);
      expect(violatedUniqueIndex(value, LINK_SLUG_UNIQUE)).toBe(false);
      expect(isCheckViolation(value)).toBe(false);
      expect(isForeignKeyViolation(value)).toBe(false);
      expect(isNotFound(value)).toBe(false);
    },
  );
});
