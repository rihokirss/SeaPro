import { traceCells } from './traceCells.js';
import type { GridPoint, RoutingGrid, RoutingCell } from './engineTypes.js';
import { GRID_DIRECTIONS, isInsideGrid, isTraversable, pointFromId, pointId } from './grid.js';
import {
  corridorFitsVessel,
  isHardVectorBlock,
  isSmallCraftRoutingProfile,
  type RoutingCostSurface,
  type RoutingVesselProfile,
} from './costSurface.js';
import { hasLineOfSight } from './simplify.js';
import { MinHeap } from './minHeap.js';
import {
  type PreparedPathLine,
  type PreparedRoutingGraph,
} from './preparedGraph.js';
import {
  appendPositionedPoint,
  type PositionedGridPoint,
} from './segments.js';
import type { Position, RoutingSourceId } from './sourceTypes.js';

// Sama soodustus, mida täpse valmisvektori kordusvalideerimine kasutab:
// avaldatud tee võib olla vabast veest pikem, kuid 100 m sisenemiskulu hoiab
// lühikesed kõrvalharud marsruudist väljas.
const EDGE_MULTIPLIER = 0.55;
const GRAPH_ENTRY_PENALTY_M = 100;
const DEFAULT_MAX_EXPANDED_NODES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const YIELD_EVERY = 8_192;
const EPSILON = 1e-12;
interface QueueItem {
  id: number;
  g: number;
  h: number;
  f: number;
  sequence: number;
}

interface GraphEdge {
  to: number;
  distance: number;
  traversalMultiplier: number;
  fromPosition: Position;
  toPosition: Position;
  kind: 'official' | 'recommended';
  sourceIds: RoutingSourceId[];
}

interface CorridorGraph {
  coordinates: Map<number, GridPoint>;
  edges: Map<number, GraphEdge[]>;
  positions: Map<number, Position>;
  points: Map<number, GridPoint>;
}

interface Portals {
  graphByCell: Map<number, number[]>;
  cellsByGraph: Map<number, GridPoint[]>;
}

export type StartDistanceBound = (state: number, point: GridPoint) => number;

export interface CorridorBackboneRoute {
  path: PositionedGridPoint[];
  protectedPoints: PositionedGridPoint[];
  trustedPaths: PreparedPathLine[];
  totalCost: number;
  expandedNodes: number;
  graphNodes: number;
}

export interface CorridorBackboneAttempt {
  startDistanceBound?: StartDistanceBound;
  failure?: 'timeout' | 'node_limit' | 'aborted' | 'no_route';
  route: CorridorBackboneRoute | null;
  expandedNodes: number;
  graphNodes: number;
  startCandidates: number;
  endCandidates: number;
}

