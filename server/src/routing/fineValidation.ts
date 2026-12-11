import { distanceMetres, type RoutePlanSegment } from '@seapro/shared';
import { isHardVectorBlock, type RoutingCostSurface } from './costSurface.js';
import { RoutingDepthState, routingDepthAt } from './depthRaster.js';
import { isWithinRoutingServicePosition } from './coverage.js';
import type { RoutingSnapshot } from './planner.js';
import { pointSegmentDistance, type PositionedGridPoint } from './segments.js';
import type { GridCoordinate } from './engineTypes.js';
import { traceCells } from './traceCells.js';
import { routingWaterAt } from './waterMask.js';

const FINE_REVALIDATION_STEP_M = 10;

type FineValidationResult =
  | { status: 'valid'; segments: RoutePlanSegment[] }
  | { status: 'blocked'; reason: 'land' | 'known_shallow' | 'vector_obstacle'; position: [number, number] };

/**
 * Võre on otsinguindeks, mitte lõplik ohutustõend. Kontrollime tagastatava
 * joone 10 m sammuga uuesti otse lähterasteritest. Peidetud maa/madalik
 * sulgeb tulemuse; vahepealne NoData muudab ainult vastava lõigu unknown'iks.
 */
export function fineRevalidateSegments(
  snapshot: RoutingSnapshot,
  surface: RoutingCostSurface,
  input: readonly RoutePlanSegment[],
  checkpoint: () => void,
  trustedBackbones: ReadonlyArray<readonly PositionedGridPoint[]> = [],
): FineValidationResult {
  const segments = input.map((segment) => ({
    ...segment,
    reasons: [...segment.reasons],
    sourceIds: [...segment.sourceIds],
  }));
  const onPublishedEdge = publishedEdgeLookup(surface, trustedBackbones);
  let sampleCount = 0;
  for (const segment of segments) {
    const lengthM = distanceMetres(
      { lon: segment.from[0], lat: segment.from[1] },
      { lon: segment.to[0], lat: segment.to[1] },
    );
    const steps = Math.max(1, Math.ceil(lengthM / FINE_REVALIDATION_STEP_M));
    const reasons = new Set(segment.reasons);
    const sourceIds = new Set(segment.sourceIds);
    let minDepthM = segment.minDepthM ?? Number.POSITIVE_INFINITY;

    for (let index = 0; index <= steps; index++) {
      if ((sampleCount++ & 1_023) === 0) checkpoint();
      const ratio = index / steps;
      const lon = segment.from[0] + (segment.to[0] - segment.from[0]) * ratio;
      const lat = segment.from[1] + (segment.to[1] - segment.from[1]) * ratio;
      const water = routingWaterAt(snapshot.water, lon, lat);
      const grid = surface.toGrid({ lon, lat });
      const cellX = Math.max(0, Math.min(surface.width - 1, Math.round(grid.x)));
      const cellY = Math.max(0, Math.min(surface.height - 1, Math.round(grid.y)));
      const cell = surface.detailsAt(cellX, cellY);
      if (isHardVectorBlock(cell)) {
        return { status: 'blocked', reason: 'vector_obstacle', position: [lon, lat] };
      }
      const publishedRouteOverride = surface.trustPublishedRoutes && onPublishedEdge(grid);
      const harbourAccessOverride = !cell.blocked
        && cell.reasons.includes('harbour_access')
        && !cell.reasons.includes('official_corridor_limit')
        && !cell.reasons.includes('hazard')
        && !cell.reasons.includes('restricted_area');
      if (water === false && !harbourAccessOverride && !publishedRouteOverride) {
        return { status: 'blocked', reason: 'land', position: [lon, lat] };
      }
      const officialOverride = publishedRouteOverride || (!cell.blocked && surface.officialDepthAt?.(cellX, cellY));
      const depth = routingDepthAt(snapshot.depth, lon, lat);
      if (!officialOverride && (depth.state === RoutingDepthState.Land
        || (depth.state === RoutingDepthState.Water
          && depth.depthM !== null && depth.depthM < surface.requiredDepthM))) {
        return {
          status: 'blocked',
          reason: depth.state === RoutingDepthState.Land ? 'land' : 'known_shallow',
          position: [lon, lat],
        };
      }
      if (!officialOverride && depth.state === RoutingDepthState.Water && depth.depthM !== null) {
        minDepthM = Math.min(minDepthM, depth.depthM);
        if (depth.depthM < surface.requiredDepthM + 0.5) reasons.add('low_clearance');
      }
      if (water === null) {
        reasons.add('water_mask_unknown');
        sourceIds.add('openfreemap-water');
      }
      if (!officialOverride && (depth.state === RoutingDepthState.NoData || depth.depthM === null)) {
        reasons.add('depth_unknown');
        sourceIds.add('emodnet-depth');
      }
      if (!isWithinRoutingServicePosition(lon, lat)) reasons.add('official_coverage_unknown');
    }

    segment.reasons = [...reasons].sort();
    segment.sourceIds = [...sourceIds].sort();
    segment.minDepthM = Number.isFinite(minDepthM) ? minDepthM : null;
    if (reasons.has('water_mask_unknown') || reasons.has('depth_unknown')
      || reasons.has('official_coverage_unknown')) segment.assessment = 'unknown';
    else if (segment.assessment === 'clear' && reasons.has('low_clearance')) segment.assessment = 'caution';
  }
  return { status: 'valid', segments };
}

/** The cell index only selects candidates. The exemption itself is at most
 * 5.1 cm from the selected edge, matching backbone collinearity rounding. */
function publishedEdgeLookup(surface: RoutingCostSurface, paths: ReadonlyArray<readonly PositionedGridPoint[]>) {
  type Edge = { from: GridCoordinate; to: GridCoordinate };
  const cells = new Map<number, Set<Edge>>();
  for (const path of paths) {
    const points = path.map(p => p.position ? surface.toGrid({ lon: p.position[0], lat: p.position[1] }) : p);
    for (let i = 1; i < points.length; i++) {
      const edge = { from: points[i - 1]!, to: points[i]! };
      for (const { point } of traceCells(edge.from, edge.to)) {
        const id = point.y * surface.width + point.x;
        const bucket = cells.get(id) ?? new Set<Edge>();
        bucket.add(edge);
        cells.set(id, bucket);
      }
    }
  }
  const tolerance = 0.051 / surface.projection.cellSizeM;
  return (p: GridCoordinate): boolean => {
    // At a cell boundary the closest edge may be on either side.
    for (let y = Math.round(p.y - tolerance); y <= Math.round(p.y + tolerance); y++) {
      for (let x = Math.round(p.x - tolerance); x <= Math.round(p.x + tolerance); x++) {
        const bucket = cells.get(y * surface.width + x);
        if (!bucket) continue;
        for (const { from, to } of bucket) {
          if (pointSegmentDistance(p.x, p.y, from.x, from.y, to.x, to.y) <= tolerance) return true;
        }
      }
    }
    return false;
  };
}
