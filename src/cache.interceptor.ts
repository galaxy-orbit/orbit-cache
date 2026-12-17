import 'reflect-metadata';
import type { CallHandler, ExecutionContext } from '@galaxy-stack/orbit-core';
import { CACHE_KEY_METADATA, CACHE_TTL_METADATA } from './decorators/cache.decorators';
import { CacheService } from './cache.service';

export type { CallHandler, ExecutionContext };

export const CACHE_EVICT_METADATA = 'cache:evict';
export const CACHE_PUT_METADATA = 'cache:put';

type KeyInput = string | ((...args: any[]) => string);

function isRequestLike(value: any): value is { url: string; method?: string; headers?: unknown } {
  if (!value || typeof value !== 'object') return false;
  if (typeof Request !== 'undefined' && value instanceof Request) return true;
  return typeof value.url === 'string' && typeof value.method === 'string';
}

function hasWildcard(key: string): boolean {
  return key.includes('*') || key.includes('?');
}

/**
 * Cache interceptor for `@CacheKey` / `@UseCache` / `@CacheEvict` / `@CachePut`.
 *
 * Key derivation (real HTTP requests, where `getArgs()` is
 * `[request, response, next]`):
 * - static keys are URL-scoped: `<base>:<METHOD>:<pathname><search>` so
 *   `GET /products/1` and `GET /products/2` never share an entry;
 * - function keys receive `(request, response, next)` and their returned
 *   string is used verbatim;
 * - `@CacheEvict` deletes the exact key plus every URL-scoped variant
 *   (`<key>:*`), so `@CacheEvict('products:all')` clears
 *   `products:all:GET:/products`;
 * - wildcard keys (`products:*`) delete matching entries directly.
 *
 * Legacy/unit contexts without a Web Request keep the historical behaviour:
 * static keys are suffixed with a hash of the handler arguments, and function
 * keys receive the raw `getArgs()` values.
 */
export class CacheInterceptor {
  constructor(
    private readonly cacheService: CacheService,
    private readonly defaultTtl: number = 0
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<any> {
    const handler = context.getHandler();
    const target = context.getClass();

    const evictKeys: KeyInput[] | undefined = Reflect.getMetadata(
      CACHE_EVICT_METADATA,
      target.prototype,
      handler.name
    );
    const putKey: KeyInput | undefined = Reflect.getMetadata(
      CACHE_PUT_METADATA,
      target.prototype,
      handler.name
    );

    if (evictKeys && evictKeys.length > 0) {
      for (const rawKey of evictKeys) {
        const resolved = this.resolveRawKey(rawKey, context);
        if (resolved !== undefined) {
          await this.evictKey(resolved);
        }
      }
      // A handler may stack CacheEvict and CachePut: after invalidating, store the fresh result.
      if (!putKey) {
        return next.handle();
      }
    }

    const ttl: number = Reflect.getMetadata(CACHE_TTL_METADATA, target.prototype, handler.name)
      ?? this.defaultTtl;

    if (putKey) {
      const result = await next.handle();
      const key = this.resolveScopedKey(putKey, context);
      if (key !== undefined) {
        await this.cacheService.set(key, result, ttl);
      }
      return result;
    }

    const cacheKey: KeyInput | undefined = Reflect.getMetadata(
      CACHE_KEY_METADATA,
      target.prototype,
      handler.name
    );

    if (!cacheKey) {
      return next.handle();
    }

    const key = this.resolveScopedKey(cacheKey, context);
    if (key === undefined) {
      return next.handle();
    }

    const cached = await this.cacheService.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const result = await next.handle();
    await this.cacheService.set(key, result, ttl);
    return result;
  }

  /** Resolve a CacheKey/CachePut key: function keys verbatim, static keys URL-scoped / arg-hashed. */
  private resolveScopedKey(input: KeyInput, context: ExecutionContext): string | undefined {
    if (typeof input === 'function') {
      return this.normalizeKey(input(...context.getArgs()));
    }
    if (typeof input !== 'string') {
      return undefined;
    }
    return this.buildKey(input, context);
  }

  /** Resolve the base key used for eviction (no request suffix; wildcards preserved). */
  private resolveRawKey(input: KeyInput, context: ExecutionContext): string | undefined {
    if (typeof input === 'function') {
      return this.normalizeKey(input(...context.getArgs()));
    }
    if (typeof input !== 'string') {
      return undefined;
    }
    return input;
  }

  private normalizeKey(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const key = String(value);
    return key.length === 0 ? undefined : key;
  }

  private buildKey(baseKey: string, context: ExecutionContext): string {
    const request = this.getHttpRequest(context);
    if (request) {
      const scope = this.urlScope(request);
      if (scope) {
        return `${baseKey}:${scope}`;
      }
    }

    const args = context.getArgs();
    if (!args || args.length === 0) {
      return baseKey;
    }

    return `${baseKey}:${this.hashString(JSON.stringify(args))}`;
  }

  /** Locate the Web Request for this invocation (Orbit puts it first in getArgs(); Nest hosts use switchToHttp). */
  private getHttpRequest(context: ExecutionContext): { url: string; method?: string } | null {
    let args: any[] = [];
    try {
      args = context.getArgs() || [];
    } catch {
      args = [];
    }
    if (isRequestLike(args[0])) {
      return args[0];
    }
    try {
      const req = context.switchToHttp?.().getRequest?.();
      if (isRequestLike(req)) return req;
    } catch {
      // ignore malformed custom contexts
    }
    return null;
  }

  private urlScope(request: { url: string; method?: string }): string | null {
    try {
      const url = new URL(request.url, 'http://localhost');
      const method = (request.method || 'GET').toUpperCase();
      return `${method}:${url.pathname}${url.search}`;
    } catch {
      return null;
    }
  }

  private async evictKey(key: string): Promise<void> {
    if (hasWildcard(key)) {
      await this.evictPattern(key);
      return;
    }
    await this.cacheService.del(key);
    await this.evictPattern(`${key}:*`);
  }

  private async evictPattern(pattern: string): Promise<void> {
    try {
      const keys = await this.cacheService.keys(pattern);
      if (keys && keys.length > 0) {
        await this.cacheService.mdel(...keys);
      }
    } catch {
      // Stores that do not support pattern listing simply skip family eviction.
    }
  }

  private hashString(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
  }
}
