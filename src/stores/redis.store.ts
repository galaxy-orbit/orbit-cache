import type { CacheStore } from '../interfaces/cache-store.interface';
import { RespParser, encodeRespCommand, type RespValue } from './resp-parser';

export interface RedisStoreOptions {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  ttl?: number;
  keyPrefix?: string;
  /** Optional `redis://[:password@]host:port[/db]` URL. Explicit host/port/password/db take precedence. */
  url?: string;
  /** Per-command timeout in milliseconds (default 5000). */
  commandTimeoutMs?: number;
}

export interface ParsedCacheRedisUrl {
  host: string;
  port: number;
  password?: string;
  db?: number;
}

/** Parse a `redis://` URL into connection parts. Returns null for unparseable URLs. */
export function parseCacheRedisUrl(url: string | undefined): ParsedCacheRedisUrl | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') return null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
    const dbSegment = parsed.pathname.replace(/^\//, '');
    const db = dbSegment ? Number.parseInt(dbSegment, 10) : undefined;
    return {
      host: parsed.hostname || 'localhost',
      port: Number.isNaN(port) ? 6379 : port,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      db: db !== undefined && !Number.isNaN(db) ? db : undefined,
    };
  } catch {
    return null;
  }
}

export class RedisStore implements CacheStore {
  private client: any = null;
  private connecting: Promise<void> | null = null;
  private readonly options: RedisStoreOptions;
  private readonly keyPrefix: string;
  private readonly defaultTtl: number;
  private readonly parser = new RespParser();
  private pendingResponses: Array<{ resolve: (value: any) => void; reject: (reason: any) => void }> = [];
  private readonly timeoutMs: number;

  constructor(options: RedisStoreOptions = {}) {
    this.options = options;
    this.keyPrefix = options.keyPrefix || '';
    this.defaultTtl = options.ttl || 0;
    this.timeoutMs = options.commandTimeoutMs ?? 5000;
  }

  private connectionTarget(): { hostname: string; port: number; password?: string; db?: number } {
    const fromUrl = parseCacheRedisUrl(this.options.url);
    return {
      hostname: this.options.host || fromUrl?.host || 'localhost',
      port: this.options.port || fromUrl?.port || 6379,
      password: this.options.password ?? fromUrl?.password,
      db: this.options.db ?? fromUrl?.db,
    };
  }

  async connect(): Promise<void> {
    if (this.client) return;
    const target = this.connectionTarget();

    let socketRef: any = null;
    const socket = await Bun.connect({
      hostname: target.hostname,
      port: target.port,
      socket: {
        data: (_socket, data) => {
          // Ignore frames from a socket that was replaced by a reconnect.
          if (socketRef && this.client !== socketRef) return;
          this.handleData(data);
        },
        error: (_socket, error) => {
          if (socketRef && this.client !== socketRef) return;
          this.failPending(error instanceof Error ? error : new Error(String(error)));
        },
        close: () => {
          // A stale socket closing after a reconnect must not tear down the new client.
          if (socketRef && this.client !== socketRef) return;
          this.client = null;
          this.parser.reset();
          this.failPending(new Error('Redis connection closed'));
        },
      },
    });

    socketRef = socket;
    this.client = socket;
    this.parser.reset();

    try {
      if (target.password) {
        await this.sendCommand('AUTH', target.password);
      }

      if (target.db) {
        await this.sendCommand('SELECT', String(target.db));
      }
    } catch (error) {
      // AUTH/SELECT failure must not leave a half-configured client cached.
      await this.disconnect();
      throw error;
    }
  }

