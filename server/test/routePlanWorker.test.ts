import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { BBox, RoutePlanRequest } from '@seapro/shared';
import { buildPreparedRoutingGraph } from '../src/routing/preparedGraph.js';
import { registerApiRoutes } from '../src/routes/api.js';
import { runRoutingWorker } from '../src/routing/workerClient.js';
import { fetchRoutingDepthRaster } from '../src/routing/depthRaster.js';
import { loadRoutingWaterMask } from '../src/routing/waterMask.js';
import { loadDynamicRoutingData } from '../src/routing/sources/index.js';

const source = { fetchedAt: '2026-08-08T12:00:00Z', ageSeconds: 0, stale: false, coverage: 'complete' };
vi.mock('../src/routing/depthRaster.js', async (original) => ({
  ...await original<typeof import('../src/routing/depthRaster.js')>(),
  fetchRoutingDepthRaster: async () => ({ bbox: [23, 58, 25, 60], width: 2, height: 2,
    depths: new Float32Array(4).fill(8), states: new Uint8Array(4).fill(1), source: { ...source, id: 'emodnet-depth' } }),
}));
vi.mock('../src/routing/waterMask.js', async (original) => ({
  ...await original<typeof import('../src/routing/waterMask.js')>(),
  loadRoutingWaterMask: async () => ({ zoom: 0,
    tiles: new Map([['0:0', { polygons: [[[[-180,-85],[180,-85],[180,85],[-180,85],[-180,-85]]]] }]]),
    source: { ...source, id: 'openfreemap-water' } }),
}));
vi.mock('../src/routing/sources/index.js', async (original) => ({
  ...await original<typeof import('../src/routing/sources/index.js')>(),
  loadDynamicRoutingData: vi.fn(async (bbox) => ({
    bbox, hazards: [], corridors: [], restrictions: [], surveyAreas: [], harbours: [], warnings: [],
    sources: [{ ...source, id: 'traficom-warnings', status: 'unavailable', coverage: 'missing' }],
  })),
}));

const request: RoutePlanRequest = {
  start: { lat: 59.49, lon: 24.66 }, end: { lat: 59.5, lon: 24.65 }, departureTime: '2026-08-08T12:00:00Z',
  speedKnots: 8, draughtM: 1, underKeelClearanceM: 0.5, beamM: 3, airDraughtM: 4,
};
let dir: string;
const app = Fastify();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'seapro-worker-'));
  const file = join(dir, 'graph.json');
  await writeFile(file, JSON.stringify(buildPreparedRoutingGraph([], [58, 23, 60, 25], source.fetchedAt)));
  vi.stubEnv('ROUTING_GRAPH_FILE', file);
  await registerApiRoutes(app);
});
afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('cancels a worker in flight and serves the next HTTP plan with its dynamic source warning', async () => {
  const controller = new AbortController();
  const bbox: BBox = [58, 23, 60, 25];
  const [depth, water, vectors] = await Promise.all([
    fetchRoutingDepthRaster(bbox), loadRoutingWaterMask(bbox), loadDynamicRoutingData(bbox, request.departureTime),
  ]);
  vi.mocked(loadDynamicRoutingData).mockClear();
  // Abort before the first worker finishes loading its graph.
  const interrupted = runRoutingWorker(request, bbox, { depth, water, vectors }, 30_000, controller.signal);
  controller.abort();
  await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' });
  const result = await app.inject({ method: 'POST', url: '/api/route-plan', payload: request });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({
    status: 'advisory', geometry: { type: 'LineString' },
    issues: expect.arrayContaining([expect.objectContaining({ code: 'source_unavailable', sourceIds: ['traficom-warnings'] })]),
  });
  expect(loadDynamicRoutingData).toHaveBeenCalledWith(expect.any(Array), request.departureTime);
});