export interface CorridorBackboneOptions {
  /** From this leg before fine validation added blocked cells. */
  startDistanceBound?: StartDistanceBound;
  surface: RoutingCostSurface;
  graph: PreparedRoutingGraph;
  vessel: RoutingVesselProfile;
  start: GridPoint;
  end: GridPoint;
  checkpoint?: () => void;
  yieldControl?: () => Promise<void>;
  maxExpandedNodes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Üks A* liigub nii ohutusvõrel kui valmis keskjoonte graafil. Graafi ja võre
 * vahel võib vahetada igas tegelikus kontaktlahtris, mistõttu ei ole vaja
 * eraldi kohaliku, kaug- ega domineeriva komponendi erijuhte.
 */
export async function findCorridorBackboneRoute(
  options: CorridorBackboneOptions,
): Promise<CorridorBackboneAttempt> {
  const startedAt = performance.now();
  const checkpoint = options.checkpoint ?? (() => undefined);
  checkpoint();
  const passageGrid = publishedPassageGrid(options.surface, options.vessel);
  const graph = projectPreparedGraph(options.surface, options.graph, options.vessel, passageGrid, checkpoint);
  const graphNodes = graph.edges.size;
  if (graphNodes < 2 || !isTraversable(options.surface, options.start)
    || !isTraversable(options.surface, options.end)) {
    return emptyAttempt(graphNodes);
  }

  const portals = buildPortals(options.surface, graph, passageGrid);
  const startCandidates = portals.graphByCell.get(pointId(options.surface, options.start))?.length ?? 0;
  const endCandidates = portals.graphByCell.get(pointId(options.surface, options.end))?.length ?? 0;
  const gridSize = options.surface.width * options.surface.height;
  const stateCount = gridSize + options.graph.nodes.length;
  const scores = new Float64Array(stateCount);
  scores.fill(Number.POSITIVE_INFINITY);
  const parents = new Int32Array(stateCount);
  parents.fill(-1);
  const closed = new Uint8Array(stateCount);
  const open = new MinHeap<QueueItem>(compareQueueItems);
  const surface = options.surface;
  const { width, height } = surface;
  // Zero means unread. Materialise each cell once per search, including any
  // extra blocks installed by fine validation on this particular surface.
  const gridCosts = new Float64Array(gridSize);
  const gridCost = (id: number, x: number, y: number): number => {
    if (gridCosts[id] === 0) {
      const cell = surface.cellAt(x, y);
      gridCosts[id] = cell.blocked ? -1 : cell.costMultiplier;
    }
    return gridCosts[id]!;
  };
  const reverse = options.startDistanceBound !== undefined;
  const origin = reverse ? options.end : options.start;
  const target = reverse ? options.start : options.end;
  const startId = pointId(surface, origin);
  const goalId = pointId(surface, target);
  const adjacency = reverse ? incomingEdges(graph.edges) : graph.edges;
  const entryPenalty = Math.max(1, GRAPH_ENTRY_PENALTY_M / surface.projection.cellSizeM);
  const minimumMultiplier = Math.min(
    options.surface.minimumCostMultiplier ?? 0,
    EDGE_MULTIPLIER,
  );
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxExpandedNodes = Math.max(1, Math.floor(
    options.maxExpandedNodes ?? DEFAULT_MAX_EXPANDED_NODES,
  ));
  const yieldControl = options.yieldControl
    ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  let expandedNodes = 0;
  let sequence = 0;
  scores[startId] = 0;
  const estimate = (id: number, point: GridPoint) => Math.max(
    heuristic(point, target, minimumMultiplier), options.startDistanceBound?.(id, point) ?? 0,
  );
  const startH = estimate(startId, origin);
  open.push({ id: startId, g: 0, h: startH, f: startH, sequence: sequence++ });

  const push = (fromId: number, toId: number, edgeCost: number): void => {
    if (!Number.isFinite(edgeCost) || edgeCost < 0) return;
    const tentative = scores[fromId]! + edgeCost;
    if (tentative + EPSILON >= scores[toId]!) return;
    scores[toId] = tentative;
    parents[toId] = fromId;
    closed[toId] = 0;
    const point = statePoint(options.surface, graph, gridSize, toId);
    const h = estimate(toId, point);
    open.push({ id: toId, g: tentative, h, f: tentative + h, sequence: sequence++ });
  };

  while (open.size > 0) {
    if (options.signal?.aborted || performance.now() - startedAt >= timeoutMs) {
      const failure = options.signal?.aborted ? 'aborted' : 'timeout';
      return { route: null, failure, expandedNodes, graphNodes, startCandidates, endCandidates };
    }
    const current = open.pop()!;
    if (closed[current.id] || Math.abs(scores[current.id]! - current.g) > EPSILON) continue;
    if (current.id === goalId) {
      const route = reconstructHybridRoute(
        options.surface,
        graph,
        parents,
        gridSize,
        goalId,
        current.g,
        expandedNodes,
        reverse,
      );
      // At goal removal A* has settled every state with g* + h < goalCost.
      // min(g, goalCost - h) is therefore a lower bound from the start, even
      // for undiscovered states. Adding blocks preserves that lower bound.
      const startDistanceBound = options.startDistanceBound ?? boundFromSearch(scores, current.g, target, minimumMultiplier);
      return { route, expandedNodes, graphNodes, startCandidates, endCandidates, startDistanceBound };
    }
    if (expandedNodes >= maxExpandedNodes) {
      return { route: null, failure: 'node_limit', expandedNodes, graphNodes, startCandidates, endCandidates };
    }
    closed[current.id] = 1;
    expandedNodes++;

    if (current.id < gridSize) {
      const point = pointFromId(options.surface, current.id);
      const currentCost = gridCost(current.id, point.x, point.y);
      for (const [dx, dy] of GRID_DIRECTIONS) {
        const x = point.x + dx;
        const y = point.y + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const id = y * width + x;
        if (closed[id]) continue;
        const cost = gridCost(id, x, y);
        if (cost < 0) continue;
        const diagonal = dx !== 0 && dy !== 0;
        const next = { x, y };
        const distance = diagonal ? Math.SQRT2 : 1;
        const from = reverse ? next : point;
        const to = reverse ? point : next;
        const edgeCost = distance * (currentCost + cost) / 2 * (surface.transitionCostMultiplier?.(from, to) ?? 1);
        if (current.g + edgeCost + EPSILON >= scores[id]!) continue;
        if (surface.transitionAllowed?.(from, to) === false) continue;
        if (diagonal && (gridCost(current.id + dx, x, point.y) < 0 || gridCost(id - dx, point.x, y) < 0)
          && surface.diagonalCornerTransitionAllowed?.(from, to) !== true) continue;
        push(current.id, id, edgeCost);
      }
      for (const graphId of portals.graphByCell.get(current.id) ?? []) {
        const graphPoint = graph.points.get(graphId)!;
        push(
          current.id,
          gridSize + graphId,
          portalCost(options.surface, point, graphPoint, graph.coordinates.get(graphId)!, !reverse)
            + (reverse ? 0 : entryPenalty),
        );
      }
    } else {
      const graphId = current.id - gridSize;
      for (const edge of adjacency.get(graphId) ?? []) {
        push(
          current.id,
          gridSize + edge.to,
          edge.distance * EDGE_MULTIPLIER * edge.traversalMultiplier,
        );
      }
      const graphPoint = graph.points.get(graphId)!;
      for (const cell of portals.cellsByGraph.get(graphId) ?? []) {
        push(
          current.id,
          pointId(options.surface, cell),
          portalCost(options.surface, cell, graphPoint, graph.coordinates.get(graphId)!, reverse)
            + (reverse ? entryPenalty : 0),
        );
      }
    }

    if (expandedNodes % YIELD_EVERY === 0) {
      checkpoint();
      await yieldControl();
    }
  }
  return { route: null, failure: 'no_route', expandedNodes, graphNodes, startCandidates, endCandidates };
}

function boundFromSearch(scores: Float64Array, goalCost: number, target: GridPoint, multiplier: number): StartDistanceBound {
  return (id, point) => Math.min(scores[id]!, goalCost - heuristic(point, target, multiplier));
}

function incomingEdges(outgoing: CorridorGraph['edges']): CorridorGraph['edges'] {
  const incoming: CorridorGraph['edges'] = new Map();
  for (const [from, edges] of outgoing) {
    for (const edge of edges) {
      const bucket = incoming.get(edge.to) ?? [];
      bucket.push({ ...edge, to: from });
      incoming.set(edge.to, bucket);
    }
  }
  return incoming;
}

function emptyAttempt(graphNodes: number): CorridorBackboneAttempt {
  return { route: null, expandedNodes: 0, graphNodes, startCandidates: 0, endCandidates: 0 };
}

function compareQueueItems(left: QueueItem, right: QueueItem): number {
  return left.f - right.f || left.h - right.h || left.id - right.id || left.sequence - right.sequence;
}

function heuristic(from: GridPoint, to: GridPoint, multiplier: number): number {
  const dx = Math.abs(to.x - from.x);
  const dy = Math.abs(to.y - from.y);
  return Math.hypot(dx, dy) * multiplier;
}

function statePoint(
  surface: RoutingCostSurface,
  graph: CorridorGraph,
  gridSize: number,
  id: number,
): GridPoint {
  return id < gridSize ? pointFromId(surface, id) : graph.coordinates.get(id - gridSize)!;
}

function buildPortals(
  surface: RoutingCostSurface,
  graph: CorridorGraph,
  passageGrid: RoutingGrid,
): Portals {
  const graphByCell = new Map<number, number[]>();
  const cellsByGraph = new Map<number, GridPoint[]>();
  for (const [graphId, graphPoint] of graph.points) {
    const cells: GridPoint[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = { x: graphPoint.x + dx, y: graphPoint.y + dy };
        if (!isInsideGrid(surface, cell) || !isTraversable(surface, cell)) continue;
        if (!portalAllowed(
          surface,
          graphPoint,
          cell,
          graph.positions.get(graphId),
          passageGrid,
        )) continue;
        cells.push(cell);
        const cellId = pointId(surface, cell);
        const ids = graphByCell.get(cellId) ?? [];
        if (!ids.includes(graphId)) ids.push(graphId);
        graphByCell.set(cellId, ids);
      }
    }
    if (cells.length) cellsByGraph.set(graphId, cells);
  }
  return { graphByCell, cellsByGraph };
}

