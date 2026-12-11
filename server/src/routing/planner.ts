import { runRoutingWorker } from './workerClient.js';
import { createHash } from 'node:crypto';
import type {
  BBox,
  RoutePlan,
  RoutePlanIssue,
  RoutePlanRequest,
  RoutePlanResponse,
  RoutePlanSegment,
  RoutePlanSource,
  RouteWaypoint,
} from '@seapro/shared';
import { bearingDegrees, distanceMetres, routeDistanceNm } from '@seapro/shared';
import { config } from '../config.js';
import {
  buildRoutingCostSurface,
  corridorFitsVessel,
  createRoutingProjection,
  isSmallCraftRoutingProfile,
  type RoutingCellDetails,
  type RoutingCostSurface,
} from './costSurface.js';
import { findCorridorBackboneRoute, type StartDistanceBound } from './corridorGraph.js';
import {
  fetchRoutingDepthRaster,
  type RoutingDepthRaster,
} from './depthRaster.js';
import { fineRevalidateSegments } from './fineValidation.js';
export { fineRevalidateSegments } from './fineValidation.js';
import {
  ROUTING_COST_MULTIPLIERS,
  type GridPoint,
  type PathSearchFailure,
  type RoutingCell,
} from './engineTypes.js';
import { snapEndpoint, traversableNeighbours } from './grid.js';
import {
  deriveHarbourAccess,
  type HarbourAccess,
  type HarbourAccessResult,
} from './harbourAccess.js';
import { findPath } from './search.js';
import {
  eligibleCorridor,
  loadPreparedRoutingGraph,
  nearestPreparedGraphTerminal,
  trustPreparedPathOnSurface,
  type PreparedPathLine,
  type PreparedRoutingGraph,
} from './preparedGraph.js';
import {
  appendPositionedPoint,
  describeRouteGeometry,
  type PositionedGridPoint,
} from './segments.js';
import { simplifyPath } from './simplify.js';
import {
  loadDynamicRoutingData,
  loadRoutingVectorData,
} from './sources/index.js';
import type { Position, RoutingSourceMeta, RoutingVectorData } from './sourceTypes.js';
import { preferOfficialExerciseAreas } from './sources/estoniaExerciseAreas.js';
import { loadRoutingWaterMask, type RoutingWaterMask } from './waterMask.js';

const MAX_ENDPOINT_SNAP_M = 1_852;
// ~2 lisalahtrit 5x koridoris või 10 lahtrit tavavees: piisav kulupiiride
// murdumis-jõnksude silumiseks, liiga väike marsruudi ümberkujundamiseks.
const SIMPLIFY_COST_SLACK = 10;
const MAX_GEOMETRY_POINTS = 2_000;
// Route-analysis seob ilmaread samade pöördepunktidega ja võtab vastu kuni
// 100 punkti. Planeerija peab seega tehnilised vektoripunktid juba siin kokku
// võtma, mitte saatma kliendile plaani, mille ilmaanalüüs hiljem tagasi lükkab.
const MAX_NAVIGATION_WAYPOINTS = 100;
const NAVIGATION_SIMPLIFY_PROFILES = [
  { smoothTurnDeg: 4, denseDistanceM: 370, denseTurnDeg: 12 },
  { smoothTurnDeg: 6, denseDistanceM: 740, denseTurnDeg: 18 },
  { smoothTurnDeg: 10, denseDistanceM: 1_480, denseTurnDeg: 25 },
] as const;
const STRAIGHT_NAVIGATION_TURN_DEG = 2;
const BACKBONE_CONTINUITY_TOLERANCE_M = 2;
const MIN_ENDPOINT_COMPONENT_CELLS = 64;
const PREPARED_GRAPH_MAX_CELLS = 1_200_000;
const REFINED_MAX_CELLS = 2_400_000;
const REFINED_MIN_CELL_SIZE_M = 37.5;
const MAX_PREPARED_GRAPH_PRIMARY_CELL_M = 120;
const MIN_DIRECT_PREPARED_GRAPH_REFINEMENT_NM = 70;

export interface RoutingSnapshot {
  depth: RoutingDepthRaster;
  water: RoutingWaterMask;
  vectors: RoutingVectorData;
  /** Staatiline, eraldi ettevalmistatud keskjoonte topoloogiagraaf. */
  preparedGraph?: PreparedRoutingGraph | null;
}

/** Valikuline faasimõõtmine benchmarki ja logi jaoks; tulemust ei mõjuta. */
export interface RoutingInstrumentation {
  phase(name: string, ms: number, meta?: Record<string, number>): void;
}

export interface PlanRouteOptions {
  signal?: AbortSignal;
  /** Kogu planeerimise tähtaeg; testides võib vaikeseadet lühendada. */
  timeoutMs?: number;
  /** Testide ja eri deploy'de jaoks; tavakasutuses laetakse snapshot välisallikatest. */
  snapshot?: RoutingSnapshot;
  bbox?: BBox;
  instrumentation?: RoutingInstrumentation;
}

export class RoutingDataUnavailableError extends Error {
  readonly sourceIds: string[];

  constructor(message: string, sourceIds: string[] = []) {
    super(message);
    this.name = 'RoutingDataUnavailableError';
    this.sourceIds = sourceIds;
  }
}

export class RoutingPlanTimeoutError extends Error {
  constructor() {
    super('Marsruudi planeerimise tähtaeg ületati');
    this.name = 'RoutingPlanTimeoutError';
  }
}

/** Laeb ühe muutumatu andmesnapshot'i ja leiab selle peal valideeritud tee. */
export async function planRoute(
  request: RoutePlanRequest,
  options: PlanRouteOptions = {},
): Promise<RoutePlanResponse> {
  const deadline = planningDeadline(options.signal, options.timeoutMs ?? config.routingPlanTimeoutMs);
  const instrumentation = options.instrumentation;
  const totalStartedAt = performance.now();
  try {
    deadline.checkpoint();
    const directDistanceM = distanceMetres(request.start, request.end);
    const bbox = options.bbox ?? routePlanningBbox(request, directDistanceM);
    if (options.snapshot) return await planOnSnapshot(request, bbox, options.snapshot, deadline, instrumentation);

    const started = performance.now();
    const layers = await deadline.waitFor(loadRoutingLayers(bbox, request.departureTime, instrumentation, request));
    instrumentation?.phase('snapshot_load', performance.now() - started);
    return await runRoutingWorker(request, bbox, layers, deadline.remainingMs(), deadline.signal, instrumentation);
  } finally {
    instrumentation?.phase('total', performance.now() - totalStartedAt);
    deadline.dispose();
  }
}

