import { describe, test, expect, afterAll } from 'bun:test';
import { RedisStore, parseCacheRedisUrl } from './redis.store';
import { RespParser, encodeRespCommand } from './resp-parser';
import { CacheService } from '../cache.service';

/** Fake Redis client that decodes RESP commands and replies via the store's data handler. */
function attachFakeRedis(store: RedisStore) {
  const commands: string[][] = [];
  const replies: string[] = [];
  const fake = { ended: false };
  (store as any).client = {
    write(raw: string) {
      const lines = raw.split('\r\n');
      const count = Number.parseInt(lines[0].slice(1), 10);
      const args: string[] = [];
      let p = 1;
      for (let n = 0; n < count; n++) {
        const len = Number.parseInt(lines[p++].slice(1), 10);
        args.push(lines[p++]);
      }
      commands.push(args);
      const reply = replies.shift();
      if (reply !== undefined) queueMicrotask(() => store.handleData(reply));
    },
    end() { fake.ended = true; },
  };
  return { commands, replies, fake };
}

function bulk(value: string | null): string {
  if (value === null) return '$-1\r\n';
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

function array(values: Array<string | null>): string {
  return `*${values.length}\r\n${values.map((v) => (v === null ? '$-1\r\n' : bulk(v))).join('')}`;
}

describe('parseCacheRedisUrl', () => {
  test('parses redis URLs with defaults', () => {
    expect(parseCacheRedisUrl('redis://localhost:6380/4')).toEqual({ host: 'localhost', port: 6380, password: undefined, db: 4 });
    expect(parseCacheRedisUrl('redis://:pw@cache.internal')).toEqual({ host: 'cache.internal', port: 6379, password: 'pw', db: undefined });
  });

  test('rejects missing/invalid/non-redis URLs', () => {
    expect(parseCacheRedisUrl(undefined)).toBeNull();
    expect(parseCacheRedisUrl('http://x')).toBeNull();
    expect(parseCacheRedisUrl('%%%')).toBeNull();
  });
});

describe('RedisStore RESP handling', () => {
  test('get parses JSON and returns undefined for misses/invalid JSON', async () => {
    const store = new RedisStore({ keyPrefix: 'app:' });
    const fake = attachFakeRedis(store);
    fake.replies.push(bulk(JSON.stringify({ a: 1 })));
    expect(await store.get<any>('k')).toEqual({ a: 1 });
    expect(fake.commands[0]).toEqual(['GET', 'app:k']);

    fake.replies.push(bulk(null));
    expect(await store.get('missing')).toBeUndefined();

    fake.replies.push(bulk('not-json'));
    expect(await store.get('bad')).toBeUndefined();
  });

  test('set uses SETEX with ttl and SET without', async () => {
    const store = new RedisStore({ ttl: 30, keyPrefix: 'p:' });
    const fake = attachFakeRedis(store);
    fake.replies.push('+OK\r\n');
    await store.set('a', { v: 1 });
    expect(fake.commands[0]).toEqual(['SETEX', 'p:a', '30', JSON.stringify({ v: 1 })]);

    fake.replies.push('+OK\r\n');
    await store.set('b', 2, 0);
    expect(fake.commands[1]).toEqual(['SET', 'p:b', '2']);
  });

  test('del/has/mset/mdel round-trip commands', async () => {
    const store = new RedisStore({ keyPrefix: 'p:' });
    const fake = attachFakeRedis(store);
    fake.replies.push(':1\r\n');
    await store.del('a');
    expect(fake.commands[0]).toEqual(['DEL', 'p:a']);

    fake.replies.push(':1\r\n', ':0\r\n');
    expect(await store.has('a')).toBe(true);
    expect(await store.has('b')).toBe(false);

    fake.replies.push('+OK\r\n', '+OK\r\n');
    await store.mset([{ key: 'x', value: 1 }, { key: 'y', value: 2, ttl: 5 }]);
    expect(fake.commands[3]).toEqual(['SET', 'p:x', '1']);
    expect(fake.commands[4]).toEqual(['SETEX', 'p:y', '5', '2']);

    fake.replies.push(':2\r\n');
    await store.mdel('x', 'y');
    expect(fake.commands[5]).toEqual(['DEL', 'p:x', 'p:y']);
    await store.mdel();
    expect(fake.commands).toHaveLength(6);
  });

  test('keys strips keyPrefix and reset DELs prefixed keys (or FLUSHDB without prefix)', async () => {
    const store = new RedisStore({ keyPrefix: 'app:' });
    const fake = attachFakeRedis(store);
    fake.replies.push(array(['app:a', 'app:b', 'other:c']));
    expect(await store.keys('*')).toEqual(['a', 'b', 'other:c']);
    expect(fake.commands[0]).toEqual(['KEYS', 'app:*']);

    fake.replies.push(array(['app:a', 'app:b']), ':2\r\n');
    await store.reset();
    expect(fake.commands[1]).toEqual(['KEYS', 'app:*']);
    expect(fake.commands[2]).toEqual(['DEL', 'app:a', 'app:b']);

    const plain = new RedisStore();
    const fake2 = attachFakeRedis(plain);
    fake2.replies.push('+OK\r\n');
    await plain.reset();
    expect(fake2.commands[0]).toEqual(['FLUSHDB']);
  });

  test('mget parses each value and preserves nulls as undefined', async () => {
    const store = new RedisStore();
    const fake = attachFakeRedis(store);
    fake.replies.push(array([JSON.stringify(1), null, JSON.stringify({ x: 2 })]));
    expect(await store.mget('a', 'b', 'c')).toEqual([1, undefined, { x: 2 }]);
    expect(await store.mget()).toEqual([]);
  });

  test('handles fragmented and coalesced frames across concurrent commands', async () => {
    const store = new RedisStore();
    let writes = 0;
    (store as any).client = {
      write() {
        writes++;
        if (writes === 1) {
          queueMicrotask(() => {
            store.handleData(bulk(JSON.stringify('one')).slice(0, 5));
            store.handleData(bulk(JSON.stringify('one')).slice(5) + bulk(JSON.stringify('two')));
          });
        }
      },
      end() {},
    };
    const [a, b] = await Promise.all([store.get<string>('a'), store.get<string>('b')]);
    expect(a).toBe('one');
    expect(b).toBe('two');
  });

  test('fails pending commands on RESP error, disconnect and malformed data', async () => {
    const store = new RedisStore();
    (store as any).client = {
      write() { queueMicrotask(() => store.handleData('-ERR boom\r\n')); },
      end() {},
    };
    expect(await store.get('a')).toBeUndefined(); // get swallows errors

    (store as any).client.write = () => {};
    const pending = store.set('a', 1);
    store.handleData('?bad\r\n');
    await expect(pending).rejects.toThrow('Unknown RESP type');

    (store as any).client.write = () => queueMicrotask(() => store.handleData('+OK\r\n'));
    await expect(store.set('a', 1)).resolves.toBeUndefined();

    (store as any).client.write = () => {};
    const disconnected = store.set('a', 1);
    await store.disconnect();
    await expect(disconnected).rejects.toThrow('Redis connection closed');
  });

  test('connect honors url host/port/password/db and authenticates', async () => {
    const store = new RedisStore({ url: 'redis://:secret@10.1.2.3:6390/5', commandTimeoutMs: 500 });
    const originalConnect = (Bun as any).connect;
    const seen: any[] = [];
    (Bun as any).connect = async (opts: any) => {
      seen.push(opts);
      const handlers = opts.socket;
      const socket = {
        written: [] as string[],
        write(raw: string) {
          this.written.push(raw);
          queueMicrotask(() => handlers.data(this, '+OK\r\n'));
        },
        end() {},
      };
      return socket;
    };
    try {
      await store.connect();
      expect(seen[0].hostname).toBe('10.1.2.3');
      expect(seen[0].port).toBe(6390);
      const written = (store as any).client.written;
      expect(written[0]).toContain('AUTH');
      expect(written[0]).toContain('secret');
      expect(written[1]).toContain('SELECT');
      expect(written[1]).toContain('5');
      await store.connect(); // no-op when connected
    } finally {
      (Bun as any).connect = originalConnect;
    }
  });

  test('command timeout rejects and removes the pending entry', async () => {
    const store = new RedisStore({ commandTimeoutMs: 20 });
    (store as any).client = { write() {}, end() {} };
    await expect(store.set('slow', 1)).rejects.toThrow('Redis command timed out');
    expect((store as any).pendingResponses).toHaveLength(0);
  });
});

describe('cache RespParser edge cases', () => {
  test('parses nulls, errors, arrays and partial buffers', () => {
    const parser = new RespParser();
    parser.append('$-1\r\n*-1\r\n');
    expect(parser.parse()).toBeNull();
    expect(parser.parse()).toBeNull();
    expect(parser.parse()).toBeUndefined();

    parser.append('-ERR x\r\n:nope\r\n');
    expect((parser.parse() as Error).message).toBe('ERR x');
    expect(() => parser.parse()).toThrow('Invalid RESP integer');

    parser.reset();
    parser.append('$4\r\n🐙\r\n');
    expect(parser.parse()).toBe('🐙');

    parser.reset();
    parser.append('?x\r\n');
    expect(() => parser.parse()).toThrow('Unknown RESP type');

    const encoded = encodeRespCommand(['A', 'b']);
    expect(encoded).toBe('*2\r\n$1\r\nA\r\n$1\r\nb\r\n');
  });
});

// ---------------------------------------------------------------------------
// Live Redis verification (opt-in when Redis is reachable)
// ---------------------------------------------------------------------------
// Default target: redis://127.0.0.1:6379/15 (db 15 is reserved for these tests).
// Override with ORBIT_TEST_REDIS_URL=redis://[:password@]host:port/db.
// Set ORBIT_TEST_REDIS=0 (or false/off/no) to force-skip.
// The suite skips cleanly when the server is unreachable. All keys use a
// unique per-run prefix; no live test ever calls FLUSHDB/FLUSHALL.
const LIVE_REDIS_URL = process.env.ORBIT_TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';
const liveForcedOff = ['0', 'false', 'off', 'no'].includes(
  String(process.env.ORBIT_TEST_REDIS ?? '').toLowerCase()
);

/** Fast Redis reachability probe: raw TCP PING with a short timeout (Bun.RedisClient can hang ~30s on a closed port). */
async function probeRedisUrl(url: string, timeoutMs = 750): Promise<{ ok: boolean; host: string; port: number }> {
  let host = '127.0.0.1';
  let port = 6379;
  try {
    const parsed = new URL(url);
    host = parsed.hostname || host;
    port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  } catch {
    return { ok: false, host, port };
  }
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean, socket?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.end?.(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    (timer as any).unref?.();
    Bun.connect({
      hostname: host,
      port,
      socket: {
        open(socket) {
          try { socket.write('*1\r\n$4\r\nPING\r\n'); } catch { finish(false, socket); }
        },
        data(socket, data) {
          if (Buffer.from(data).toString().includes('PONG')) finish(true, socket);
        },
        error() { finish(false); },
        close() { finish(false); },
      },
    }).catch(() => finish(false));
  });
  return { ok, host, port };
}

