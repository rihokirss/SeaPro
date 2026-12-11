import type { Route } from '@seapro/shared';
import { crossTrackDistanceMetres, distanceMetres } from '@seapro/shared';

const ROUTE_ENTRY_REACHED_M = 50;

/** Steer along the actual validated polyline, including bends between weather waypoints. */
export function navigationPath(route: Route) {
  const coordinates = route.plan?.geometry.coordinates;
  if (!coordinates || coordinates.length < 2) return route.plan?.navigationWaypoints ?? route.waypoints;
  return coordinates.map(([lon, lat], index) => ({ id: `geometry-${index}`, lon, lat }));
}

/**
 * Automaatmarsruut algab planeerija poolt läbitavale veele kleebitud punktist.
 * Kui GPS pole veel saabunud või laev on sellest üle 50 m eemal, juhatame
 * esmalt sinna; käsitsi marsruut alustab endiselt esimesest järgmisest punktist.
 */
export function initialNavigationWaypointIndex(
  route: Route,
  position: { lat: number; lon: number } | null,
): number {
  const automaticWaypoints = route.plan && navigationPath(route);
  if (!automaticWaypoints || automaticWaypoints.length < 2) return 1;
  if (!position) return 0;
  return distanceMetres(position, automaticWaypoints[0]!) > ROUTE_ENTRY_REACHED_M ? 0 : 1;
}

export function navigationWaypointReached(
  index: number,
  position: { lat: number; lon: number },
  target: { lat: number; lon: number },
  progress: number,
  nextOnGeometry?: { lat: number; lon: number },
): boolean {
  if (nextOnGeometry && index > 0) {
    const distance = distanceMetres(position, target);
    return distance <= 5 || (progress >= 1
      && crossTrackDistanceMetres(position, target, nextOnGeometry) <= ROUTE_ENTRY_REACHED_M);
  }
  if (distanceMetres(position, target) <= ROUTE_ENTRY_REACHED_M) return true;
  // Punkt 0 on tee sissepääs, mitte eelneva marsruudilõigu lõpp. Selle puhul
  // ei saa lõigu progressi kasutada (eelmine ja sihtpunkt oleksid samad).
  return index > 0 && progress >= 1;
}