async function planOnSnapshot(
  request: RoutePlanRequest,
  planningBbox: BBox,
  snapshot: RoutingSnapshot,
  deadline: PlanningDeadline,
  instrumentation?: RoutingInstrumentation,
): Promise<RoutePlanResponse> {
  const sources = snapshotSources(snapshot);

  if (snapshot.depth.source.coverage === 'missing') {
    throw new RoutingDataUnavailableError('EMODneti sügavusmudel puudub', ['emodnet-depth']);
  }
  if (snapshot.water.source.coverage === 'missing') {
    throw new RoutingDataUnavailableError('Rannajoone alusandmed puuduvad', ['openfreemap-water']);
  }

  const accessStartedAt = performance.now();
  const harbourAccessVectors = withPreparedHarbourAccessSupport(
    snapshot.vectors,
    snapshot.preparedGraph?.harbourAccessSupport,
  );
  const startAccessResult = deriveHarbourAccess(request.start, request, harbourAccessVectors, 'start');
  const endAccessResult = deriveHarbourAccess(request.end, request, harbourAccessVectors, 'end');
  instrumentation?.phase('harbour_access', performance.now() - accessStartedAt);
  // Sadamaregistri mõõtmelimiit (HIS max_laev_syv/lai) ei blokeeri marsruuti:
  // registrikirjed on kohati aegunud või kirjeldavad väikseimat kaikohta.
  // Ligipääsu siiski ei tuletata (accessFromResult annab 'limit' puhul null),
  // sest ületatud limiit ei või avada madalat vett; piirang jõuab vastusesse
  // kriitilise hoiatusena ja otspunkt kleebitakse tavalise veepunktina.
  const limitIssues = harbourLimitIssues(startAccessResult, endAccessResult, request);
  const preparedSmallCraft = snapshot.preparedGraph != null
    && isSmallCraftRoutingProfile(request);
  const directDistanceNm = distanceMetres(request.start, request.end) / 1_852;
  // Pikal avamerel võib 1,2 M lahtri piir projitseerida 150 m valmisgraafi
  // servad peaaegu sama suure 140+ m võre peale. Selline esimene katse annab
  // sageli pika trepi ja käivitab niikuinii kogu peenvõrgu uuesti. Alustame
  // sel juhul kohe lõpliku lahtripiiriga. Lühemates saarestikukanalites jääb
  // põhilahendus alles: seal võib peenvõrk sõlmepiiri enne sihti täis saada.
  const directPreparedGraphRefinement = preparedSmallCraft
    && directDistanceNm >= MIN_DIRECT_PREPARED_GRAPH_REFINEMENT_NM
    && createRoutingProjection(
      planningBbox,
      PREPARED_GRAPH_MAX_CELLS,
      REFINED_MIN_CELL_SIZE_M,
    ).cellSizeM > MAX_PREPARED_GRAPH_PRIMARY_CELL_M;
  const derivedStartAccess = accessFromResult(startAccessResult);
  const derivedEndAccess = accessFromResult(endAccessResult);
  // Graafi kuuluvad keskjooned tulevad kulupinnale valmis graafist; sama
  // sobivusreegel elab preparedGraph.ts-is, et graaf ja filter ei lahkneks.
  const incompatibleEdges = snapshot.preparedGraph?.edges.flatMap((edge) => {
    if (!edge.official || corridorFitsVessel(edge, request)) return [];
    const graph = snapshot.preparedGraph!;
    return [{
      ...edge, source: edge.sourceIds[0]!, kind: 'fairway' as const, geometryRole: 'centreline' as const,
      geometry: { type: 'LineString' as const, coordinates: [graph.nodes[edge.from]!.position, graph.nodes[edge.to]!.position] },
      fetchedAt: graph.builtAt, stale: false,
    }];
  }) ?? [];
  const routingVectors: RoutingVectorData = {
    ...snapshot.vectors,
    corridors: [
      ...snapshot.vectors.corridors.filter((corridor) => !snapshot.preparedGraph
        || !eligibleCorridor(corridor)),
      ...incompatibleEdges,
      ...(derivedStartAccess ? [derivedStartAccess.corridor] : []),
      ...(derivedEndAccess ? [derivedEndAccess.corridor] : []),
    ],
  };
  const positionOverrides = uniquePositions([
    [request.start.lon, request.start.lat],
    ...(derivedStartAccess?.waypoints ?? []),
    ...(derivedEndAccess?.waypoints ?? []),
    [request.end.lon, request.end.lat],
  ]);

  const buildPlanSurface = (
    maxCells: number | undefined,
    prefix = '',
    meta: Record<string, number> = {},
  ): RoutingCostSurface => {
    const startedAt = performance.now();
    const result = buildRoutingCostSurface({
      bbox: planningBbox,
      depth: snapshot.depth,
      water: snapshot.water,
      vectors: routingVectors,
      vessel: request,
      checkpoint: deadline.checkpoint,
      positionOverrides,
      ...(maxCells === undefined ? {} : {
        maxCells,
        minCellSizeM: REFINED_MIN_CELL_SIZE_M,
      }),
      onPhase: instrumentation
        ? (name, ms) => instrumentation.phase(`${prefix}cost_surface.${name}`, ms)
        : undefined,
    });
    instrumentation?.phase(`${prefix}cost_surface`, performance.now() - startedAt, {
      cells: result.width * result.height,
      cellSizeM: Math.round(result.projection.cellSizeM),
      ...meta,
    });
    return result;
  };

  const initialMaxCells = preparedSmallCraft
    ? directPreparedGraphRefinement ? REFINED_MAX_CELLS : PREPARED_GRAPH_MAX_CELLS
    : undefined;
  let surface: RoutingCostSurface | null = buildPlanSurface(initialMaxCells);
  deadline.checkpoint();
  const primary = await planWithArrivalCheck({
    request,
    planningBbox,
    snapshot,
    surface,
    sources,
    routingVectors,
    preparedGraph: snapshot.preparedGraph ?? null,
    derivedStartAccess,
    derivedEndAccess,
    limitIssues,
    deadline,
    instrumentation,
  });
  if (primary.response.status !== 'no_route') {
    instrumentation?.phase('primary_result', 0, {
      distanceNm: Number(primary.response.distanceNm.toFixed(3)),
    });
  }
  if (directPreparedGraphRefinement) {
    if (primary.response.status !== 'no_route') return primary.response;
    // Peenvõrk võib keerulises sadama-/saarestikuvõrgus sõlmepiiri täis saada.
    // Jämedam turvakatse on sellisel juhul odavam ja väldib vale no_route'i.
    surface = null;
    deadline.checkpoint();
    const fallbackSurface = buildPlanSurface(PREPARED_GRAPH_MAX_CELLS, 'coarse_fallback.');
    const fallback = await planWithArrivalCheck({
      request,
      planningBbox,
      snapshot,
      surface: fallbackSurface,
      sources,
      routingVectors,
      preparedGraph: snapshot.preparedGraph ?? null,
      derivedStartAccess,
      derivedEndAccess,
      limitIssues,
      deadline,
      instrumentation: prefixedInstrumentation(instrumentation, 'coarse_fallback.'),
    });
    return fallback.response;
  }
  if (primary.response.status !== 'no_route' || !primary.refinementEligible) {
    return primary.response;
  }

  const probeStartedAt = performance.now();
  const refinementPossible = hasRefinementConnection(
    surface,
    request,
    derivedStartAccess,
    derivedEndAccess,
    preparedSmallCraft ? snapshot.preparedGraph! : null,
    deadline.checkpoint,
  );
  instrumentation?.phase('refinement_probe', performance.now() - probeStartedAt, {
    eligible: refinementPossible ? 1 : 0,
  });
  if (!refinementPossible) return primary.response;

  const primaryCellSizeM = surface.projection.cellSizeM;
  surface = null;
  deadline.checkpoint();
  const refinedSurface = buildPlanSurface(REFINED_MAX_CELLS, 'refinement.', {
    primaryCellSizeM: Math.round(primaryCellSizeM),
  });
  deadline.checkpoint();
  const refined = await planWithArrivalCheck({
    request,
    planningBbox,
    snapshot,
    surface: refinedSurface,
    sources,
    routingVectors,
    preparedGraph: snapshot.preparedGraph ?? null,
    derivedStartAccess,
    derivedEndAccess,
    limitIssues,
    deadline,
    instrumentation: prefixedInstrumentation(instrumentation, 'refinement.'),
  });
  if (refined.response.status !== 'no_route') {
    instrumentation?.phase('refinement_result', 0, {
      distanceNm: Number(refined.response.distanceNm.toFixed(3)),
    });
  }
  return refined.response;
}

interface RouteSurfaceAttemptInput {
  request: RoutePlanRequest;
  planningBbox: BBox;
  snapshot: RoutingSnapshot;
  surface: RoutingCostSurface;
  sources: RoutePlanSource[];
  routingVectors: RoutingVectorData;
  preparedGraph: PreparedRoutingGraph | null;
  derivedStartAccess: HarbourAccess | null;
  derivedEndAccess: HarbourAccess | null;
  limitIssues: RoutePlanIssue[];
  deadline: PlanningDeadline;
  instrumentation?: RoutingInstrumentation;
}

interface RouteSurfaceAttemptResult {
  response: RoutePlanResponse;
  /** Ainult topoloogiline no_route või lõppkontrolli rasterblokk võib peenvõrest abi saada. */
  refinementEligible: boolean;
}

/** A coarse coastal cell can stop a long route offshore. Search a small area
 * around its validated end using the same snapshot and vessel constraints. */
async function planWithArrivalCheck(input: RouteSurfaceAttemptInput): Promise<RouteSurfaceAttemptResult> {
  const result = await attemptRouteOnSurface(input);
  const base = result.response;
  if (base.status === 'no_route' || input.derivedEndAccess
    || base.endpoints.end.distanceM <= 1
    || input.limitIssues.some(issue => issue.details?.endpoint === 'end')) return result;

  const start = base.endpoints.end.snapped;
  const arrivalRequest = { ...input.request, start };
  const { end } = arrivalRequest;
  const bbox = paddedRouteBbox(arrivalRequest, MAX_ENDPOINT_SNAP_M, input.planningBbox);
  // Leave time to return the accepted route even if the optional search stalls.
  const budgetMs = Math.min(1_500, input.deadline.remainingMs() - 250);
  if (budgetMs <= 0) return result;
  const deadline = planningDeadline(input.deadline.signal, budgetMs);
  const started = performance.now();
  try {
    const surface = buildRoutingCostSurface({
      bbox, depth: input.snapshot.depth, water: input.snapshot.water,
      vectors: input.routingVectors, vessel: input.request, checkpoint: deadline.checkpoint,
      minCellSizeM: REFINED_MIN_CELL_SIZE_M / 2, maxCells: 120_000,
      positionOverrides: [[start.lon, start.lat], [end.lon, end.lat]],
    });
    const leg = await attemptRouteOnSurface({
      ...input, request: arrivalRequest, surface, deadline,
      derivedStartAccess: null, limitIssues: [],
      instrumentation: prefixedInstrumentation(input.instrumentation, 'arrival.'),
    });
    const arrival = leg.response;
    if (arrival.status === 'no_route' || arrival.endpoints.end.distanceM >= base.endpoints.end.distanceM
      || arrival.segments.some(segment => segment.assessment === 'unknown'
        || segment.minDepthM === null || segment.minDepthM < segment.requiredDepthM)
      || !arrival.segments.length) return result;

    const join = arrival.geometry.coordinates[0]!;
    const last = base.geometry.coordinates.at(-1)!;
    if (last[0] !== join[0] || last[1] !== join[1]) return result;
    const coordinates = [...base.geometry.coordinates, ...arrival.geometry.coordinates.slice(1)];
    const segments = [...base.segments, ...arrival.segments];
    const waypoints = [...base.navigationWaypoints, ...arrival.navigationWaypoints.slice(1)];
    if (coordinates.length > MAX_GEOMETRY_POINTS || segments.length > MAX_GEOMETRY_POINTS
      || waypoints.length > MAX_NAVIGATION_WAYPOINTS) return result;
    const issues = dedupeIssues([
      ...base.issues.filter(issue => issue.code !== 'end_snapped' && issue.details?.affectedSegments === undefined),
      ...endpointIssues(0, arrival.endpoints.end.distanceM), ...segmentIssues(segments),
    ]);
    const response: RoutePlan = {
      ...base,
      status: routeStatus(issues, segments),
      geometry: { type: 'LineString', coordinates },
      navigationWaypoints: waypoints.map(({ lat, lon }, i) => navigationWaypoint(lon, lat, i, waypoints.length)),
      segments, issues,
      endpoints: { start: base.endpoints.start, end: arrival.endpoints.end },
      distanceNm: base.distanceNm + arrival.distanceNm,
    };
    return { response, refinementEligible: false };
  } catch (error) {
    input.deadline.checkpoint();
    if (!(error instanceof RoutingPlanTimeoutError)) throw error;
    return result;
  } finally {
    deadline.dispose();
    input.instrumentation?.phase('arrival.total', performance.now() - started);
  }
}