function portalAllowed(
  surface: RoutingCostSurface,
  graphPoint: GridPoint,
  cell: GridPoint,
  graphPosition: Position | undefined,
  passageGrid: RoutingGrid,
): boolean {
  const end = { ...graphPoint, position: graphPosition };
  return hasLineOfSight(passageGrid, cell, end)
    && (!graphPosition || surface.positionTransitionAllowed?.(surface.toPosition(cell), graphPosition) !== false);
}

function portalCost(
  surface: RoutingCostSurface,
  gridPoint: GridPoint,
  graphPoint: GridPoint,
  coordinate: GridPoint,
  entering: boolean,
): number {
  const distance = Math.hypot(coordinate.x - gridPoint.x, coordinate.y - gridPoint.y);
  if (distance <= EPSILON) return 0;
  const gridCell = surface.cellAt(gridPoint.x, gridPoint.y);
  const graphCell = surface.cellAt(graphPoint.x, graphPoint.y);
  const graphCost = graphCell.blocked ? 1 : graphCell.costMultiplier;
  const transition = entering ? surface.transitionCostMultiplier?.(gridPoint, graphPoint)
    : surface.transitionCostMultiplier?.(graphPoint, gridPoint);
  return distance * (gridCell.costMultiplier + graphCost) / 2 * (transition ?? 1);
}

