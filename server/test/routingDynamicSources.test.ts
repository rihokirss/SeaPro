import { expect, it, vi } from 'vitest';
import { loadDynamicRoutingData } from '../src/routing/sources/index.js';
import { loadFinnishFaultWarnings } from '../src/routing/sources/finland.js';
import { loadEstonianRoutingWarnings } from '../src/routing/sources/estoniaWarnings.js';
import { loadFinnishRoutingWarnings } from '../src/routing/sources/finlandWarnings.js';

vi.mock('../src/routing/sources/estoniaWarnings.js', () => ({ loadEstonianRoutingWarnings: vi.fn() }));
vi.mock('../src/routing/sources/finlandWarnings.js', () => ({
  loadFinnishRoutingWarnings: vi.fn(), finnishWarningsSourceMeta: vi.fn(),
}));
vi.mock('../src/routing/sources/finland.js', async (original) => ({
  ...await original<typeof import('../src/routing/sources/finland.js')>(), loadFinnishFaultWarnings: vi.fn(),
}));
vi.mock('../src/routing/sources/estoniaExerciseAreas.js', () => ({
  loadEstonianExerciseAreas: async () => ({ areas: [], warnings: [], source: { id: 'transpordiamet-exercise-areas' } }),
  preferOfficialExerciseAreas: vi.fn(),
}));

it('includes dated Finnish and Estonian notices and records an unavailable AToN feed separately', async () => {
  const bbox: [number, number, number, number] = [59.5, 24, 60.2, 25];
  const departure = '2026-08-08T12:00:00Z';
  for (const [loader, id] of [
    [loadEstonianRoutingWarnings, 'transpordiamet-warnings'], [loadFinnishRoutingWarnings, 'traficom-warnings'],
  ] as const) {
    vi.mocked(loader).mockResolvedValue({
      warnings: [{ id, source: id, severity: 'critical' }], source: { id, coverage: 'complete' },
    } as Awaited<ReturnType<typeof loader>>);
  }
  vi.mocked(loadFinnishFaultWarnings).mockRejectedValue(new Error('offline'));
  const result = await loadDynamicRoutingData(bbox, departure);
  expect(loadEstonianRoutingWarnings).toHaveBeenCalledWith(bbox, departure);
  expect(loadFinnishRoutingWarnings).toHaveBeenCalledWith(bbox, departure);
  expect(loadFinnishFaultWarnings).toHaveBeenCalledWith(bbox);
  expect(result.warnings.map(x => x.id).sort()).toEqual(['traficom-warnings', 'transpordiamet-warnings']);
  expect(result.sources).toContainEqual(expect.objectContaining({ id: 'vaylavirasto-faults', coverage: 'missing' }));
});