async function attemptRouteOnSurface(
  input: RouteSurfaceAttemptInput,
): Promise<RouteSurfaceAttemptResult> {
  const {
    request,
    planningBbox,
    snapshot,
    surface,
    sources,
    routingVectors,
    preparedGraph,
    derivedStartAccess,
    derivedEndAccess,
    limitIssues,
    deadline,
    instrumentation,
  } = input;

  const snapStartedAt = performance.now();
  const resolvedEndpoints = resolveSurfaceEndpoints(
    surface,
    request,
    derivedStartAccess,
    derivedEndAccess,
    preparedGraph && isSmallCraftRoutingProfile(request) ? preparedGraph : null,
  );
  const {
    startAccess,
    endAccess,
    accessDropIssues,
  } = resolvedEndpoints;
  const start = resolvedEndpoints.start;
  let end = resolvedEndpoints.end;
  let requiredAnchors = resolvedEndpoints.anchors;
  instrumentation?.phase('endpoint_snap', performance.now() - snapStartedAt);
  if (!start || !end) {
    return {
      response: {
        status: 'no_route',
        sources,
        issues: [{
          code: !start && !end ? 'endpoints_not_navigable' : !start ? 'start_not_navigable' : 'end_not_navigable',
          severity: 'critical',
          details: { maxSnapDistanceM: MAX_ENDPOINT_SNAP_M },
        }, ...limitIssues, ...accessDropIssues],
      },
      refinementEligible: true,
    };
  }

  if (start.position[0] === end.position[0] && start.position[1] === end.position[1]) {
    return {
      response: { status: 'no_route', sources, issues: [
        { code: 'endpoints_not_navigable', severity: 'critical' }, ...limitIssues, ...accessDropIssues,
      ] },
      refinementEligible: true,
    };
  }
  if (!requiredAnchors) {
    return {
      response: {
        status: 'no_route',
        sources,
        issues: [{ code: 'harbour_access_not_navigable', severity: 'critical' }, ...limitIssues, ...accessDropIssues],
      },
      refinementEligible: true,
    };
  }
  let activeSurface = surface;
  let result = await findPathThrough(
    activeSurface,
    requiredAnchors,
    deadline,
    instrumentation,
    corridorBackboneLeg(activeSurface, start, end, startAccess, endAccess, preparedGraph, request),
  );
  deadline.checkpoint();
  if (result.status === 'not_found' && result.reason === 'no_route' && !endAccess) {
    const seaSeed = startAccess
      ? gridPointAt(surface, startAccess.waypoints.at(-1)!)
      : start.point;
    const connectedEnd = snapToReachableCell(
      surface,
      request.end,
      seaSeed,
      deadline.checkpoint,
    );
    if (connectedEnd && !sameGridPoint(connectedEnd.point, end.point)) {
      end = connectedEnd;
      requiredAnchors = requiredHarbourAnchors(surface, start, end, startAccess, endAccess);
      if (!requiredAnchors) {
        return {
          response: {
            status: 'no_route',
            sources,
            issues: [{ code: 'harbour_access_not_navigable', severity: 'critical' }, ...limitIssues, ...accessDropIssues],
          },
          refinementEligible: true,
        };
      }
      result = await findPathThrough(
        activeSurface,
        requiredAnchors,
        deadline,
        instrumentation,
        corridorBackboneLeg(activeSurface, start, end, startAccess, endAccess, preparedGraph, request),
      );
      deadline.checkpoint();
    }
  }
  if (result.status === 'not_found') {
    if (result.reason === 'aborted') throw abortError();
    return {
      response: noRouteForSearchFailure(result, sources, [...limitIssues, ...accessDropIssues]),
      refinementEligible: result.reason === 'no_route',
    };
  }

  // Võre on teadlikult jämedam kui lõplik 10 m kontroll. Kui viimane leiab
  // lahtri seest väikese madaliku või maatüki, sulgeme ainult selle lahtri ja
  // otsime kuni kolm korda uue tee. Ohutuskontroll jääb rangeks; kasutaja ei
  // pea aga käsitsi kordama päringut, millele leidub lähedal ohutu alternatiiv.
  const fineBlockedCells = new Set<number>();
  let prepared: PreparedRouteCandidate | null = null;
  for (let attempt = 0; attempt <= 3; attempt++) {
    const prepareStartedAt = performance.now();
    const preparationSurface = isSmallCraftRoutingProfile(request)
      ? trustPreparedPathOnSurface(activeSurface, result.trustedPaths)
      : activeSurface;
    prepared = prepareRouteCandidate(
      snapshot,
      preparationSurface,
      result.path,
      orderedRequiredPoints(result.path, [...requiredAnchors, ...result.protectedPoints]),
      start,
      end,
      startAccess,
      endAccess,
      deadline,
      result.protectedPoints,
      result.trustedPaths.map((path) => path.points as readonly PositionedGridPoint[]),
    );
    instrumentation?.phase('prepare_candidate', performance.now() - prepareStartedAt, { attempt });
    if (prepared.status !== 'blocked') break;
    instrumentation?.phase('fine_block', 0, { lon: prepared.position[0], lat: prepared.position[1] });
    if (attempt === 3) break;

    const blockedPoint = gridPointAt(activeSurface, prepared.position);
    if (requiredAnchors.some((anchor) => sameGridPoint(anchor, blockedPoint))) break;
    const blockedId = blockedPoint.y * activeSurface.width + blockedPoint.x;
    if (fineBlockedCells.has(blockedId)) break;
    fineBlockedCells.add(blockedId);
    activeSurface = withFineBlockedCells(surface, fineBlockedCells);
    result = await findPathThrough(
      activeSurface,
      requiredAnchors,
      deadline,
      instrumentation,
      corridorBackboneLeg(activeSurface, start, end, startAccess, endAccess, preparedGraph, request),
      result.startDistanceBound,
    );
    deadline.checkpoint();
    if (result.status === 'not_found') {
      if (result.reason === 'aborted') throw abortError();
      if (result.reason === 'timeout' || result.reason === 'node_limit') {
        return {
          response: noRouteForSearchFailure(result, sources, [...limitIssues, ...accessDropIssues]),
          refinementEligible: false,
        };
      }
      break;
    }
  }

  if (!prepared || prepared.status === 'blocked') {
    return {
      response: {
        status: 'no_route',
        sources,
        issues: [{
          code: 'fine_revalidation_blocked',
          severity: 'critical',
          details: { reason: prepared?.reason ?? 'land' },
        }, ...limitIssues, ...accessDropIssues],
      },
      refinementEligible: true,
    };
  }
  if (prepared.status === 'invalid') {
    return {
      response: {
        status: 'no_route',
        sources,
        issues: [{ code: prepared.code, severity: 'critical' }, ...limitIssues, ...accessDropIssues],
      },
      refinementEligible: false,
    };
  }
  if (result.status === 'found') {
    instrumentation?.phase('accepted_path', 0, { totalCost: result.totalCost * activeSurface.projection.cellSizeM });
  }
  const { coordinates, segments, navigationPath } = prepared;
  const issues = dedupeIssues([
    ...limitIssues,
    ...accessDropIssues,
    ...sourceIssues(sources),
    ...harbourAccessIssues(startAccess, endAccess),
    ...endpointIssues(start.distanceM, end.distanceM),
    ...segmentIssues(segments),
  ]);
  const generatedAt = new Date().toISOString();

  return {
    response: {
      status: routeStatus(issues, segments),
      geometry: { type: 'LineString', coordinates },
      navigationWaypoints: navigationWaypoints(activeSurface, navigationPath),
      segments,
      endpoints: {
        start: {
          requested: { ...request.start },
          snapped: { lat: start.position[1], lon: start.position[0] },
          distanceM: Math.round(start.distanceM),
        },
        end: {
          requested: { ...request.end },
          snapped: { lat: end.position[1], lon: end.position[0] },
          distanceM: Math.round(end.distanceM),
        },
      },
      distanceNm: routeDistanceNm(coordinates.map(([lon, lat]) => ({ lon, lat }))),
      generatedAt,
      snapshotId: snapshotId(
        planningBbox,
        request.departureTime,
        sources,
        routingVectors,
        snapshot.preparedGraph ?? null,
      ),
      sources,
      issues,
    },
    refinementEligible: false,
  };
}

function prefixedInstrumentation(
  instrumentation: RoutingInstrumentation | undefined,
  prefix: string,
): RoutingInstrumentation | undefined {
  if (!instrumentation) return undefined;
  return {
    phase(name, ms, meta) {
      instrumentation.phase(`${prefix}${name}`, ms, meta);
    },
  };
}

export async function loadRoutingSnapshot(
  bbox: BBox,
  departureTime: string,
  instrumentation?: RoutingInstrumentation,
  vessel?: RoutePlanRequest,
): Promise<RoutingSnapshot> {
  const layers = await loadRoutingLayers(bbox, departureTime, instrumentation, vessel);
  return completeRoutingSnapshot(layers);
}

export async function completeRoutingSnapshot(layers: RoutingSnapshot): Promise<RoutingSnapshot> {
  let graph: PreparedRoutingGraph | null;
  try {
    graph = await loadPreparedRoutingGraph(undefined, layers.vectors.bbox);
  } catch (error) {
    throw new RoutingDataUnavailableError(String(error), ['routing-graph']);
  }
  if (!graph) throw new RoutingDataUnavailableError('Routingugraafi faili ei leitud', ['routing-graph']);
  return { ...layers, vectors: withPreparedRoutingSupport(layers.vectors, graph.routingSupport), preparedGraph: graph };
}

async function loadRoutingLayers(
  bbox: BBox,
  departureTime: string,
  instrumentation?: RoutingInstrumentation,
  vessel?: RoutePlanRequest,
): Promise<RoutingSnapshot> {
  const [south, west, north, east] = config.routingGraphBbox;
  const preparedFastPath = vessel !== undefined && isSmallCraftRoutingProfile(vessel)
    && bbox[0] >= south && bbox[1] >= west && bbox[2] <= north && bbox[3] <= east;
  const vectorLoader = preparedFastPath
    ? loadDynamicRoutingData(bbox, departureTime)
    : loadRoutingVectorData(
      bbox,
      departureTime,
      (name, ms) => instrumentation?.phase(`snapshot.vector.${name}`, ms),
    );
  const [depth, water, vectors] = await Promise.allSettled([
    timedSnapshotPart('depth', () => fetchRoutingDepthRaster(bbox), instrumentation),
    timedSnapshotPart('water', () => loadRoutingWaterMask(bbox), instrumentation),
    timedSnapshotPart('vectors', () => vectorLoader, instrumentation),
  ]);
  const unavailable: string[] = [];
  if (depth.status === 'rejected') unavailable.push('emodnet-depth');
  if (water.status === 'rejected') unavailable.push('openfreemap-water');
  if (vectors.status === 'rejected') unavailable.push('routing-vectors');
  if (unavailable.length) {
    const failures = [depth, water, vectors]
      .flatMap((result) => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
        : []);
    throw new RoutingDataUnavailableError(failures.join('; '), unavailable);
  }
  if (depth.status !== 'fulfilled' || water.status !== 'fulfilled' || vectors.status !== 'fulfilled') {
    throw new RoutingDataUnavailableError('Marsruudi snapshot jäi poolikuks', unavailable);
  }
  return { depth: depth.value, water: water.value, vectors: vectors.value };
}

function withPreparedHarbourAccessSupport(
  vectors: RoutingVectorData,
  support: PreparedRoutingGraph['harbourAccessSupport'],
): RoutingVectorData {
  if (!support) return vectors;
  return {
    ...vectors,
    // Runtime-andmed on värskemad ja kirjutavad sama id-ga graafitoe üle.
    harbours: mergeFeatures(support.harbours, vectors.harbours ?? []),
    hazards: mergeFeatures(support.hazards, vectors.hazards.filter(hazard => hazard.kind === 'physical_aid')),
    corridors: mergeFeatures(support.corridors, vectors.corridors),
  };
}