function projectPreparedGraph(
  surface: RoutingCostSurface,
  prepared: PreparedRoutingGraph,
  vessel: RoutingVesselProfile,
  passageGrid: RoutingGrid,
  checkpoint: () => void,
): CorridorGraph {
  let cached = projections.get(prepared);
  if (!cached || !sameProjection(cached.projection, surface.projection)) {
    const coordinates = new Map<number, GridPoint>();
    for (const node of prepared.nodes) {
      if ((node.id & 1023) === 0) checkpoint();
      const p = surface.toGrid({ lon: node.position[0], lat: node.position[1] });
      if (isInsideGrid(surface, { x: Math.round(p.x), y: Math.round(p.y) })) {
        coordinates.set(node.id, p);
      }
    }
    cached = { projection: surface.projection, coordinates };
    projections.set(prepared, cached);
  }
  const coordinates = cached.coordinates;
  const positions = new Map<number, Position>();
  const points = new Map<number, GridPoint>();
  const edgeMaps = new Map<number, Map<number, GraphEdge>>();

  for (const [edgeIndex, edge] of prepared.edges.entries()) {
    if ((edgeIndex & 255) === 0) checkpoint();
    const from = coordinates.get(edge.from);
    const to = coordinates.get(edge.to);
    if (!from || !to || !corridorFitsVessel(edge, vessel)) continue;
    const fromPoint = { x: Math.round(from.x), y: Math.round(from.y) };
    const toPoint = { x: Math.round(to.x), y: Math.round(to.y) };
    const fromNode = prepared.nodes[edge.from];
    const toNode = prepared.nodes[edge.to];
    if (!fromNode || !toNode) continue;
    const crossed = traceCells(from, to);
    if (crossed.some(({ point }) => passageGrid.cellAt(point.x, point.y).blocked)) continue;
    if (!hasLineOfSight(passageGrid, { ...fromPoint, position: fromNode.position } as PositionedGridPoint,
      { ...toPoint, position: toNode.position } as PositionedGridPoint)) continue;
    positions.set(edge.from, fromNode.position);
    positions.set(edge.to, toNode.position);
    points.set(edge.from, fromPoint);
    points.set(edge.to, toPoint);
    // Grid, portals and graph use one Euclidean metric. A straight-line
    // distance times the least multiplier is then a lower bound in every state.
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    addDirectedEdge(edgeMaps, edge.from, edge.to, {
      to: edge.to,
      distance,
      traversalMultiplier: publishedEdgeMultiplier(surface, from, to, crossed),
      fromPosition: fromNode.position,
      toPosition: toNode.position,
      kind: edge.official ? 'official' : 'recommended',
      sourceIds: [...edge.sourceIds],
    });
    addDirectedEdge(edgeMaps, edge.to, edge.from, {
      to: edge.from,
      distance,
      traversalMultiplier: publishedEdgeMultiplier(surface, to, from, crossed),
      fromPosition: toNode.position,
      toPosition: fromNode.position,
      kind: edge.official ? 'official' : 'recommended',
      sourceIds: [...edge.sourceIds],
    });
  }
  const edges = new Map([...edgeMaps].map(([id, values]) => [id, [...values.values()]]));
  return { edges, positions, points, coordinates };
}

