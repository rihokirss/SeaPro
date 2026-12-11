import { gzipSync, gunzipSync } from 'node:zlib';
import type { BBox } from '@seapro/shared';
import { createRoutingProjection } from './costSurface.js';
import { routingGeometryBbox, routingGeometryIntersectsBbox } from './sourceGeometry.js';
import type { RoutingHazard } from './sourceTypes.js';

interface HazardTile {
  bounds: BBox;
  maxSizeM: number;
  data: string;
}

export interface PackedHazards {
  format: 'gzip-json-tiles-v1';
  tiles: HazardTile[];
}

type IndexedHazard = [number, RoutingHazard];

/** Store the complete dataset in one atomically replaceable graph file. Only
 * inflate the parts that can influence the current route. */
export function packHazards(hazards: readonly RoutingHazard[]): PackedHazards {
  const buckets = new Map<string, { entries: IndexedHazard[]; bounds: BBox; maxSizeM: number }>();
  for (const [index, hazard] of hazards.entries()) {
    const [south, west, north, east] = routingGeometryBbox(hazard.geometry);
    const key = `${Math.floor(south * 16)}:${Math.floor(west * 16)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { entries: [], bounds: [south, west, north, east], maxSizeM: 0 };
      buckets.set(key, bucket);
    }
    const bounds = bucket.bounds;
    bounds[0] = Math.min(bounds[0], south);
    bounds[1] = Math.min(bounds[1], west);
    bounds[2] = Math.max(bounds[2], north);
    bounds[3] = Math.max(bounds[3], east);
    bucket.maxSizeM = Math.max(bucket.maxSizeM, hazard.sizeM ?? 0);
    bucket.entries.push([index, hazard]);
  }
  const tiles = Array.from(buckets.values(), ({ bounds, entries, maxSizeM }) => ({
    bounds, maxSizeM, data: gzipSync(JSON.stringify(entries)).toString('base64'),
  }));
  return { format: 'gzip-json-tiles-v1', tiles };
}

export function isPackedHazards(value: unknown): value is PackedHazards {
  if (!value || typeof value !== 'object' || !('format' in value) || value.format !== 'gzip-json-tiles-v1'
    || !('tiles' in value) || !Array.isArray(value.tiles)) return false;
  return value.tiles.every(tile => tile && Array.isArray(tile.bounds) && tile.bounds.length === 4
    && tile.bounds.every(Number.isFinite) && tile.bounds[0] <= tile.bounds[2] && tile.bounds[1] <= tile.bounds[3]
    && Number.isFinite(tile.maxSizeM) && tile.maxSizeM >= 0 && typeof tile.data === 'string');
}

export function unpackHazards(packed: PackedHazards, bbox?: BBox): RoutingHazard[] {
  const projection = bbox && createRoutingProjection(bbox);
  const selected: IndexedHazard[] = [];
  for (const tile of packed.tiles) {
    let window: BBox | undefined;
    if (bbox && projection) {
      // The coarsest planning grid bounds raster rounding and diagonal reach.
      // 2 km covers harbour gates, cardinal influence and vessel beam (<= 100 m).
      const marginM = tile.maxSizeM / 2 + 2_000 + 2 * projection.cellSizeM;
      const lat = marginM / 111_320;
      const lon = marginM / projection.metresPerLongitudeDegree;
      window = [bbox[0] - lat, bbox[1] - lon, bbox[2] + lat, bbox[3] + lon];
      const [south, west, north, east] = tile.bounds;
      if (north < window[0] || east < window[1] || south > window[2] || west > window[3]) continue;
    }
    const entries: IndexedHazard[] = JSON.parse(gunzipSync(Buffer.from(tile.data, 'base64')).toString());
    for (const entry of entries) {
      if (!window || routingGeometryIntersectsBbox(entry[1].geometry, window)) selected.push(entry);
    }
  }
  // Raster passes must see overlapping hazards in their original order.
  return selected.sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
}
