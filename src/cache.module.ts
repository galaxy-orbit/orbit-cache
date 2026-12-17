import type { DynamicModule } from '@galaxy-stack/orbit-core';
import { CacheService, CACHE_SERVICE, CACHE_OPTIONS, CACHE_MANAGER } from './cache.service';
import { CacheInterceptor } from './cache.interceptor';
import type { CacheStore } from './interfaces/cache-store.interface';
import { MemoryStore } from './stores/memory.store';
import { RedisStore } from './stores/redis.store';

export type CacheStoreInput = CacheStore | 'memory' | 'redis';

export interface CacheModuleOptions {
  /** Cache store instance, or a built-in store name ('memory' | 'redis'). Defaults to an in-memory store. */
  store?: CacheStoreInput;
  ttl?: number;
  max?: number;
  /** RedisStore options (used when store is 'redis'). */
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  url?: string;
  keyPrefix?: string;
  isGlobal?: boolean;
}

function createStore(options: CacheModuleOptions = {}): CacheStore {
  const store = options.store;
  if (store && typeof store === 'object' && typeof (store as CacheStore).get === 'function') {
    return store as CacheStore;
  }

  if (store === 'redis') {
    return new RedisStore({
      host: options.host,
      port: options.port,
      password: options.password,
      db: options.db,
      url: options.url,
      keyPrefix: options.keyPrefix,
      ttl: options.ttl,
    });
  }

  return new MemoryStore({ max: options.max, ttl: options.ttl });
}

export interface CacheModuleAsyncOptions {
  imports?: any[];
  useFactory: (...args: any[]) => Promise<CacheModuleOptions> | CacheModuleOptions;
  inject?: any[];
  isGlobal?: boolean;
}

export class CacheModule {
  static register(options: CacheModuleOptions = {}): DynamicModule {
    const store = createStore(options);

    return {
      module: CacheModule,
      global: options.isGlobal ?? false,
      providers: [
        {
          provide: CACHE_OPTIONS,
          useValue: options,
        },
        {
          provide: CACHE_SERVICE,
          useValue: new CacheService({ store, ttl: options.ttl, max: options.max }),
        },
        {
          provide: CacheService,
          useExisting: CACHE_SERVICE,
        },
        {
          provide: CACHE_MANAGER,
          useExisting: CACHE_SERVICE,
        },
        {
          provide: CacheInterceptor,
          useFactory: (cache: CacheService, opts: CacheModuleOptions) =>
            new CacheInterceptor(cache, opts.ttl ?? 0),
          inject: [CACHE_SERVICE, CACHE_OPTIONS],
        },
      ],
      exports: [CACHE_SERVICE, CacheService, CACHE_MANAGER, CacheInterceptor],
    };
  }

  /** Alias of CacheModule.register. */
  static forRoot(options: CacheModuleOptions = {}): DynamicModule {
    return CacheModule.register(options);
  }

  static registerAsync(options: CacheModuleAsyncOptions): DynamicModule {
    return {
      module: CacheModule,
      global: options.isGlobal ?? false,
      imports: options.imports || [],
      providers: [
        {
          provide: CACHE_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject || [],
        },
        {
          provide: CACHE_SERVICE,
          useFactory: (opts: CacheModuleOptions) => {
            return new CacheService({ store: createStore(opts), ttl: opts.ttl, max: opts.max });
          },
          inject: [CACHE_OPTIONS],
        },
        {
          provide: CacheService,
          useExisting: CACHE_SERVICE,
        },
        {
          provide: CACHE_MANAGER,
          useExisting: CACHE_SERVICE,
        },
        {
          provide: CacheInterceptor,
          useFactory: (cache: CacheService, opts: CacheModuleOptions) =>
            new CacheInterceptor(cache, opts.ttl ?? 0),
          inject: [CACHE_SERVICE, CACHE_OPTIONS],
        },
      ],
      exports: [CACHE_SERVICE, CacheService, CACHE_MANAGER, CacheInterceptor],
    };
  }

  /** Alias of CacheModule.registerAsync. */
  static forRootAsync(options: CacheModuleAsyncOptions): DynamicModule {
    return CacheModule.registerAsync(options);
  }
}