function withPreparedRoutingSupport(
  vectors: RoutingVectorData,
  support: PreparedRoutingGraph['routingSupport'] | undefined,
): RoutingVectorData {
  if (!support) return vectors;
  const [south, west, north, east] = support.bbox;
  const complete = vectors.bbox[0] >= south && vectors.bbox[1] >= west
    && vectors.bbox[2] <= north && vectors.bbox[3] <= east;
  const preparedSources = support.sources.map((source): RoutingSourceMeta => {
    const ageSeconds = Math.max(source.ageSeconds, (Date.now() - Date.parse(source.fetchedAt)) / 1000);
    const stale = source.stale || ageSeconds > 7 * 86400;
    if (!complete && source.coverage === 'complete' && source.status !== 'outside_coverage') {
      return { ...source, ageSeconds, stale, coverage: 'partial', status: 'partial' };
    }
    return { ...source, ageSeconds, stale, status: stale && source.status === 'ok' ? 'stale' : source.status };
  });
  return {
    ...vectors,
    hazards: vectors.hazards.length ? mergeFeatures(support.hazards, vectors.hazards) : support.hazards,
    corridors: mergeFeatures(support.corridors, vectors.corridors),
    restrictions: preferOfficialExerciseAreas(mergeFeatures(support.restrictions, vectors.restrictions),
      vectors.warnings.flatMap((warning) => warning.kind === 'exercise_area'
        && (warning.geometry.type === 'Polygon' || warning.geometry.type === 'MultiPolygon')
        ? [{ id: warning.id, name: warning.name ?? '', geometry: warning.geometry }] : [])),
    sources: mergeFeatures(preparedSources, vectors.sources),
  };
}

function mergeFeatures<T extends { id: string }>(
  prepared: readonly T[],
  runtime: readonly T[],
): T[] {
  return [...new Map([...prepared, ...runtime].map((feature) => [feature.id, feature])).values()];
}

async function timedSnapshotPart<T>(
  name: string,
  loader: () => Promise<T>,
  instrumentation?: RoutingInstrumentation,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await loader();
  } finally {
    instrumentation?.phase(`snapshot.${name}`, performance.now() - startedAt);
  }
}

export function routePlanningBbox(request: RoutePlanRequest, distanceM: number): BBox {
  const paddingM = Math.max(5 * 1_852, Math.min(40 * 1_852, distanceM * 0.25));
  return paddedRouteBbox(request, paddingM, config.routingBbox);
}

function paddedRouteBbox(request: RoutePlanRequest, paddingM: number, bounds: BBox): BBox {
  const points = [request.start, request.end];
  const south = Math.min(...points.map((point) => point.lat));
  const north = Math.max(...points.map((point) => point.lat));
  const west = Math.min(...points.map((point) => point.lon));
  const east = Math.max(...points.map((point) => point.lon));
  const middleLatitude = (south + north) / 2;
  const latPadding = paddingM / 111_320;
  const lonPadding = paddingM / Math.max(1_000,
    111_320 * Math.cos(middleLatitude * Math.PI / 180));
  return [
    Math.max(bounds[0], south - latPadding),
    Math.max(bounds[1], west - lonPadding),
    Math.min(bounds[2], north + latPadding),
    Math.min(bounds[3], east + lonPadding),
  ];
}

function snapToNavigableCell(
  surface: RoutingCostSurface,
  requested: { lat: number; lon: number },
): SnappedRouteEndpoint | null {
  const snapped = snapEndpoint(surface, surface.toGrid(requested), {
    maxDistanceCells: MAX_ENDPOINT_SNAP_M / surface.projection.cellSizeM,
    allowed: endpointEscapePredicate(surface),
  });
  if (!snapped) return null;
  const raw = surface.toGrid(requested);
  const position: Position = snapped.point.x === Math.round(raw.x) && snapped.point.y === Math.round(raw.y)
    ? [requested.lon, requested.lat] : surface.toPosition(snapped.point);
  const distanceM = distanceMetres(requested, { lon: position[0], lat: position[1] });
  return distanceM <= MAX_ENDPOINT_SNAP_M
    ? { point: snapped.point, position, distanceM }
    : null;
}

function endpointEscapePredicate(surface: RoutingCostSurface): (point: GridPoint) => boolean {
  const known = new Map<number, boolean>();
  return (start) => {
    const startIndex = start.y * surface.width + start.x;
    const cached = known.get(startIndex);
    if (cached !== undefined) return cached;

    const queue: GridPoint[] = [{ ...start }];
    const visited = new Set<number>([startIndex]);
    for (let cursor = 0; cursor < queue.length && queue.length < MIN_ENDPOINT_COMPONENT_CELLS; cursor++) {
      for (const neighbour of traversableNeighbours(surface, queue[cursor]!)) {
        const index = neighbour.point.y * surface.width + neighbour.point.x;
        if (visited.has(index)) continue;
        visited.add(index);
        queue.push(neighbour.point);
        if (queue.length >= MIN_ENDPOINT_COMPONENT_CELLS) break;
      }
    }
    const escaped = queue.length >= MIN_ENDPOINT_COMPONENT_CELLS;
    for (const index of visited) known.set(index, escaped);
    return escaped;
  };
}

function connectedHarbourAccess(
  surface: RoutingCostSurface,
  access: HarbourAccess | null,
): HarbourAccess | null {
  if (!access) return null;
  const outerPoint = gridPointAt(surface, access.waypoints.at(-1)!);
  if (surface.cellAt(outerPoint.x, outerPoint.y).blocked) return null;
  return endpointEscapePredicate(surface)(outerPoint) ? access : null;
}

/**
 * Tuletatud kanal on kasutatav ainult siis, kui kõik selle tugipunktid
 * (peale sadamapunkti enda) on läbitavates lahtrites. Muidu jääb kanal
 * kõrvale ja otspunkt käitub tavalise veepunktina; vastasel juhul teeks
 * `requiredHarbourAnchors` kogu tulemusest no_route.
 */
function navigableHarbourAccess(
  surface: RoutingCostSurface,
  access: HarbourAccess | null,
): HarbourAccess | null {
  if (!access) return null;
  for (const position of access.waypoints.slice(1)) {
    const coordinate = surface.toGrid({ lon: position[0], lat: position[1] });
    const point = { x: Math.round(coordinate.x), y: Math.round(coordinate.y) };
    if (point.x < 0 || point.x >= surface.width || point.y < 0 || point.y >= surface.height) {
      return null;
    }
    if (surface.cellAt(point.x, point.y).blocked) return null;
  }
  return access;
}

/** Finds the nearest endpoint cell in the same navigable component as `seed`. */
export function snapToReachableCell(
  surface: RoutingCostSurface,
  requested: { lat: number; lon: number },
  seed: GridPoint,
  checkpoint: () => void = () => undefined,
): SnappedRouteEndpoint | null {
  if (seed.x < 0 || seed.x >= surface.width || seed.y < 0 || seed.y >= surface.height
    || surface.cellAt(seed.x, seed.y).blocked) return null;

  const size = surface.width * surface.height;
  const visited = new Uint8Array(size);
  const queue = new Int32Array(size);
  const seedIndex = seed.y * surface.width + seed.x;
  visited[seedIndex] = 1;
  queue[0] = seedIndex;
  let head = 0;
  let tail = 1;
  let best: SnappedRouteEndpoint | null = null;
  const requestedGrid = surface.toGrid(requested);
  const maxDistanceCells = MAX_ENDPOINT_SNAP_M / surface.projection.cellSizeM;

  while (head < tail) {
    if ((head & 1_023) === 0) checkpoint();
    const index = queue[head++]!;
    const point = { x: index % surface.width, y: Math.floor(index / surface.width) };
    if (Math.hypot(point.x - requestedGrid.x, point.y - requestedGrid.y) <= maxDistanceCells + 1) {
      const position = surface.toPosition(point);
      const distanceM = distanceMetres(requested, { lon: position[0], lat: position[1] });
      if (distanceM <= MAX_ENDPOINT_SNAP_M && (!best
        || distanceM < best.distanceM - 1e-9
        || (Math.abs(distanceM - best.distanceM) <= 1e-9
          && (point.y < best.point.y || (point.y === best.point.y && point.x < best.point.x))))) {
        best = { point, position, distanceM };
      }
    }

    for (const neighbour of traversableNeighbours(surface, point)) {
      const neighbourIndex = neighbour.point.y * surface.width + neighbour.point.x;
      if (visited[neighbourIndex]) continue;
      visited[neighbourIndex] = 1;
      queue[tail++] = neighbourIndex;
    }
  }
  return best;
}

/**
 * Sadama lähedal ei piisa suvalisest lähimast avatud võrerakust: see võib
 * jääda küll veele, kuid teisele poole muuli või rannajoont. Kui lähim rakk
 * pole üks tuletatud sadamakoridori täpsetest tugipunktidest, alustame/lõpetame
 * lähimas läbitavas koridori tugipunktis.
 */
export function snapRouteEndpoint(
  surface: RoutingCostSurface,
  requested: { lat: number; lon: number },
  access: HarbourAccess | null,
  preparedTerminal: Position | null = null,
): SnappedRouteEndpoint | null {
  const nearest = snapToNavigableCell(surface, requested);
  if (!access && preparedTerminal) {
    const requestedPoint = gridPointAt(surface, [requested.lon, requested.lat]);
    const terminalPoint = gridPointAt(surface, preparedTerminal);
    if (sameGridPoint(requestedPoint, terminalPoint)) {
      return {
        point: terminalPoint,
        position: [requested.lon, requested.lat],
        distanceM: 0,
      };
    }
  }
  if (!access) return nearest;

  const accessCandidates = new Map<string, {
    point: GridPoint;
    position: [number, number];
    distanceM: number;
  }>();
  for (const waypoint of access.waypoints) {
    const coordinate = surface.toGrid({ lon: waypoint[0], lat: waypoint[1] });
    const point = { x: Math.round(coordinate.x), y: Math.round(coordinate.y) };
    if (point.x < 0 || point.x >= surface.width || point.y < 0 || point.y >= surface.height) continue;
    if (surface.cellAt(point.x, point.y).blocked) continue;
    const position: [number, number] = [waypoint[0], waypoint[1]];
    const distanceM = distanceMetres(requested, { lon: position[0], lat: position[1] });
    if (distanceM > MAX_ENDPOINT_SNAP_M) continue;
    const key = `${point.x}:${point.y}`;
    const previous = accessCandidates.get(key);
    if (!previous || distanceM < previous.distanceM) {
      accessCandidates.set(key, { point, position, distanceM });
    }
  }

  if (nearest) {
    const corridorCandidate = accessCandidates.get(`${nearest.point.x}:${nearest.point.y}`);
    if (corridorCandidate) return corridorCandidate;
  }
  return [...accessCandidates.values()].sort((left, right) =>
    left.distanceM - right.distanceM
      || left.point.y - right.point.y
      || left.point.x - right.point.x,
  )[0] ?? nearest;
}

