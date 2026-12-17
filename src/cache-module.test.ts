import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  CacheModule,
  CacheService,
  CacheInterceptor,
  CACHE_MANAGER,
  CACHE_SERVICE,
  CACHE_OPTIONS,
  MemoryStore,
  Cache,
  Cacheable,
  CacheEvict,
  CachePut,
  CacheKey,
  CacheTTL,
  UseCache,
} from './index';
import { Container } from '@galaxy-stack/orbit-core';

describe('CacheModule', () => {
  test('register provides CacheService, Cache, CACHE_SERVICE and the string CACHE_MANAGER token', async () => {
    const mod = CacheModule.register({ store: 'memory', ttl: 30, max: 10 });
    expect(mod.module).toBe(CacheModule);
    expect(mod.exports).toContain(CACHE_MANAGER);
    expect(CACHE_MANAGER).toBe('CACHE_MANAGER');

    const cacheProvider = (mod.providers as any[]).find((p: any) => p.provide === CACHE_MANAGER) as any;
    expect(cacheProvider).toMatchObject({ provide: 'CACHE_MANAGER', useExisting: CACHE_SERVICE });

    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const viaService = await container.resolve(CacheService);
    const viaManager = await container.resolve<CacheService>(CACHE_MANAGER as any);
    expect(viaManager).toBe(viaService);

    await viaManager.set('k', 'v');
    expect((await viaService.get('k')) as any).toBe('v');
  });

  test('forRoot is an alias of register', async () => {
    const mod = CacheModule.forRoot({ store: 'memory', ttl: 5 });
    expect(mod.module).toBe(CacheModule);
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const cache = await container.resolve(CacheService);
    expect(cache).toBeInstanceOf(CacheService);
    const options = await container.resolve(CacheModule ? CACHE_OPTIONS : CACHE_OPTIONS);
    expect((options as any).ttl).toBe(5);
  });

  test("register({ store: 'redis' }) builds a RedisStore without connecting eagerly", async () => {
    const mod = CacheModule.register({ store: 'redis', host: '127.0.0.1', port: 6399, ttl: 10 });
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const cache = await container.resolve(CacheService);
    expect(cache.getStore().constructor.name).toBe('RedisStore');
  });

  test('registerAsync resolves options and aliases', async () => {
    const mod = CacheModule.forRootAsync({
      useFactory: async () => ({ store: 'memory' as const, ttl: 12 }),
    });
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const cache = await container.resolve(CacheService);
    await cache.set('a', 1);
    expect((await (await container.resolve<CacheService>(CACHE_MANAGER as any)).get('a')) as any).toBe(1);
  });

  test('register exposes a resolvable CacheInterceptor wired to the cache + default ttl', async () => {
    const mod = CacheModule.register({ store: 'memory', ttl: 45 });
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const interceptor = await container.resolve(CacheInterceptor);
    expect(interceptor).toBeInstanceOf(CacheInterceptor);
    expect(mod.exports).toContain(CacheInterceptor);
  });
});

describe('cache public aliases and decorators', () => {
  test('Cache is the CacheService class and Cacheable is UseCache', () => {
    expect(Cache).toBe(CacheService);
    expect(Cacheable).toBe(UseCache);
  });

  test('Cacheable + object-form CacheEvict/CachePut store usable metadata', () => {
    class Demo {
      @Cacheable({ key: 'products:all', ttl: 60 })
      all() { return []; }

      @CacheEvict({ key: 'products:all' })
      @CachePut({ key: (id: string) => `product:${id}` })
      update(id: string) { return id; }
    }

    expect(Reflect.getMetadata('cache:key', Demo.prototype, 'all')).toBe('products:all');
    expect(Reflect.getMetadata('cache:ttl', Demo.prototype, 'all')).toBe(60);
    expect(Reflect.getMetadata('cache:evict', Demo.prototype, 'update')).toEqual(['products:all']);
    const put = Reflect.getMetadata('cache:put', Demo.prototype, 'update');
    expect(typeof put).toBe('function');
    expect(put('7')).toBe('product:7');
  });

  test('CacheKey/CacheTTL positional metadata remains unchanged', () => {
    class Demo {
      @CacheKey('users:all')
      @CacheTTL(5)
      list() { return []; }
    }
    expect(Reflect.getMetadata('cache:key', Demo.prototype, 'list')).toBe('users:all');
    expect(Reflect.getMetadata('cache:ttl', Demo.prototype, 'list')).toBe(5);
  });
});
