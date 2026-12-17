import 'reflect-metadata';

export const CACHE_KEY_METADATA = 'cache:key';
export const CACHE_TTL_METADATA = 'cache:ttl';
export const CACHE_MANAGER_METADATA = 'cache:manager';

export interface CacheKeyOptions {
  key?: string | ((...args: any[]) => string);
  ttl?: number;
}

export function CacheKey(key: string): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    Reflect.defineMetadata(CACHE_KEY_METADATA, key, target, propertyKey);
    return descriptor;
  };
}

export function CacheTTL(ttl: number): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    Reflect.defineMetadata(CACHE_TTL_METADATA, ttl, target, propertyKey);
    return descriptor;
  };
}

export function UseCache(options?: CacheKeyOptions): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    if (options?.key) {
      Reflect.defineMetadata(CACHE_KEY_METADATA, options.key, target, propertyKey);
    }
    if (options?.ttl) {
      Reflect.defineMetadata(CACHE_TTL_METADATA, options.ttl, target, propertyKey);
    }
    return descriptor;
  };
}

export type CacheKeyInput = string | ((...args: any[]) => string);

export interface CacheEvictOptions {
  key: CacheKeyInput | CacheKeyInput[];
}

export interface CachePutOptions {
  key: CacheKeyInput;
}

function unwrapKeyOption<T>(input: T | { key: T }): T {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'key' in (input as any)) {
    return (input as any).key;
  }
  return input as T;
}

/** Alias of UseCache matching the documented Cacheable decorator name. */
export const Cacheable = UseCache;

export function CacheEvict(key: CacheKeyInput | CacheKeyInput[] | CacheEvictOptions): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const raw = unwrapKeyOption(key);
    const keys = Array.isArray(raw) ? raw : [raw];
    Reflect.defineMetadata('cache:evict', keys, target, propertyKey);
    return descriptor;
  };
}

export function CachePut(key: CacheKeyInput | CachePutOptions): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const value = unwrapKeyOption(key);
    Reflect.defineMetadata('cache:put', value, target, propertyKey);
    return descriptor;
  };
}