interface SnappedRouteEndpoint {
  point: GridPoint;
  position: [number, number];
  distanceM: number;
}

interface ResolvedSurfaceEndpoints {
  startAccess: HarbourAccess | null;
  endAccess: HarbourAccess | null;
  start: SnappedRouteEndpoint | null;
  end: SnappedRouteEndpoint | null;
  anchors: GridPoint[] | null;
  accessDropIssues: RoutePlanIssue[];
}

/**
 * Lahendab ühe konkreetse kulupinna otspunktid ühes kohas. Põhiotsing ja
 * peenvõrgu eelfilter võivad kasutada eri pinnavaadet, kuid sadamakanali,
 * valmis graafi terminali ja kohustuslike ankrute reeglid peavad olema samad.
 */
function resolveSurfaceEndpoints(
  surface: RoutingCostSurface,
  request: Pick<RoutePlanRequest, 'start' | 'end'>,
  derivedStartAccess: HarbourAccess | null,
  derivedEndAccess: HarbourAccess | null,
  preparedGraph: PreparedRoutingGraph | null,
): ResolvedSurfaceEndpoints {
  // Pika marsruudi jämedas võres võib väike sadamabassein näida merest
  // eraldatud. Sellist tuletatud kanalit ei sunnita antud pinnal marsruudile.
  const connectedStartAccess = connectedHarbourAccess(surface, derivedStartAccess);
  const connectedEndAccess = connectedHarbourAccess(surface, derivedEndAccess);
  const startAccess = navigableHarbourAccess(surface, connectedStartAccess);
  const endAccess = navigableHarbourAccess(surface, connectedEndAccess);
  const accessDropIssues: RoutePlanIssue[] = [
    ...(derivedStartAccess && connectedStartAccess && !startAccess
      ? [{ code: 'harbour_access_not_navigable', severity: 'warning' as const, details: { endpoint: 'start' } }]
      : []),
    ...(derivedEndAccess && connectedEndAccess && !endAccess
      ? [{ code: 'harbour_access_not_navigable', severity: 'warning' as const, details: { endpoint: 'end' } }]
      : []),
  ];
  const preparedStartTerminal = !startAccess && preparedGraph
    ? nearestPreparedGraphTerminal(request.start, preparedGraph)
    : null;
  const preparedEndTerminal = !endAccess && preparedGraph
    ? nearestPreparedGraphTerminal(request.end, preparedGraph)
    : null;
  const start = snapRouteEndpoint(surface, request.start, startAccess, preparedStartTerminal);
  const end = snapRouteEndpoint(surface, request.end, endAccess, preparedEndTerminal);
  const anchors = start && end
    ? requiredHarbourAnchors(surface, start, end, startAccess, endAccess)
    : null;
  return { startAccess, endAccess, start, end, anchors, accessDropIssues };
}

function accessFromResult(result: HarbourAccessResult): HarbourAccess | null {
  return result.status === 'access' ? result.access : null;
}

function harbourLimitIssues(
  start: HarbourAccessResult,
  end: HarbourAccessResult,
  request: RoutePlanRequest,
): RoutePlanIssue[] {
  const issues: RoutePlanIssue[] = [];
  for (const [endpoint, result] of [['start', start], ['end', end]] as const) {
    if (result.status !== 'limit') continue;
    const actualM = result.reason === 'draught' ? request.draughtM : request.beamM;
    issues.push({
      code: result.reason === 'draught' ? 'harbour_draught_limit' : 'harbour_beam_limit',
      severity: 'critical',
      sourceIds: [result.harbour.source],
      details: {
        endpoint,
        harbourName: result.harbour.name ?? result.harbour.id,
        limitM: result.limitM,
        actualM,
      },
    });
  }
  return issues;
}

function requiredHarbourAnchors(
  surface: RoutingCostSurface,
  start: { point: GridPoint },
  end: { point: GridPoint },
  startAccess: HarbourAccess | null,
  endAccess: HarbourAccess | null,
): GridPoint[] | null {
  const positions = [
    ...(startAccess?.waypoints.slice(1) ?? []),
    ...(endAccess ? [...endAccess.waypoints].reverse().slice(0, -1) : []),
  ];
  const points: GridPoint[] = [start.point];
  for (const position of positions) {
    const coordinate = surface.toGrid({ lon: position[0], lat: position[1] });
    const point = { x: Math.round(coordinate.x), y: Math.round(coordinate.y) };
    if (point.x < 0 || point.x >= surface.width || point.y < 0 || point.y >= surface.height) {
      return null;
    }
    // Need punktid moodustavad tuletatud sadamakoridori täpse keskjoone.
    // Uus lähima-raku otsing võiks valida naabervee teisel pool muuli ning
    // tekitada keskjoonele tagasipöörde, seega peab just tugipunkti rakk olema
    // läbitav. Kui see pole läbitav, ei ole tuletatud ühendus piisavalt kindel.
    if (surface.cellAt(point.x, point.y).blocked) return null;
    appendPositionedPoint(points, point);
  }
  appendPositionedPoint(points, end.point);
  return points;
}

/**
 * Odav eelfilter enne kuni neljakordse lahtriarvuga peenvõre ehitamist.
 * Ajutine vaade avab ainult segaproovidega alusrastri rakud; vektorohud ja
 * täielikult madalad/maismaaribad jäävad suletuks. See vaade ei saa kunagi
 * kasutajale marsruuti anda, vaid tõendab üksnes, et peenvõre tasub proovida.
 */
function hasRefinementConnection(
  surface: RoutingCostSurface,
  request: RoutePlanRequest,
  derivedStartAccess: HarbourAccess | null,
  derivedEndAccess: HarbourAccess | null,
  preparedGraph: PreparedRoutingGraph | null,
  checkpoint: () => void,
): boolean {
  if (!surface.refinementCandidateAt) return false;
  const probe = withRefinementCandidatesOpen(surface);
  const resolved = resolveSurfaceEndpoints(
    probe,
    request,
    derivedStartAccess,
    derivedEndAccess,
    preparedGraph,
  );
  const { startAccess, endAccess, start } = resolved;
  let { end, anchors } = resolved;
  if (!start || !end) return false;

  if (anchors && anchorsConnected(probe, anchors, checkpoint)) return true;
  if (endAccess) return false;

  const seaSeed = startAccess
    ? gridPointAt(probe, startAccess.waypoints.at(-1)!)
    : start.point;
  const connectedEnd = snapToReachableCell(probe, request.end, seaSeed, checkpoint);
  if (!connectedEnd || sameGridPoint(connectedEnd.point, end.point)) return false;
  end = connectedEnd;
  anchors = requiredHarbourAnchors(probe, start, end, startAccess, endAccess);
  return anchors !== null && anchorsConnected(probe, anchors, checkpoint);
}

const REFINEMENT_PROBE_CELL: RoutingCell = Object.freeze({
  blocked: false,
  costMultiplier: ROUTING_COST_MULTIPLIERS.warning,
  risk: 'unknown',
  reasons: Object.freeze(['resolution_candidate']),
});

function withRefinementCandidatesOpen(surface: RoutingCostSurface): RoutingCostSurface {
  const isCandidate = (x: number, y: number): boolean =>
    surface.refinementCandidateAt?.(x, y) === true;
  return {
    ...surface,
    cellAt(x, y): RoutingCell {
      return isCandidate(x, y) ? REFINEMENT_PROBE_CELL : surface.cellAt(x, y);
    },
    detailsAt(x, y): RoutingCellDetails {
      const details = surface.detailsAt(x, y);
      if (!isCandidate(x, y)) return details;
      return {
        ...details,
        blocked: false,
        risk: 'unknown',
        costMultiplier: REFINEMENT_PROBE_CELL.costMultiplier,
      };
    },
  };
}

function anchorsConnected(
  surface: RoutingCostSurface,
  anchors: readonly GridPoint[],
  checkpoint: () => void,
): boolean {
  if (anchors.length < 2) return true;
  const size = surface.width * surface.height;
  const visited = new Uint8Array(size);
  const queue = new Int32Array(size);
  const targetIndexes = new Set(anchors.slice(1).map((point) => point.y * surface.width + point.x));
  const firstIndex = anchors[0]!.y * surface.width + anchors[0]!.x;
  visited[firstIndex] = 1;
  queue[0] = firstIndex;
  targetIndexes.delete(firstIndex);
  let head = 0;
  let tail = 1;

  while (head < tail) {
    if ((head & 1_023) === 0) checkpoint();
    const index = queue[head++]!;
    targetIndexes.delete(index);
    if (targetIndexes.size === 0) return true;
    const point = { x: index % surface.width, y: Math.floor(index / surface.width) };
    for (const neighbour of traversableNeighbours(surface, point)) {
      const neighbourIndex = neighbour.point.y * surface.width + neighbour.point.x;
      if (visited[neighbourIndex]) continue;
      visited[neighbourIndex] = 1;
      queue[tail++] = neighbourIndex;
    }
  }
  return false;
}

interface CorridorBackboneLeg {
  start: GridPoint;
  end: GridPoint;
  graph: PreparedRoutingGraph;
  vessel: RoutePlanRequest;
}

type RoutedPathResult = PathSearchFailure | {
  startDistanceBound?: StartDistanceBound;
  status: 'found';
  path: PositionedGridPoint[];
  totalCost: number;
  expandedNodes: number;
  protectedPoints: PositionedGridPoint[];
  trustedPaths: PreparedPathLine[];
};

