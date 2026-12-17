import { describe, test, expect } from 'bun:test';
import { RedisStore, parseCacheRedisUrl } from './redis.store';
import { RespParser, encodeRespCommand } from './resp-parser';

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