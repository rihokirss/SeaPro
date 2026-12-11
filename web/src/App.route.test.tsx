// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Route, RoutePlan } from '@seapro/shared';
import { App } from './App';
import { api } from './lib/api';
import { routeStore } from './lib/routeStore';
import { DEFAULT_VESSEL_PROFILE, saveVesselProfile } from './lib/vesselProfile';
import type { MapView } from './map/MapView';
import { buildRouteLineData } from './map/layers/route';

vi.mock('uplot', () => ({ default: vi.fn() }));
vi.mock('./map/MapView', () => ({
  MapView: (props: ComponentProps<typeof MapView>) => {
    const data = buildRouteLineData(props.routeWaypoints, props.routeSegments, props.routePlan, props.routeEditing);
    return <output data-testid="map-line">{JSON.stringify(data.features[0]?.geometry.coordinates)}</output>;
  },
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['before', 'after'] as const)('keeps the calculated map line when closing %s the response', async (when) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  // Map tiles and unrelated weather requests are outside this UI flow.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  localStorage.setItem('seapro.lang', 'en');
  const profile = { ...DEFAULT_VESSEL_PROFILE, beamM: 3, airDraughtM: 4 };
  saveVesselProfile(profile);
  const start = { id: 'a', name: 'A', lon: 24, lat: 59 };
  const end = { id: 'b', name: 'B', lon: 25, lat: 60 };
  const now = new Date().toISOString();
  const route: Route = {
    ...profile, id: 'trip', name: 'Trip', waypoints: [start, end],
    startTime: now, createdAt: now, updatedAt: now,
  };
  const plan: RoutePlan = {
    status: 'advisory', geometry: { type: 'LineString', coordinates: [[24, 59], [24.2, 59.6], [25, 60]] },
    endpoints: {
      start: { requested: start, snapped: start, distanceM: 0 },
      end: { requested: end, snapped: end, distanceM: 0 },
    },
    navigationWaypoints: [], segments: [], issues: [], sources: [], generatedAt: now, snapshotId: 'trip', distanceNm: 70,
  };
  vi.spyOn(routeStore, 'listRoutes').mockResolvedValue([route]);
  let finish!: (value: RoutePlan) => void;
  const calculate = vi.spyOn(api, 'routePlan').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<App />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Route' }));
  const close = () => {
    const panel = screen.getByRole('complementary', { name: 'Route' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
  };
  open();
  await screen.findByRole('option', { name: 'Trip' });
  fireEvent.change(screen.getByLabelText('Saved routes'), { target: { value: 'trip' } });
  fireEvent.click(screen.getByRole('button', { name: 'Calculate automatically' }));
  if (when === 'before') close();
  await act(async () => finish(plan));
  if (when === 'after') close();
  expect(screen.queryByRole('complementary', { name: 'Route' })).toBeNull();
  expect(JSON.parse(screen.getByTestId('map-line').textContent!)).toEqual(plan.geometry.coordinates);
  expect(calculate.mock.calls[0]?.[1]?.aborted).toBe(false);
  open();
  expect(screen.getByRole('button', { name: 'Use route' })).toBeTruthy();
  calculate.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Calculate automatically' }));
  fireEvent.click(within(document.querySelector<HTMLElement>('.route-plan-preview')!).getByRole('button', { name: 'Cancel' }));
  expect(calculate.mock.calls[1]?.[1]?.aborted).toBe(true);
  await act(async () => finish(plan));
  expect(JSON.parse(screen.getByTestId('map-line').textContent!)).toEqual([[24, 59], [25, 60]]);
});