async function findPathThrough(
  surface: RoutingCostSurface,
  anchors: readonly GridPoint[],
  deadline: PlanningDeadline,
  instrumentation?: RoutingInstrumentation,
  backbone?: CorridorBackboneLeg,
  previousBound?: StartDistanceBound,
): Promise<RoutedPathResult> {
  if (anchors.length === 1) {
    return { status: 'found', path: [anchors[0]!], protectedPoints: [], trustedPaths: [], totalCost: 0, expandedNodes: 0 };
  }
  const path: PositionedGridPoint[] = [];
  const protectedPoints: PositionedGridPoint[] = [];
  const trustedPaths: PreparedPathLine[] = [];
  let startDistanceBound: StartDistanceBound | undefined;
  let totalCost = 0;
  let expandedNodes = 0;
  const searchExpiresAt = performance.now()
    + Math.min(config.routingSearchTimeoutMs, deadline.remainingMs());

  for (let index = 1; index < anchors.length; index++) {
    deadline.checkpoint();
    let remainingNodes = Math.max(0, config.routingSearchMaxNodes - expandedNodes);
    if (remainingNodes === 0) return { status: 'not_found', reason: 'node_limit', expandedNodes };
    const from = anchors[index - 1]!;
    const to = anchors[index]!;

    if (backbone && sameGridPoint(from, backbone.start) && sameGridPoint(to, backbone.end)) {
      const backboneStartedAt = performance.now();
      const attempt = await findCorridorBackboneRoute({
        surface,
        graph: backbone.graph,
        startDistanceBound: previousBound,
        vessel: backbone.vessel,
        start: from,
        end: to,
        checkpoint: deadline.checkpoint,
        signal: deadline.signal,
        timeoutMs: Math.max(0, searchExpiresAt - performance.now()),
        maxExpandedNodes: remainingNodes,
      });
      instrumentation?.phase('corridor_graph', performance.now() - backboneStartedAt, {
        used: attempt.route ? 1 : 0,
        graphNodes: attempt.graphNodes,
        expandedNodes: attempt.expandedNodes,
        startCandidates: attempt.startCandidates,
        endCandidates: attempt.endCandidates,
        ...(attempt.route ? { protectedPoints: attempt.route.protectedPoints.length } : {}),
      });
      expandedNodes += attempt.expandedNodes;
      if (attempt.route) {
        startDistanceBound = attempt.startDistanceBound;
        totalCost += attempt.route.totalCost;
        for (const point of attempt.route.path) appendPositionedPoint(path, point);
        for (const point of attempt.route.protectedPoints) {
          appendPositionedPoint(protectedPoints, point);
        }
        for (const trustedPath of attempt.route.trustedPaths) {
          trustedPaths.push({
            ...trustedPath,
            points: trustedPath.points.map((point) => ({ ...point })),
            sourceIds: [...trustedPath.sourceIds],
          });
        }
        continue;
      }
      if (attempt.failure) return { status: 'not_found', reason: attempt.failure, expandedNodes };
      // No eligible graph edges in this window. The ordinary grid is still usable.
      remainingNodes = Math.max(0, config.routingSearchMaxNodes - expandedNodes);
      if (remainingNodes === 0) {
        return { status: 'not_found', reason: 'node_limit', expandedNodes };
      }
    }

    const remainingMs = Math.max(0, Math.min(
      searchExpiresAt - performance.now(),
      deadline.remainingMs(),
    ));
    const legStartedAt = performance.now();
    const result = await findPath(surface, from, to, {
      signal: deadline.signal,
      timeoutMs: remainingMs,
      maxExpandedNodes: remainingNodes,
    });
    instrumentation?.phase('search', performance.now() - legStartedAt, {
      leg: index,
      expandedNodes: result.expandedNodes,
      ...(result.heapPushes !== undefined ? { heapPushes: result.heapPushes } : {}),
      ...(result.status === 'found' ? { totalCost: result.totalCost } : {}),
    });
    expandedNodes += result.expandedNodes;
    if (result.status === 'not_found') return { ...result, expandedNodes };
    totalCost += result.totalCost;
    for (const point of result.path) appendPositionedPoint(path, point);
  }
  return {
    status: 'found',
    path,
    totalCost,
    expandedNodes,
    protectedPoints,
    trustedPaths,
    startDistanceBound,
  };
}

function corridorBackboneLeg(
  surface: RoutingCostSurface,
  start: { point: GridPoint },
  end: { point: GridPoint },
  startAccess: HarbourAccess | null,
  endAccess: HarbourAccess | null,
  graph: PreparedRoutingGraph | null,
  vessel: RoutePlanRequest,
): CorridorBackboneLeg | undefined {
  if (!graph) return undefined;
  return {
    start: startAccess ? gridPointAt(surface, startAccess.waypoints.at(-1)!) : start.point,
    end: endAccess ? gridPointAt(surface, endAccess.waypoints.at(-1)!) : end.point,
    graph,
    vessel,
  };
}

function orderedRequiredPoints(
  path: readonly GridPoint[],
  candidates: readonly GridPoint[],
): GridPoint[] {
  const wanted = new Set(candidates.map((point) => `${point.x}:${point.y}`));
  const result: GridPoint[] = [];
  for (const point of path) {
    const key = `${point.x}:${point.y}`;
    if (!wanted.has(key)) continue;
    result.push({ ...point });
  }
  return result;
}