const projections = new WeakMap<
  PreparedRoutingGraph,
  { projection: RoutingCostSurface['projection']; coordinates: Map<number, GridPoint> }
>();

function sameProjection(
  left: RoutingCostSurface['projection'],
  right: RoutingCostSurface['projection'],
): boolean {
  return left.width === right.width
    && left.height === right.height
    && left.cellSizeM === right.cellSizeM
    && left.lonStep === right.lonStep
    && left.latStep === right.latStep
    && left.metresPerLongitudeDegree === right.metresPerLongitudeDegree
    && left.bbox.every((value, index) => value === right.bbox[index]);
}

function addDirectedEdge(
  edges: Map<number, Map<number, GraphEdge>>,
  from: number,
  to: number,
  edge: GraphEdge,
): void {
  if (from === to || edge.distance <= 0) return;
  const outgoing = edges.get(from) ?? new Map<number, GraphEdge>();
  const existing = outgoing.get(to);
  if (!existing || edge.distance * edge.traversalMultiplier < existing.distance * existing.traversalMultiplier) outgoing.set(to, edge);
  edges.set(from, outgoing);
}

function publishedPassageGrid(surface: RoutingCostSurface, vessel: RoutingVesselProfile): RoutingGrid {
  if (!isSmallCraftRoutingProfile(vessel)) return surface;
  const open: RoutingCell = { blocked: false, costMultiplier: 1, risk: 'clear' };
  return {
    ...surface,
    cellAt(x, y) {
      const cell = surface.cellAt(x, y);
      return cell.blocked && !isHardVectorBlock(cell) ? open : cell;
    },
  };
}

function publishedEdgeMultiplier(
  surface: RoutingCostSurface,
  from: GridPoint,
  to: GridPoint,
  cells: ReturnType<typeof traceCells>,
): number {
  let cost = 0;
  for (const { point, startT, endT } of cells) {
    const direction = surface.transitionDetails?.(from, to, point).costMultiplier ?? 1;
    const local = surface.publishedCostAt?.(point.x, point.y) ?? 1;
    cost += (endT - startT) * local * direction;
  }
  return Math.max(1, cost);
}

function reconstructHybridRoute(
  surface: RoutingCostSurface,
  graph: CorridorGraph,
  parents: Int32Array,
  gridSize: number,
  goalId: number,
  totalCost: number,
  expandedNodes: number,
  reverse: boolean,
): CorridorBackboneRoute {
  const states: number[] = [];
  let id = goalId;
  for (let count = 0; count <= parents.length; count++) {
    states.push(id);
    if (parents[id] === -1) break;
    id = parents[id]!;
  }
  if (!reverse) states.reverse();
  const path: PositionedGridPoint[] = [];
  for (const state of states) {
    if (state < gridSize) appendPositionedPoint(path, pointFromId(surface, state));
    else {
      const graphId = state - gridSize;
      appendPositionedPoint(path, {
        ...graph.points.get(graphId)!,
        position: graph.positions.get(graphId),
      });
    }
  }

  const graphRuns: number[][] = [];
  let currentRun: number[] = [];
  for (const state of states) {
    if (state >= gridSize) currentRun.push(state - gridSize);
    else if (currentRun.length) {
      graphRuns.push(currentRun);
      currentRun = [];
    }
  }
  if (currentRun.length) graphRuns.push(currentRun);
  const positionedRuns = graphRuns
    .filter((run) => run.length >= 2)
    .map((run) => positionedGraphPath(graph, run));
  return {
    path,
    protectedPoints: protectUsedBackbone(positionedRuns),
    trustedPaths: graphRuns.flatMap((run) => trustedGraphPaths(graph, run)),
    totalCost,
    expandedNodes,
    graphNodes: graph.edges.size,
  };
}