const redisLive = liveForcedOff ? false : (await probeRedisUrl(LIVE_REDIS_URL)).ok;
// A password-protected Redis rejects the anonymous PING used by the gate; allow
// forcing live tests on via ORBIT_TEST_REDIS=1 when credentials come from the URL.
const forceLive = ['1', 'true', 'on', 'yes'].includes(String(process.env.ORBIT_TEST_REDIS ?? '').toLowerCase());
const liveEnabled = liveForcedOff ? false : (redisLive || forceLive);

describe.skipIf(!liveEnabled)('RedisStore — live Redis', () => {
  const runId = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const PREFIX = `orbit:test:cache:${runId}:`;

  /** Raw client on the same URL/db used to verify wire-level state. */
  async function withRaw<T>(fn: (client: any) => Promise<T>): Promise<T> {
    const raw = new Bun.RedisClient(LIVE_REDIS_URL);
    await raw.connect();
    try {
      return await fn(raw);
    } finally {
      raw.close();
    }
  }

  /** Remove only keys created by this run. */
  async function cleanupPrefix(prefix = PREFIX): Promise<void> {
    await withRaw(async (raw) => {
      const keys: string[] = await raw.send('KEYS', [prefix + '*']);
      for (const key of keys) await raw.send('DEL', [key]);
    });
  }

  function makeStore(extra: Record<string, any> = {}): RedisStore {
    return new RedisStore({ url: LIVE_REDIS_URL, keyPrefix: PREFIX, commandTimeoutMs: 2000, ...extra });
  }

  test('connects lazily, pings, selects db 15 and isolates by keyPrefix', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'basic:' });
    expect((store as any).client).toBeNull();
    expect(await store.ping()).toBe('PONG');
    expect((store as any).client).not.toBeNull();

    await store.set('k', { hello: 'world' });
    // Visible in the target db under the prefixed name
    const keys: string[] = await withRaw((raw) => raw.send('KEYS', [PREFIX + 'basic:*']));
    expect(keys).toEqual([PREFIX + 'basic:k']);
    // Not visible under a different prefix
    const otherStore = makeStore({ keyPrefix: PREFIX + 'other:' });
    expect(await otherStore.get('k')).toBeUndefined();
    expect(await otherStore.has('k')).toBe(false);

    await store.del('k');
    expect(await store.get('k')).toBeUndefined();
    await store.disconnect();
    await otherStore.disconnect();
  });

  test('set/get/del round-trip for JSON values, unicode and falsy values', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'values:' });
    const cases: Array<[string, any]> = [
      ['object', { a: 1, nested: [true, null, 'x'] }],
      ['string', 'héllo 🐙'],
      ['number', 42],
      ['zero', 0],
      ['false', false],
      ['null', null],
      ['array', [1, 'two', { three: 3 }]],
      ['empty', ''],
    ];
    for (const [key, value] of cases) {
      await store.set(key, value);
      expect(await store.get(key), key).toEqual(value);
    }
    expect(await store.has('object')).toBe(true);
    await store.del('object');
    expect(await store.has('object')).toBe(false);
    expect(await store.get('object')).toBeUndefined();
    // Deleting a missing key is a no-op
    await store.del('never-existed');

    // undefined cannot be represented in JSON — descriptive error
    await expect(store.set('undef', undefined as any)).rejects.toThrow('cannot cache undefined value');
    await store.reset();
    await store.disconnect();
  });

  test('ttl expiry (SETEX) removes keys after the window', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'ttl:' });
    await store.set('short', 'value', 1);
    expect(await store.get<string>('short')).toBe('value');
    expect(await store.has('short')).toBe(true);
    await Bun.sleep(1200);
    expect(await store.get('short')).toBeUndefined();
    expect(await store.has('short')).toBe(false);

    // default ttl option applies when set() has no explicit ttl
    const withTtl = makeStore({ keyPrefix: PREFIX + 'ttl2:', ttl: 1 });
    await withTtl.set('default-ttl', 'x');
    await Bun.sleep(1200);
    expect(await withTtl.get('default-ttl')).toBeUndefined();
    await withTtl.disconnect();
    await store.disconnect();
  });

  test('keys(pattern) strips prefix and honors glob patterns', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'keys:' });
    await store.set('user:1', 1);
    await store.set('user:2', 2);
    await store.set('post:1', 3);
    await store.set('other', 4);
    const all = (await store.keys('*')).sort();
    expect(all).toEqual(['other', 'post:1', 'user:1', 'user:2']);
    expect((await store.keys('user:*')).sort()).toEqual(['user:1', 'user:2']);
    expect((await store.keys('user:?')).sort()).toEqual(['user:1', 'user:2']);
    expect(await store.keys('post:*')).toEqual(['post:1']);
    // Non-matching glob metacharacters are literal in Redis KEYS patterns
    expect(await store.keys('user:1')).toEqual(['user:1']);
    await store.reset();
    expect(await store.keys('*')).toEqual([]);
    await store.disconnect();
  });

  test('mget/mset/mdel batch operations honor prefix and ttl', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'batch:' });
    await store.mset([
      { key: 'a', value: { n: 1 } },
      { key: 'b', value: [1, 2] },
      { key: 'c', value: 'three', ttl: 1 },
    ]);
    expect(await store.mget('a', 'b', 'missing', 'c')).toEqual([{ n: 1 }, [1, 2], undefined, 'three']);
    expect(await store.mget()).toEqual([]);
    await Bun.sleep(1200);
    expect(await store.mget('a', 'b', 'c')).toEqual([{ n: 1 }, [1, 2], undefined]);
    await store.mdel('a', 'b');
    expect(await store.mget('a', 'b')).toEqual([undefined, undefined]);
    await store.mdel();
    await store.reset();
    await store.disconnect();
  });

  test('wrap via CacheService caches results and reuses cached value', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'wrap:' });
    const cache = new CacheService({ store });
    let calls = 0;
    const compute = async () => ({ value: ++calls });
    expect(await cache.wrap('expensive', compute, 1)).toEqual({ value: 1 });
    expect(await cache.wrap('expensive', compute, 1)).toEqual({ value: 1 });
    expect(calls).toBe(1);
    await Bun.sleep(1200);
    expect(await cache.wrap('expensive', compute, 1)).toEqual({ value: 2 });
    expect(calls).toBe(2);
    await store.reset();
    await store.disconnect();
  });

  test('reset() with a prefix leaves other keys in db 15 untouched', async () => {
    const storeA = makeStore({ keyPrefix: PREFIX + 'resetA:' });
    const storeB = makeStore({ keyPrefix: PREFIX + 'resetB:' });
    await storeA.set('a1', 1);
    await storeA.set('a2', 2);
    await storeB.set('b1', 3);
    await storeA.reset();
    expect(await storeA.keys('*')).toEqual([]);
    expect(await storeB.get<number>('b1')).toBe(3);
    await storeB.reset();
    await storeA.disconnect();
    await storeB.disconnect();
  });

  test('keyPrefix containing glob metacharacters is matched literally for keys()/reset()', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'odd[1]*?:' });
    await store.set('a', 1);
    await store.set('b', 2);
    expect((await store.keys('*')).sort()).toEqual(['a', 'b']);
    expect((await store.keys('a')).length).toBe(1);
    await store.reset();
    expect(await store.keys('*')).toEqual([]);
    await store.disconnect();
  });

  test('handles many concurrent commands without response mix-ups', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'concurrent:' });
    const count = 40;
    await Promise.all(
      Array.from({ length: count }, (_, i) => store.set(`key:${i}`, { index: i }, 30))
    );
    const values = await Promise.all(
      Array.from({ length: count }, (_, i) => store.get<any>(`key:${i}`))
    );
    for (let i = 0; i < count; i++) {
      expect(values[i]).toEqual({ index: i });
    }
    const pongs = await Promise.all(Array.from({ length: 25 }, () => store.ping()));
    expect(pongs.every((p) => p === 'PONG')).toBe(true);
    await store.reset();
    await store.disconnect();
  });

  test('close/reconnect: lazy reconnect after disconnect and explicit connect are idempotent', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'reconnect:' });
    await store.set('persisted', 'yes');
    await store.disconnect();
    expect((store as any).client).toBeNull();
    // Next command reconnects transparently
    expect(await store.get<string>('persisted')).toBe('yes');
    expect((store as any).client).not.toBeNull();
    const first = (store as any).client;
    await store.connect(); // no-op while connected
    expect((store as any).client).toBe(first);
    await store.reset();
    await store.disconnect();
    // Explicit connect on a fresh store
    const fresh = makeStore({ keyPrefix: PREFIX + 'reconnect2:' });
    await fresh.connect();
    await fresh.set('a', 1);
    expect(await fresh.get<number>('a')).toBe(1);
    await fresh.disconnect();
  });

  test('invalid credentials / unreachable port fail cleanly without poisoning state', async () => {
    // Wrong password against a no-auth server: Redis returns an AUTH error.
    const badAuth = new RedisStore({ url: LIVE_REDIS_URL, password: 'definitely-wrong-password', commandTimeoutMs: 1000 });
    await expect(badAuth.ping()).rejects.toThrow();
    expect((badAuth as any).client).toBeNull();

    // Closed port: connection refused
    const refused = new RedisStore({ url: 'redis://127.0.0.1:1/15', commandTimeoutMs: 500 });
    await expect(refused.ping()).rejects.toThrow();
    expect((refused as any).client).toBeNull();
  });

  test('command timeout fires on a stalled socket', async () => {
    const store = makeStore({ keyPrefix: PREFIX + 'timeout:', commandTimeoutMs: 30 });
    // Replace the socket with one that never replies.
    const original = (store as any).client;
    (store as any).client = { write() {}, end() {} };
    await expect(store.set('x', 1)).rejects.toThrow('Redis command timed out');
    (store as any).client = original;
    await store.disconnect();
  });

  afterAll(async () => {
    await cleanupPrefix();
  });
});