function uniquePositions(positions: Array<[number, number]>): [number, number][] {
  const seen = new Set<string>();
  return positions.filter((position) => {
    const key = `${position[0]}\0${position[1]}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function harbourAccessIssues(
  start: HarbourAccess | null,
  end: HarbourAccess | null,
): RoutePlanIssue[] {
  return [start && ['start', start] as const, end && ['end', end] as const]
    .filter((entry): entry is readonly ['start' | 'end', HarbourAccess] => Boolean(entry))
    .map(([endpoint, access]) => ({
      code: 'harbour_access_inferred',
      severity: 'warning' as const,
      sourceIds: [access.corridor.source],
      details: {
        endpoint,
        harbourName: access.harbour.name ?? access.harbour.id,
      },
    }));
}

type PreparedRouteCandidate =
  | {
      status: 'valid';
      coordinates: [number, number][];
      segments: RoutePlanSegment[];
      navigationPath: GridPoint[];
    }
  | { status: 'blocked'; reason: 'land' | 'known_shallow' | 'vector_obstacle'; position: [number, number] }
  | { status: 'invalid'; code: 'route_geometry_too_complex' | 'route_waypoint_limit' };

function prepareRouteCandidate(
  snapshot: RoutingSnapshot,
  surface: RoutingCostSurface,
  rawPath: readonly GridPoint[],
  requiredAnchors: readonly GridPoint[],
  start: SnappedRouteEndpoint,
  end: SnappedRouteEndpoint,
  startAccess: HarbourAccess | null,
  endAccess: HarbourAccess | null,
  deadline: PlanningDeadline,
  exactBackbone: readonly PositionedGridPoint[] = [],
  trustedBackbones: ReadonlyArray<readonly PositionedGridPoint[]> = [],
): PreparedRouteCandidate {
  // Võreotsing "murrab" trassi kulupiiridel nagu valguskiir (nt TSS-i raja
  // ette tekib V-kujuline jõnks, et rada järsema nurga alt ületada). Väike
  // absoluutne kuluvaru laseb sellised lühikesed murded sirgeks tõmmata;
  // riskiklass ega põhjused halveneda ei tohi ja tulemus revalideeritakse.
  let geometryPath = simplifyPath(surface, rawPath, {
    maxCostRatio: 1.05,
    maxCostIncrease: SIMPLIFY_COST_SLACK,
    preserveRisk: true,
    requiredPoints: requiredAnchors,
    checkpoint: deadline.checkpoint,
  });
  deadline.checkpoint();
  if (geometryPath.length > MAX_GEOMETRY_POINTS) {
    geometryPath = simplifyPath(surface, rawPath, {
      maxCostRatio: 2,
      preserveRisk: true,
      requiredPoints: requiredAnchors,
      checkpoint: deadline.checkpoint,
    });
    deadline.checkpoint();
  }
  if (geometryPath.length > MAX_GEOMETRY_POINTS) {
    return { status: 'invalid', code: 'route_geometry_too_complex' };
  }

  // GeoJSON LineString vajab vähemalt kaht punkti ka siis, kui mõlemad otsad
  // kleebitakse samasse lahtrisse.
  if (geometryPath.length === 1) geometryPath = [geometryPath[0]!, geometryPath[0]!];

  const exactBackbonePositions = exactBackbone.flatMap((point) =>
    point.position ? [point.position] : []);
  const positionedGeometryPath = composeExactRouteGeometry(
    surface,
    geometryPath,
    exactBackbonePositions,
    start,
    end,
    startAccess,
    endAccess,
  );
  if (positionedGeometryPath.length > MAX_GEOMETRY_POINTS) {
    return { status: 'invalid', code: 'route_geometry_too_complex' };
  }

  // Täpne kaardijoon ja ohutuskontroll säilitavad kõik lähtevektori punktid.
  // Navigeerimis- ja ilmapunktides liidame ainult lühikesed järjestikused
  // vektorid, mille kursimuutus on väike. Need punktid jäävad geometry sees
  // virtuaalselt alles; päris pöörded, sadamakanal ja graafikatkestuste servad
  // on eraldi kohustuslikud ankrud.
  const navigationAnchors = navigationAnchorPositions(
    exactBackbonePositions,
    trustedBackbones,
    startAccess,
    endAccess,
  );
  let positionedNavigationPath = positionedGeometryPath;
  for (const profile of NAVIGATION_SIMPLIFY_PROFILES) {
    positionedNavigationPath = simplifyNavigationPath(
      surface,
      positionedGeometryPath,
      navigationAnchors,
      profile,
    );
    if (positionedNavigationPath.length <= MAX_NAVIGATION_WAYPOINTS) break;
  }
  if (positionedNavigationPath.length === 1) {
    positionedNavigationPath = [positionedNavigationPath[0]!, positionedNavigationPath[0]!];
  }
  if (positionedNavigationPath.length > MAX_NAVIGATION_WAYPOINTS) {
    return { status: 'invalid', code: 'route_waypoint_limit' };
  }

  const described = describeRouteGeometry(surface, positionedGeometryPath, deadline.checkpoint);
  deadline.checkpoint();
  if (described.coordinates.length > MAX_GEOMETRY_POINTS
    || described.segments.length > MAX_GEOMETRY_POINTS) {
    return { status: 'invalid', code: 'route_geometry_too_complex' };
  }
  const fineValidation = fineRevalidateSegments(
    snapshot,
    surface,
    described.segments,
    deadline.checkpoint,
    trustedBackbones,
  );
  deadline.checkpoint();
  if (fineValidation.status === 'blocked') return fineValidation;
  return {
    status: 'valid',
    coordinates: described.coordinates,
    segments: fineValidation.segments,
    navigationPath: positionedNavigationPath,
  };
}

function navigationAnchorPositions(
  exactBackbonePositions: readonly Position[],
  trustedBackbones: ReadonlyArray<readonly PositionedGridPoint[]>,
  startAccess: HarbourAccess | null,
  endAccess: HarbourAccess | null,
): Position[] {
  const anchors: Position[] = [
    ...(startAccess?.waypoints ?? []),
    ...(endAccess?.waypoints ?? []),
  ];
  if (exactBackbonePositions.length > 0) {
    anchors.push(exactBackbonePositions[0]!, exactBackbonePositions.at(-1)!);
  }
  for (let index = 1; index < trustedBackbones.length; index++) {
    const previous = trustedBackbones[index - 1]!.at(-1)?.position;
    const current = trustedBackbones[index]![0]?.position;
    if (!previous || !current) continue;
    if (distanceMetres(
      { lon: previous[0], lat: previous[1] },
      { lon: current[0], lat: current[1] },
    ) <= BACKBONE_CONTINUITY_TOLERANCE_M) continue;
    anchors.push(previous, current);
  }
  return uniquePositions(anchors);
}

function simplifyNavigationPath(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
  requiredPositions: readonly Position[],
  profile: NavigationSimplificationProfile,
): PositionedGridPoint[] {
  if (path.length <= 2) return path.map((point) => ({ ...point }));
  const requiredIndexes = new Set<number>([0, path.length - 1]);
  for (const [index, point] of path.entries()) {
    const position = navigationPointPosition(surface, point);
    if (requiredPositions.some((required) => distanceMetres(
      { lon: position[0], lat: position[1] },
      { lon: required[0], lat: required[1] },
    ) <= 1)) requiredIndexes.add(index);
  }

  const indexes = [...requiredIndexes].sort((a, b) => a - b);
  const result: PositionedGridPoint[] = [];
  for (let index = 1; index < indexes.length; index++) {
    const from = indexes[index - 1]!;
    const to = indexes[index]!;
    for (const point of simplifyNavigationSection(surface, path.slice(from, to + 1), profile)) {
      appendPositionedPoint(result, point);
    }
  }
  return result;
}

type NavigationSimplificationProfile = typeof NAVIGATION_SIMPLIFY_PROFILES[number];

function simplifyNavigationSection(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
  profile: NavigationSimplificationProfile,
): PositionedGridPoint[] {
  if (path.length <= 2) return path.map((point) => ({ ...point }));
  let simplified = removeRepeatedNavigationLoops(surface, path);
  // Esimesel ringil kaovad lähtevektori kõige tihedamad punktid. Järgmine
  // ring hindab juba nende ühendamisel tekkinud pikemaid vektoreid; nii
  // arvestame kurvi kumulatiivset suunamuutust, mitte ainult iga imeväikese
  // lõigu kohalikku nurka.
  for (let pass = 0; pass < 8; pass++) {
    const next = simplifyNavigationPass(surface, simplified, profile);
    if (next.length === simplified.length) return next;
    simplified = next;
    if (simplified.length <= 2) break;
  }
  return simplified;
}

function removeRepeatedNavigationLoops(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
): PositionedGridPoint[] {
  const result: PositionedGridPoint[] = [];
  const indexes = new Map<string, number>();
  for (const point of path) {
    const position = navigationPointPosition(surface, point);
    const key = `${position[0].toFixed(7)}:${position[1].toFixed(7)}`;
    const repeatedAt = indexes.get(key);
    if (repeatedAt !== undefined) {
      for (let index = result.length - 1; index > repeatedAt; index--) {
        const removed = navigationPointPosition(surface, result[index]!);
        indexes.delete(`${removed[0].toFixed(7)}:${removed[1].toFixed(7)}`);
      }
      result.length = repeatedAt + 1;
      continue;
    }
    indexes.set(key, result.length);
    result.push({ ...point });
  }
  return result;
}

function simplifyNavigationPass(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
  profile: NavigationSimplificationProfile,
): PositionedGridPoint[] {
  if (path.length <= 2) return path.map((point) => ({ ...point }));
  const result: PositionedGridPoint[] = [{ ...path[0]! }];
  for (let index = 1; index < path.length - 1; index++) {
    const anchor = navigationPointPosition(surface, result.at(-1)!);
    const previous = navigationPointPosition(surface, path[index - 1]!);
    const current = navigationPointPosition(surface, path[index]!);
    const next = navigationPointPosition(surface, path[index + 1]!);
    const anchorDistanceM = distanceMetres(
      { lon: anchor[0], lat: anchor[1] },
      { lon: current[0], lat: current[1] },
    );
    if (anchorDistanceM <= 0.01) continue;

    const outgoingCourse = bearingDegrees(
      { lon: current[0], lat: current[1] },
      { lon: next[0], lat: next[1] },
    );
    const accumulatedTurnDeg = courseDifferenceDegrees(
      bearingDegrees(
        { lon: anchor[0], lat: anchor[1] },
        { lon: current[0], lat: current[1] },
      ),
      outgoingCourse,
    );
    const localTurnDeg = courseDifferenceDegrees(
      bearingDegrees(
        { lon: previous[0], lat: previous[1] },
        { lon: current[0], lat: current[1] },
      ),
      outgoingCourse,
    );
    // Graafi ristmik ja allikaobjekti piir võivad tekitada tehnilise sõlme ka
    // täiesti sirgele lõigule. See sõlm jääb geometry/topoloogia sisse, kuid
    // alla 2° kohalik suunamuutus ei ole navigatsiooni- ega ilmapunkt.
    const isLocallyStraight = localTurnDeg <= STRAIGHT_NAVIGATION_TURN_DEG;
    const followsSameCourse = accumulatedTurnDeg <= profile.smoothTurnDeg
      && localTurnDeg <= profile.denseTurnDeg;
    const isDenseSmoothCurve = anchorDistanceM <= profile.denseDistanceM
      && accumulatedTurnDeg <= profile.denseTurnDeg
      && localTurnDeg <= profile.denseTurnDeg;
    if (isLocallyStraight || followsSameCourse || isDenseSmoothCurve) continue;
    result.push({ ...path[index]! });
  }
  result.push({ ...path.at(-1)! });
  return result;
}

function courseDifferenceDegrees(a: number, b: number): number {
  const difference = Math.abs(a - b) % 360;
  return Math.min(difference, 360 - difference);
}

function navigationPointPosition(
  surface: RoutingCostSurface,
  point: PositionedGridPoint,
): Position {
  return point.position ?? surface.toPosition(point);
}

/**
 * Koostab täpse väljundgeomeetria ühe kindla prioriteediga: võrerada, algsed
 * graafipöörded, sadamakanal ja lõpuks lahendatud otspunktid. Viimane aste on
 * vajalik, kui graafi terminal ning kasutaja sadamapunkt jagavad sama võrerakku.
 */
function composeExactRouteGeometry(
  surface: RoutingCostSurface,
  path: readonly GridPoint[],
  exactBackbonePositions: readonly Position[],
  start: SnappedRouteEndpoint,
  end: SnappedRouteEndpoint,
  startAccess: HarbourAccess | null,
  endAccess: HarbourAccess | null,
): PositionedGridPoint[] {
  let positioned: PositionedGridPoint[] = path.map((point) => ({ ...point }));

  if (exactBackbonePositions.length > 0) {
    positioned = overlayExactPositions(surface, positioned, exactBackbonePositions, 0);
  }

  if (startAccess) {
    const startPositions = harbourPositionsFromStart(startAccess, start.position);
    positioned = surface.trustPublishedRoutes && exactHarbourPathTraversable(surface, startPositions)
      ? replaceWithExactPath(surface, positioned, startPositions, 0)
      : overlayExactPositions(surface, positioned, startPositions, 0);
  }

  if (endAccess) {
    const endPositions = harbourPositionsToEnd(endAccess, end.position);
    const outerPoint = gridPointAt(surface, endPositions[0]!);
    const outerIndex = findLastGridPointIndex(positioned, outerPoint);
    if (outerIndex < 0) throw new Error('End harbour outer anchor is missing from the path');
    positioned = surface.trustPublishedRoutes && exactHarbourPathTraversable(surface, endPositions)
      ? replaceWithExactPath(surface, positioned, endPositions, outerIndex)
      : overlayExactPositions(surface, positioned, endPositions, outerIndex);
  }

  if (positioned.length > 0) {
    positioned[0] = { ...positioned[0]!, position: [...start.position] };
    positioned[positioned.length - 1] = {
      ...positioned.at(-1)!, position: [...end.position],
    };
  }

  return positioned;
}

/**
 * Tuletatud sadamakanal sisaldab ka sünteetilist ühendust sadamapunktist
 * väravani. See asendab võreraja täpse joonega ainult juhul, kui kogu joon on
 * päriselt läbitav; muidu säilitame A* leitud kohaliku detuuri ja kinnitame
 * sellele üksnes kanali täpsed ankrud.
 */
function exactHarbourPathTraversable(
  surface: RoutingCostSurface,
  positions: readonly Position[],
): boolean {
  for (let index = 1; index < positions.length; index++) {
    const from = positions[index - 1]!;
    const to = positions[index]!;
    if (surface.positionTransitionAllowed?.(from, to) === false) return false;
    const fromGrid = surface.toGrid({ lon: from[0], lat: from[1] });
    const toGrid = surface.toGrid({ lon: to[0], lat: to[1] });
    const steps = Math.max(1, Math.ceil(Math.max(
      Math.abs(toGrid.x - fromGrid.x),
      Math.abs(toGrid.y - fromGrid.y),
    ) * 4));
    for (let step = 0; step <= steps; step++) {
      const ratio = step / steps;
      const x = Math.max(0, Math.min(surface.width - 1, Math.round(
        fromGrid.x + (toGrid.x - fromGrid.x) * ratio,
      )));
      const y = Math.max(0, Math.min(surface.height - 1, Math.round(
        fromGrid.y + (toGrid.y - fromGrid.y) * ratio,
      )));
      if (surface.cellAt(x, y).blocked) return false;
    }
  }
  return true;
}

/**
 * Asendab sadamakanali esimese ja viimase ankru vahelise võreraja täpse
 * keskjoonega. Võre jääb otsingu ja ühenduvuse jaoks, kuid selle rakukeskmed
 * ei tohi tekitada avaldatud väljundisse sadamavektoril puuduvaid jõnkse.
 */
function replaceWithExactPath(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
  positions: readonly Position[],
  minimumIndex: number,
): PositionedGridPoint[] {
  const groups = exactPositionGroups(surface, positions);
  if (groups.length === 0) return path.map((point) => ({ ...point }));

  const matchedIndexes: number[] = [];
  let searchFrom = minimumIndex;
  for (const group of groups) {
    let found = -1;
    for (let index = searchFrom; index < path.length; index++) {
      if (sameGridPoint(path[index]!, group.point)) {
        found = index;
        break;
      }
    }
    if (found < 0) throw new Error('Harbour geometry anchor is missing from the path');
    matchedIndexes.push(found);
    searchFrom = found + 1;
  }

  const result = path.slice(0, matchedIndexes[0]).map((point) => ({ ...point }));
  for (const group of groups) {
    for (const position of group.positions) {
      appendPositionedPoint(result, { ...group.point, position: [...position] });
    }
  }
  for (const point of path.slice(matchedIndexes.at(-1)! + 1)) {
    appendPositionedPoint(result, point);
  }
  return result;
}

function overlayExactPositions(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
  positions: readonly [number, number][],
  minimumIndex: number,
): PositionedGridPoint[] {
  const groups = exactPositionGroups(surface, positions);

  const result: PositionedGridPoint[] = [];
  let cursor = 0;
  let searchFrom = minimumIndex;
  for (const group of groups) {
    let found = -1;
    for (let index = searchFrom; index < path.length; index++) {
      if (sameGridPoint(path[index]!, group.point)) {
        found = index;
        break;
      }
    }
    if (found < 0) throw new Error('Harbour geometry anchor is missing from the path');
    result.push(...path.slice(cursor, found));
    result.push(...group.positions.map((position) => ({ ...group.point, position })));
    cursor = found + 1;
    searchFrom = cursor;
  }
  result.push(...path.slice(cursor));
  return result;
}

function exactPositionGroups(
  surface: RoutingCostSurface,
  positions: readonly Position[],
): Array<{ point: GridPoint; positions: Position[] }> {
  const groups: Array<{ point: GridPoint; positions: Position[] }> = [];
  for (const position of positions) {
    const point = gridPointAt(surface, position);
    const last = groups.at(-1);
    if (last && sameGridPoint(last.point, point)) last.positions.push(position);
    else groups.push({ point, positions: [position] });
  }
  return groups;
}

function harbourPositionsFromStart(
  access: HarbourAccess,
  snapped: [number, number],
): [number, number][] {
  const index = nearestPositionIndex(access.waypoints, snapped);
  return [[snapped[0], snapped[1]], ...access.waypoints.slice(index + 1)];
}

function harbourPositionsToEnd(
  access: HarbourAccess,
  snapped: [number, number],
): [number, number][] {
  const index = nearestPositionIndex(access.waypoints, snapped);
  return [...access.waypoints.slice(index + 1).reverse(), [snapped[0], snapped[1]]];
}

function nearestPositionIndex(
  positions: readonly [number, number][],
  requested: [number, number],
): number {
  let nearestIndex = 0;
  let nearestDistanceM = Number.POSITIVE_INFINITY;
  for (const [index, position] of positions.entries()) {
    const distanceM = distanceMetres(
      { lon: requested[0], lat: requested[1] },
      { lon: position[0], lat: position[1] },
    );
    if (distanceM < nearestDistanceM) {
      nearestDistanceM = distanceM;
      nearestIndex = index;
    }
  }
  return nearestIndex;
}

function findLastGridPointIndex(
  path: readonly GridPoint[],
  target: GridPoint,
): number {
  for (let index = path.length - 1; index >= 0; index--) {
    if (sameGridPoint(path[index]!, target)) return index;
  }
  return -1;
}

function gridPointAt(surface: RoutingCostSurface, position: [number, number]): GridPoint {
  const coordinate = surface.toGrid({ lon: position[0], lat: position[1] });
  return {
    x: Math.max(0, Math.min(surface.width - 1, Math.round(coordinate.x))),
    y: Math.max(0, Math.min(surface.height - 1, Math.round(coordinate.y))),
  };
}

function sameGridPoint(a: GridPoint, b: GridPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

const FINE_BLOCKED_CELL: RoutingCell = Object.freeze({
  blocked: true,
  costMultiplier: 1,
  risk: 'caution',
  reasons: Object.freeze(['hazard']),
});

function withFineBlockedCells(
  surface: RoutingCostSurface,
  blockedIndexes: ReadonlySet<number>,
): RoutingCostSurface {
  const isBlocked = (x: number, y: number): boolean => blockedIndexes.has(y * surface.width + x);
  return {
    ...surface,
    cellAt(x, y): RoutingCell {
      return isBlocked(x, y) ? FINE_BLOCKED_CELL : surface.cellAt(x, y);
    },
    detailsAt(x, y): RoutingCellDetails {
      const details = surface.detailsAt(x, y);
      if (!isBlocked(x, y)) return details;
      return {
        ...details,
        blocked: true,
        reasons: [...new Set([...details.reasons, 'hazard' as const])],
      };
    },
  };
}

function navigationWaypoints(
  surface: RoutingCostSurface,
  path: readonly PositionedGridPoint[],
): RouteWaypoint[] {
  return path.map((point, index) => {
    const [lon, lat] = point.position ?? surface.toPosition(point);
    return navigationWaypoint(lon, lat, index, path.length);
  });
}

function navigationWaypoint(lon: number, lat: number, index: number, count: number): RouteWaypoint {
  return {
    id: `auto-${index + 1}`, lat, lon,
    ...(index === 0 ? { name: 'A' } : index === count - 1 ? { name: 'B' } : {}),
  };
}

function snapshotSources(snapshot: RoutingSnapshot): RoutePlanSource[] {
  return [
    snapshot.depth.source,
    snapshot.water.source,
    ...snapshot.vectors.sources
      .filter((source) => source.status !== 'outside_coverage')
      .map(routePlanSource),
  ];
}

function routePlanSource(source: RoutingSourceMeta): RoutePlanSource {
  return {
    id: source.id,
    fetchedAt: source.fetchedAt,
    ageSeconds: source.ageSeconds,
    stale: source.stale,
    coverage: source.coverage,
    ...(source.error ? { error: source.error } : {}),
  };
}

function sourceIssues(sources: readonly RoutePlanSource[]): RoutePlanIssue[] {
  return sources.flatMap((source) => {
    if (source.coverage === 'missing') {
      return [{ code: 'source_unavailable', severity: 'warning' as const, sourceIds: [source.id] }];
    }
    if (source.coverage === 'partial') {
      return [{ code: 'source_partial', severity: 'warning' as const, sourceIds: [source.id] }];
    }
    if (source.stale) {
      return [{ code: 'source_stale', severity: 'warning' as const, sourceIds: [source.id] }];
    }
    return [];
  });
}

function endpointIssues(startDistanceM: number, endDistanceM: number): RoutePlanIssue[] {
  const issues: RoutePlanIssue[] = [];
  if (startDistanceM > 1) {
    issues.push({
      code: 'start_snapped',
      severity: startDistanceM > 50 ? 'warning' : 'info',
      details: { distanceM: Math.round(startDistanceM) },
    });
  }
  if (endDistanceM > 1) {
    issues.push({
      code: 'end_snapped',
      severity: endDistanceM > 50 ? 'warning' : 'info',
      details: { distanceM: Math.round(endDistanceM) },
    });
  }
  return issues;
}

function routeStatus(issues: RoutePlanIssue[], segments: RoutePlanSegment[]): RoutePlan['status'] {
  return segments.some(segment => segment.assessment !== 'clear') || issues.some(issue => issue.severity !== 'info')
    ? 'advisory' : 'route';
}

function segmentIssues(segments: readonly RoutePlanSegment[]): RoutePlanIssue[] {
  const counts = new Map<string, number>();
  for (const segment of segments) {
    for (const reason of segment.reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].flatMap(([reason, affectedSegments]): RoutePlanIssue[] => {
    if (reason === 'official_corridor' || reason === 'recommended_route' || reason === 'traffic_lane') return [];
    return [{
      code: reason,
      severity: 'warning',
      details: { affectedSegments },
    }];
  });
}

function dedupeIssues(issues: RoutePlanIssue[]): RoutePlanIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.code}\0${[...(issue.sourceIds ?? [])].sort().join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function noRouteForSearchFailure(
  failure: PathSearchFailure,
  sources: RoutePlanSource[],
  extraIssues: RoutePlanIssue[] = [],
): RoutePlanResponse {
  const code = failure.reason === 'timeout'
    ? 'search_timeout'
    : failure.reason === 'node_limit' ? 'search_node_limit' : 'no_navigable_route';
  return {
    status: 'no_route',
    sources,
    issues: [
      { code, severity: 'critical', details: { expandedNodes: failure.expandedNodes } },
      ...extraIssues,
    ],
  };
}

function snapshotId(
  bbox: BBox,
  departureTime: string,
  sources: readonly RoutePlanSource[],
  vectors: RoutingVectorData,
  preparedGraph: PreparedRoutingGraph | null,
): string {
  const stableSources = sources.map(({ ageSeconds: _ageSeconds, ...source }) => source);
  const featureIds = [
    ...vectors.hazards.map((feature) => `hazard:${feature.id}`),
    ...vectors.corridors.map((feature) => `corridor:${feature.id}`),
    ...vectors.restrictions.map((feature) => `restriction:${feature.id}`),
    ...vectors.warnings.map((feature) => `warning:${feature.id}`),
    ...vectors.surveyAreas.map((feature) => `survey:${feature.id}`),
    ...(vectors.harbours ?? []).map((feature) => `harbour:${feature.id}`),
  ].sort();
  return createHash('sha256')
    .update(JSON.stringify({
      bbox,
      departureTime: new Date(departureTime).toISOString(),
      sources: stableSources,
      featureIds,
      routingGraph: preparedGraph
        ? { version: preparedGraph.version, builtAt: preparedGraph.builtAt }
        : null,
    }))
    .digest('hex')
    .slice(0, 20);
}

interface PlanningDeadline {
  signal: AbortSignal;
  checkpoint(): void;
  remainingMs(): number;
  waitFor<T>(promise: Promise<T>): Promise<T>;
  dispose(): void;
}

function planningDeadline(parent: AbortSignal | undefined, timeoutMs: number): PlanningDeadline {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('Routing plan timeout must be a finite non-negative number');
  }
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const abortWith = (reason: Error): void => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const abortFromParent = (): void => abortWith(abortError());
  if (parent?.aborted) abortFromParent();
  else parent?.addEventListener('abort', abortFromParent, { once: true });
  const timer = setTimeout(() => abortWith(new RoutingPlanTimeoutError()), timeoutMs);
  timer.unref();

  const abortedReason = (): Error => controller.signal.reason instanceof Error
    ? controller.signal.reason
    : abortError();
  const checkpoint = (): void => {
    if (!controller.signal.aborted && performance.now() >= expiresAt) {
      abortWith(new RoutingPlanTimeoutError());
    }
    if (controller.signal.aborted) throw abortedReason();
  };

  return {
    signal: controller.signal,
    checkpoint,
    remainingMs() {
      checkpoint();
      return Math.max(0, expiresAt - performance.now());
    },
    waitFor<T>(promise: Promise<T>): Promise<T> {
      checkpoint();
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(abortedReason());
        controller.signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (value) => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error: unknown) => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
    },
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abortFromParent);
    },
  };
}

function abortError(): Error {
  const error = new Error('Marsruudi arvutamine katkestati');
  error.name = 'AbortError';
  return error;
}