  /** Feed raw socket bytes through the incremental RESP parser. */
  handleData(data: Uint8Array | string): void {
    try {
      this.parser.append(data);
      let value: RespValue | undefined;
      while ((value = this.parser.parse()) !== undefined) {
        const pending = this.pendingResponses.shift();
        if (!pending) continue;
        if (value instanceof Error) pending.reject(value);
        else pending.resolve(value);
      }
    } catch (error) {
      this.parser.reset();
      this.failPending(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private failPending(error: Error): void {
    const pending = this.pendingResponses;
    this.pendingResponses = [];
    for (const entry of pending) entry.reject(error);
  }

  private async ensureConnected(): Promise<void> {
    if (this.client) return;
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => {
        this.connecting = null;
      });
    }
    await this.connecting;
  }

  private async sendCommand(...args: string[]): Promise<any> {
    if (!this.client) {
      await this.ensureConnected();
    }
    if (!this.client) {
      throw new Error('Redis not connected');
    }

    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (value: any) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (reason: any) => {
          clearTimeout(timer);
          reject(reason);
        },
      };
      const timer = setTimeout(() => {
        const index = this.pendingResponses.indexOf(entry);
        if (index !== -1) this.pendingResponses.splice(index, 1);
        reject(new Error(`Redis command timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      (timer as any)?.unref?.();

      this.pendingResponses.push(entry);

      try {
        this.client.write(encodeRespCommand(args));
      } catch (error) {
        const index = this.pendingResponses.indexOf(entry);
        if (index !== -1) this.pendingResponses.splice(index, 1);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private prefixKey(key: string): string {
    return this.keyPrefix + key;
  }

  /** Escape Redis glob metacharacters so a literal keyPrefix never acts as a pattern. */
  private escapeGlobPattern(value: string): string {
    return value.replace(/[\\*?[\]]/g, (match) => '\\' + match);
  }

  /** PING the server (connects lazily). Useful for health checks and live test gating. */
  async ping(): Promise<string> {
    const result = await this.sendCommand('PING');
    return typeof result === 'string' ? result : String(result);
  }

  async get<T>(key: string): Promise<T | undefined> {
    try {
      const result = await this.sendCommand('GET', this.prefixKey(key));
      if (result === null || result === undefined) return undefined;
      if (typeof result === 'string') {
        try {
          return JSON.parse(result) as T;
        } catch {
          return undefined;
        }
      }
      return result as T;
    } catch {
      return undefined;
    }
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const prefixedKey = this.prefixKey(key);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error(`RedisStore: cannot cache undefined value for key "${key}" (use del() to remove keys)`);
    }
    const effectiveTtl = ttl ?? this.defaultTtl;

    if (effectiveTtl > 0) {
      await this.sendCommand('SETEX', prefixedKey, String(effectiveTtl), serialized);
    } else {
      await this.sendCommand('SET', prefixedKey, serialized);
    }
  }

  async del(key: string): Promise<void> {
    await this.sendCommand('DEL', this.prefixKey(key));
  }

  async reset(): Promise<void> {
    if (this.keyPrefix) {
      const keys = await this.keys('*');
      if (keys.length > 0) {
        await this.sendCommand('DEL', ...keys.map(k => this.prefixKey(k)));
      }
    } else {
      await this.sendCommand('FLUSHDB');
    }
  }

  async keys(pattern: string = '*'): Promise<string[]> {
    const matchPattern = this.keyPrefix
      ? this.escapeGlobPattern(this.keyPrefix) + pattern
      : pattern;
    const result = await this.sendCommand('KEYS', matchPattern);
    if (!Array.isArray(result)) return [];
    return result
      .filter((key: unknown): key is string => typeof key === 'string')
      .map((key: string) => (this.keyPrefix && key.startsWith(this.keyPrefix) ? key.slice(this.keyPrefix.length) : key));
  }

  async has(key: string): Promise<boolean> {
    const result = await this.sendCommand('EXISTS', this.prefixKey(key));
    return result === 1;
  }

  async mget<T>(...keys: string[]): Promise<(T | undefined)[]> {
    if (keys.length === 0) return [];

    const result = await this.sendCommand('MGET', ...keys.map(k => this.prefixKey(k)));
    if (!Array.isArray(result)) return keys.map(() => undefined);
    return result.map((value: unknown) => {
      if (value === null || value === undefined) return undefined;
      if (typeof value !== 'string') return value as T;
      try {
        return JSON.parse(value) as T;
      } catch {
        return undefined;
      }
    });
  }

  async mset(keyValuePairs: Array<{ key: string; value: any; ttl?: number }>): Promise<void> {
    for (const { key, value, ttl } of keyValuePairs) {
      await this.set(key, value, ttl);
    }
  }

  async mdel(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.sendCommand('DEL', ...keys.map(k => this.prefixKey(k)));
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.parser.reset();
    if (client) {
      try {
        client.end();
      } catch {
        // Ignore socket teardown errors — the connection is being discarded.
      }
    }
    this.failPending(new Error('Redis connection closed'));
  }
}