import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { ensureDatabaseInitialized, resetDatabaseInitCache } from '../src/db/schema';
import { SEED_TEMPLATE_IDS } from './seed-baseline';

beforeEach(resetDatabaseInitCache);

describe('database initialization recovery', () => {
  const real = (env as unknown as Env).DB;

  it('concurrent cold requests seed a fresh database without conflicting inserts', async () => {
    await Promise.all([
      ensureDatabaseInitialized(real),
      ensureDatabaseInitialized(real),
      ensureDatabaseInitialized(real),
    ]);
    const { results } = await real.prepare('SELECT id FROM templates ORDER BY id').all<{ id: string }>();
    expect(results.map(row => row.id)).toEqual([...SEED_TEMPLATE_IDS].sort());
  });

  it.each(['tables', 'indexes', 'column', 'seeds'] as const)(
    'retries after a transient %s failure instead of caching incomplete initialization',
    async stage => {
      const failure = new Error('D1_ERROR: transient initialization failure');
      let fail = true;
      const sql = new WeakMap<D1PreparedStatement, string>();
      let batches = 0;
      const db = {
        prepare(query: string) {
          if (fail && stage === 'column' && query.startsWith('ALTER TABLE')) {
            fail = false;
            throw failure;
          }
          const statement = real.prepare(query);
          // Only the unbound DDL statements need SQL classification.
          sql.set(statement, query);
          return statement;
        },
        async batch(statements: D1PreparedStatement[]) {
          batches++;
          const query = sql.get(statements[0]) ?? 'INSERT INTO templates';
          const matches = stage === 'tables' ? query.startsWith('CREATE TABLE')
            : stage === 'indexes' ? query.startsWith('CREATE INDEX')
              : stage === 'seeds' ? query.startsWith('INSERT INTO templates') : false;
          if (fail && matches) {
            fail = false;
            throw failure;
          }
          return real.batch(statements);
        },
      } as D1Database;
      const bindings: Env = { ...(env as unknown as Env), DB: db };
      const failed = await app.request('https://test/health', undefined, bindings);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({ error: { code: 'DB_UNAVAILABLE' } });

      const recovered = await app.request('https://test/health', undefined, bindings);
      expect(recovered.status).toBe(200);
      const { results } = await real.prepare('SELECT id FROM templates ORDER BY id').all<{ id: string }>();
      expect(results.map(row => row.id)).toEqual([...SEED_TEMPLATE_IDS].sort());

      const completedBatches = batches;
      expect((await app.request('https://test/health', undefined, bindings)).status).toBe(200);
      expect(batches).toBe(completedBatches);
    },
  );
});
