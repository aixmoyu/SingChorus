import { app } from '../../src/index';
import { ensureDatabaseInitialized } from '../../src/db/schema';

interface TestEnv extends Env {
  CONTROL: Fetcher;
}

// Only the first initialization is held, so a later request can recover on
// the same isolate. Keep the binding identity stable across requests.
let database: D1Database | undefined;
let holdNextCall = true;
let calls = 0;
const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

function wrapStatement(statement: D1PreparedStatement, control: Fetcher): D1PreparedStatement {
  const wrapped = new Proxy(statement, {
    get(target, key) {
      if (key === 'bind') {
        return (...args: unknown[]) => wrapStatement(target.bind(...args), control);
      }
      if (key === 'run' || key === 'first' || key === 'all' || key === 'raw') {
        return async (...args: unknown[]) => {
          calls++;
          if (holdNextCall) {
            holdNextCall = false;
            await control.fetch('http://control/hold');
          }
          return Reflect.apply(Reflect.get(target, key), target, args);
        };
      }
      return Reflect.get(target, key, target);
    },
  });
  statements.set(wrapped, statement);
  return wrapped;
}

export default {
  async fetch(request: Request, env: TestEnv, ctx: ExecutionContext): Promise<Response> {
    database ??= new Proxy(env.DB, {
      get(target, key) {
        if (key === 'prepare') {
          return (sql: string) => wrapStatement(target.prepare(sql), env.CONTROL);
        }
        if (key === 'batch') {
          return (batch: D1PreparedStatement[]) => {
            calls++;
            return target.batch(batch.map(statement => statements.get(statement) ?? statement));
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const path = new URL(request.url).pathname;
    if (path === '/stats') return Response.json({ calls });
    if (path === '/abandon') {
      // Deterministically end the creating request while its I/O is pending.
      // This exercises the same workerd ownership rule as a client disconnect.
      void ensureDatabaseInitialized(database).catch(() => {});
      return new Response('request ended');
    }
    return app.fetch(request, { ...env, DB: database }, ctx);
  },
};
