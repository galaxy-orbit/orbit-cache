import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  OrbitFactory,
  Module,
  Controller,
  Get,
  Param,
  Post,
  UseInterceptors,
  Injectable,
} from '@galaxy-stack/orbit-core';
import { CacheModule, CacheService, CacheInterceptor, CacheKey, CacheTTL, CacheEvict, CachePut } from './index';

let calls: string[] = [];

@Injectable()
class ProductService {
  async getProduct(id: string) {
    calls.push(`get:${id}`);
    return { id, name: `Product ${id}`, calls: calls.length };
  }

  async list() {
    calls.push('list');
    return [{ id: '1' }, { id: '2' }];
  }

  async update(id: string, body: any) {
    calls.push(`update:${id}`);
    return { id, ...body };
  }

  async latest() {
    calls.push('latest');
    return { id: 'latest' };
  }
}

@Controller('products')
@UseInterceptors(CacheInterceptor)
class ProductsController {
  constructor(private readonly service: ProductService) {}

  @Get()
  @CacheKey('products')
  @CacheTTL(60)
  list() {
    return this.service.list();
  }

  @Get(':id')
  @CacheKey('product')
  @CacheTTL(60)
  getOne(@Param('id') id: string) {
    return this.service.getProduct(id);
  }

  @Get(':id/static')
  @CacheKey('static')
  getStatic(@Param('id') id: string) {
    return { id };
  }

  @Post(':id')
  @CacheEvict('product')
  @CachePut({ key: (request: Request) => `product:${new URL(request.url).pathname.split('/').pop()}` })
  update(@Param('id') id: string, @Body() body: any) {
    return this.service.update(id, body);
  }

  @Post('refresh')
  @CachePut('products')
  refresh() {
    return this.service.latest();
  }

  @Post('reset')
  @CacheEvict('products')
  reset() {
    return { ok: true };
  }

  @Get('by-param/:id')
  @CacheKey(((request: Request) => {
    const url = new URL(request.url);
    return `product:${url.pathname.split('/').pop()}`;
  }) as any)
  byParam(@Param('id') id: string) {
    return this.service.getProduct(id);
  }
}

import { Body } from '@galaxy-stack/orbit-common';

@Module({
  imports: [CacheModule.register({ store: 'memory', ttl: 60 })],
  controllers: [ProductsController],
  providers: [ProductService],
})
class CacheHttpModule {}

describe('CacheInterceptor HTTP integration', () => {
  test('static @CacheKey isolates parameterized routes by method+path and CacheEvict invalidates them', async () => {
    calls = [];
    const app = await OrbitFactory.create(CacheHttpModule, { logger: false } as any);
    await app.listen(0);
    const base = `http://127.0.0.1:${app.port}`;
    try {
      const first = await fetch(`${base}/products/1`);
      expect(first.status).toBe(200);
      expect((await first.json()).id).toBe('1');
      const second = await fetch(`${base}/products/1`);
      expect((await second.json()).calls).toBe(1); // served from cache

      const other = await fetch(`${base}/products/2`);
      expect(other.status).toBe(200);
      const otherBody = await other.json();
      expect(otherBody.id).toBe('2');
      expect(otherBody.calls).toBe(2); // not poisoned by /products/1

      // Query string is part of the cache scope
      const withQuery = await fetch(`${base}/products/1?view=full`);
      expect((await withQuery.json()).calls).toBe(3);

      expect(calls).toEqual(['get:1', 'get:2', 'get:1']);

      // CacheEvict('product') removes both /products/1 and /products/2 entries
      const update = await fetch(`${base}/products/1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(update.status).toBe(200);
      expect((await update.json()).name).toBe('Updated');

      const afterEvict = await fetch(`${base}/products/1`);
      const afterBody = await afterEvict.json();
      expect(afterBody.name).toBe('Product 1'); // handler re-ran (evicted)
      expect(calls).toContain('get:1');

      const afterEvict2 = await fetch(`${base}/products/2`);
      expect((await afterEvict2.json()).id).toBe('2');

      // CachePut function key (verbatim key `product:1`) stored the fresh result
      const cache = await app.getContainer().resolve<CacheService>('CACHE_MANAGER' as any);
      expect(await cache.get<any>('product:1')).toEqual({ id: '1', name: 'Updated' });

      // CachePut writes the fresh result under its own URL-scoped key without touching the list cache
      await fetch(`${base}/products/refresh`, { method: 'POST' });
      const cachedList = await (await fetch(`${base}/products`)).json();
      expect(cachedList).toEqual([{ id: '1' }, { id: '2' }]);
      expect(calls.filter((c) => c === 'list')).toHaveLength(1);
      // CacheEvict on a parameterless route clears the URL-scoped list entry
      await fetch(`${base}/products/reset`, { method: 'POST' });
      const freshList = await (await fetch(`${base}/products`)).json();
      expect(freshList).toEqual([{ id: '1' }, { id: '2' }]);
      expect(calls.filter((c) => c === 'list')).toHaveLength(2);
    } finally {
      await app.close();
    }
  }, 20000);

  test('function keys receive the Web Request and their result is used verbatim', async () => {
    calls = [];
    const app = await OrbitFactory.create(CacheHttpModule, { logger: false } as any);
    await app.listen(0);
    const base = `http://127.0.0.1:${app.port}`;
    try {
      const first = await (await fetch(`${base}/products/by-param/7`)).json();
      expect(first.id).toBe('7');
      const second = await (await fetch(`${base}/products/by-param/7`)).json();
      expect(second.calls).toBe(first.calls);
      const different = await (await fetch(`${base}/products/by-param/8`)).json();
      expect(different.id).toBe('8');
      expect(calls).toEqual(['get:7', 'get:8']);
    } finally {
      await app.close();
    }
  }, 20000);
});