import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { database } from '../src/db/pool.js';
import { registerApiRoutes } from '../src/routes/api.js';

it('serves a small liveness response without querying the database and keeps the diagnostics available', async () => {
  const app = Fastify();
  const query = vi.spyOn(database, 'query').mockRejectedValue(new Error('database unavailable'));
  try {
    await registerApiRoutes(app);

    const health = await app.inject('/api/health');
    expect(health.statusCode).toBe(200);
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.json()).toEqual({
      ok: true,
      version: config.appVersion,
      time: expect.any(String),
    });
    expect(query).not.toHaveBeenCalled();

    const details = await app.inject('/api/health/details');
    expect(details.statusCode).toBe(200);
    expect(details.headers['cache-control']).toBe('no-store');
    expect(details.json()).toMatchObject({
      ok: true,
      openMeteo: { usage: expect.any(Object) },
      budgets: expect.any(Object),
      history: expect.any(Object),
      cache: expect.any(Object),
      routingWarmup: expect.any(Object),
      hisSnapshot: { available: false, error: 'Andmebaas ei ole kättesaadav' },
    });
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    query.mockRestore();
    await app.close();
  }
});
