# @galaxy-stack/orbit-cache

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-cache.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-cache)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-cache
```
## Mô tả
Module caching cho Orbit với hỗ trợ Memory store và Redis store.

## Tính năng chính

### 1. Cache Stores
- **MemoryStore**: In-memory cache (mặc định)
- **RedisStore**: Redis-based cache

### 2. Cache Decorators
```typescript
import { Cacheable, CacheEvict, CachePut } from '@galaxy-stack/orbit-cache';

class UserService {
  @Cacheable({ key: 'user:{id}', ttl: 3600 })
  async getUser(id: number) {
    return await this.db.findUser(id);
  }

  @CacheEvict({ key: 'user:{id}' })
  async updateUser(id: number, data: any) {
    return await this.db.updateUser(id, data);
  }

  @CachePut({ key: 'user:{id}', ttl: 3600 })
  async refreshUser(id: number) {
    return await this.db.findUser(id);
  }
}
```

## Cấu hình Module

### Memory Store
```typescript
import { CacheModule } from '@galaxy-stack/orbit-cache';

@Module({
  imports: [
    CacheModule.forRoot({
      store: 'memory',
      ttl: 300,  // 5 phút
      max: 100,  // Tối đa 100 items
    }),
  ],
})
class AppModule {}
```

### Redis Store
```typescript
CacheModule.forRoot({
  store: 'redis',
  url: 'redis://localhost:6379',
  ttl: 3600,
  keyPrefix: 'myapp:',
})
```

### Async Configuration
```typescript
CacheModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    store: config.get('CACHE_STORE'),
    url: config.get('REDIS_URL'),
  }),
})
```

## Cache Service

```typescript
import { CacheService } from '@galaxy-stack/orbit-cache';

class MyService {
  constructor(private cache: CacheService) {}

  async getData() {
    // Get from cache
    const cached = await this.cache.get('my-key');
    if (cached) return cached;

    // Set to cache
    const data = await fetchData();
    await this.cache.set('my-key', data, 3600);
    return data;
  }

  async clearCache() {
    await this.cache.del('my-key');
    // hoặc
    await this.cache.reset();  // Clear all
  }
}
```

## Cache Methods

```typescript
interface CacheService {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: any, ttl?: number): Promise<void>;
  del(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
  reset(): Promise<void>;
  keys(pattern?: string): Promise<string[]>;
}
```

## TTL (Time To Live)
- Tính bằng giây
- `0` = không expire
- Mặc định: 0 khi không cấu hình `ttl`

## Interceptor key semantics (CacheInterceptor)

Applied with `@UseInterceptors(CacheInterceptor)` (provided by `CacheModule`).
For real HTTP requests `context.getArgs()` is `[request, response, next]`:

- Static `@CacheKey('product')` → `<base>:<METHOD>:<pathname><search>`
  (e.g. `product:GET:/products/1`), so parameterized routes never collide and
  query strings are part of the scope.
- Function keys (`@CacheKey((req) => ...)`, `@CacheEvict(fn)`, `@CachePut(fn)`)
  receive `(request, response, next)` and the returned string is used verbatim.
- `@CacheEvict('product')` deletes `product` plus the `product:*` family (and
  supports wildcard patterns like `product:*` via `keys()` + `mdel`).
- `@CachePut` uses the same derivation as `@CacheKey`; stacked with `@CacheEvict`
  it evicts first, then stores the fresh result.
- Unit-mock contexts without a Web Request keep legacy arg-hash keys.

Stores: `MemoryStore` (`max` LRU, `ttl`, glob `keys()` with `*`/`?` only,
`cleanup()`/`size()`) and `RedisStore` (incremental RESP parser, `url` /
`host`/`port`/`password`/`db`, `keyPrefix`, `commandTimeoutMs`). `redis` store
connects lazily on first command.

## Migration from <= 0.1.10

**Static `@CacheKey` keys are now URL-scoped.** Since 0.1.11 a static
`@CacheKey('product')` resolves to `<base>:<METHOD>:<pathname><search>`, e.g.
`product:GET:/products/1` or `product:GET:/products?page=2` (previously the key
was `product:<hash-of-args>`, which hashed the request object itself and made
every request share one entry on parameterized routes).

- Legacy `product:<hash>` entries are **not read** by the new interceptor and
  will not be evicted by `@CacheEvict('product')` unless they match the
  `product:*` family pattern. Flush or evict once after upgrading (call
  `cache.reset()` / `cache.del(...)` for affected keys, or wait for their TTL).
- Function keys (`@CacheKey((req) => ...)`, `@CacheEvict(fn)`, `@CachePut(fn)`)
  are **unchanged**: they receive `(request, response, next)` and the returned
  string is used verbatim.
- Non-HTTP contexts (unit-mock execution contexts without a Web `Request`) keep
  the legacy arg-hash suffix so existing tests/mocks behave as before.
- `@CachePut` uses the same derivation as `@CacheKey`; `@CacheEvict('product')`
  removes `product` plus the `product:*` family (wildcard patterns such as
  `product:*` are supported through `keys()` + `mdel`).

## Live Redis tests

`RedisStore` integration tests run against a real Redis server and skip
automatically when Redis is unreachable:

```bash
# Default: redis://127.0.0.1:6379/15 (db 15 is reserved; no FLUSHDB is used)
bun test packages/cache/src/stores/redis.store.test.ts

# Custom server / database
ORBIT_TEST_REDIS_URL=redis://:pass@127.0.0.1:6379/15 bun test packages/cache/src/stores/redis.store.test.ts

# Force-skip the live block
ORBIT_TEST_REDIS=0 bun test packages/cache/src/stores/redis.store.test.ts

# Force-enable when the server requires AUTH (gate PING is anonymous)
ORBIT_TEST_REDIS=1 ORBIT_TEST_REDIS_URL=redis://:pass@host:6379/15 bun test ...
```
Live tests use a unique per-run key prefix and delete only their own keys.