function positionedGraphPath(graph: CorridorGraph, ids: readonly number[]): PositionedGridPoint[] {
  return ids.map((id) => ({
    ...graph.points.get(id)!,
    position: graph.positions.get(id),
  }));
}

function trustedGraphPaths(graph: CorridorGraph, ids: readonly number[]): PreparedPathLine[] {
  const result: PreparedPathLine[] = [];
  let current: PreparedPathLine | null = null;
  let currentKey = '';
  for (let index = 1; index < ids.length; index++) {
    const fromId = ids[index - 1]!;
    const toId = ids[index]!;
    const edge = graph.edges.get(fromId)?.find((candidate) => candidate.to === toId);
    if (!edge) continue;
    const key = `${edge.kind}\0${edge.sourceIds.join(',')}`;
    const from = { ...graph.points.get(fromId)!, position: edge.fromPosition };
    const to = { ...graph.points.get(toId)!, position: edge.toPosition };
    if (!current || key !== currentKey) {
      current = { points: [from, to], kind: edge.kind, sourceIds: [...edge.sourceIds] };
      result.push(current);
      currentKey = key;
    } else {
      (current.points as PositionedGridPoint[]).push(to);
    }
  }
  return result;
}

function protectUsedBackbone(
  groups: ReadonlyArray<readonly PositionedGridPoint[]>,
): PositionedGridPoint[] {
  const result: PositionedGridPoint[] = [];
  for (const group of groups) {
    for (const point of douglasPeucker(group, 0.05)) appendPositionedPoint(result, point);
  }
  return result;
}

function douglasPeucker(
  path: readonly PositionedGridPoint[],
  toleranceM: number,
): PositionedGridPoint[] {
  if (path.length <= 2) return path.map((point) => ({ ...point }));
  const keep = new Uint8Array(path.length);
  keep[0] = 1;
  keep[path.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, path.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let farthest = -1;
    let farthestDistance = toleranceM;
    for (let index = first + 1; index < last; index++) {
      const distance = geographicSegmentDistance(path[index]!, path[first]!, path[last]!);
      if (distance > farthestDistance) {
        farthest = index;
        farthestDistance = distance;
      }
    }
    if (farthest < 0) continue;
    keep[farthest] = 1;
    stack.push([first, farthest], [farthest, last]);
  }
  return path.filter((_point, index) => keep[index]).map((point) => ({ ...point }));
}

function geographicSegmentDistance(
  point: PositionedGridPoint,
  from: PositionedGridPoint,
  to: PositionedGridPoint,
): number {
  const pointPosition = point.position;
  const fromPosition = from.position;
  const toPosition = to.position;
  if (!pointPosition || !fromPosition || !toPosition) {
    return pointSegmentDistance(point.x, point.y, from.x, from.y, to.x, to.y);
  }
  const latitude = (fromPosition[1] + toPosition[1]) / 2 * Math.PI / 180;
  const metresPerLon = 111_320 * Math.cos(latitude);
  return pointSegmentDistance(
    pointPosition[0] * metresPerLon,
    pointPosition[1] * 111_320,
    fromPosition[0] * metresPerLon,
    fromPosition[1] * 111_320,
    toPosition[0] * metresPerLon,
    toPosition[1] * 111_320,
  );
}

function pointSegmentDistance(
  px: number,
  py: number,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): number {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const denominator = dx * dx + dy * dy;
  const ratio = denominator === 0 ? 0 : Math.max(0, Math.min(1,
    ((px - fromX) * dx + (py - fromY) * dy) / denominator));
  return Math.hypot(px - (fromX + dx * ratio), py - (fromY + dy * ratio));
}
