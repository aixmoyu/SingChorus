import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, Response as MiniflareResponse } from 'miniflare';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

let script: string;
let runtime: Miniflare | undefined;
let release: ReturnType<typeof deferred>;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/initialization-worker.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  script = bundle.outputFiles[0].text;
});

afterEach(async () => {
  release?.resolve();
  await runtime?.dispose();
  runtime = undefined;
});

async function start() {
  const entered = deferred();
  release = deferred();
  runtime = new Miniflare({
    modules: true,
    script,
    compatibilityDate: '2025-09-06',
    // Cross-request promise resolution handling is default since 2024-10-14.
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'initialization-lifecycle' },
    bindings: { AUTH_TOKEN: 'test', JWT_SECRET: 'test', LOG_LEVEL: 'silent' },
    log: new Log(LogLevel.ERROR),
    serviceBindings: {
      CONTROL: async request => {
        if (new URL(request.url).pathname === '/hold') {
          entered.resolve();
          await release.promise;
        }
        return new MiniflareResponse('ready');
      },
    },
  });
  return { origin: await runtime.ready, entered };
}

describe('workerd: database initialization request ownership', () => {
  it('recovers on the same isolate after the initializing request ends', async () => {
    const { origin } = await start();
    const abandoned = await fetch(new URL('/abandon', origin));
    expect(await abandoned.text()).toBe('request ended');
    release.resolve();

    const recovered = await fetch(new URL('/health', origin), { signal: AbortSignal.timeout(5000) });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ status: 'ok' });

    const before = await (await fetch(new URL('/stats', origin))).json();
    const warm = await fetch(new URL('/health', origin));
    expect(warm.status).toBe(200);
    await warm.text();
    expect(await (await fetch(new URL('/stats', origin))).json()).toEqual(before);
  }, 15_000);

  it('recovers after a client disconnects during initialization', async () => {
    const { origin, entered } = await start();
    const controller = new AbortController();
    const interrupted = fetch(new URL('/health', origin), { signal: controller.signal });
    const disconnected = expect(interrupted).rejects.toThrow();
    await entered.promise;
    controller.abort();
    await disconnected;
    release.resolve();

    const recovered = await fetch(new URL('/health', origin), { signal: AbortSignal.timeout(5000) });
    expect(recovered.status).toBe(200);
    await recovered.text();
  }, 15_000);
});
