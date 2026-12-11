/**
 * Pure grid-routing types. Geographic data adapters deliberately live outside
 * this module: a caller only has to expose its rasterised data through
 * `RoutingGrid`.
 */

export type RouteRisk = 'clear' | 'caution' | 'unknown';

export interface GridCoordinate {
  readonly x: number;
  readonly y: number;
}

export interface GridPoint extends GridCoordinate {
  readonly x: number;
  readonly y: number;
}

export interface RoutingCell {
  /** A hard constraint: land, insufficient depth, a buffered obstacle, etc. */
  readonly blocked: boolean;
  /** Positive traversal cost relative to ordinary safe water. Ignored if blocked. */
  readonly costMultiplier: number;
  readonly risk: RouteRisk;
  readonly reasons?: readonly string[];
}

export interface RoutingGrid {
  readonly width: number;
  readonly height: number;
  /**
   * Optional proven lower bound for every traversable cell multiplier. Supplying
   * it enables an admissible A* heuristic. If omitted, search uses a zero
   * heuristic (Dijkstra), which is slower but remains optimal.
   */
  readonly minimumCostMultiplier?: number;
  cellAt(x: number, y: number): RoutingCell;
  /** Fractional grid coordinate of an exact graph vertex or overridden endpoint. */
  traceCoordinate?(point: GridPoint): GridCoordinate;
  /** Täpne servapiirang, mida jämeda lahtri blokeerimine paisutaks liiga suureks. */
  transitionAllowed?(from: GridPoint, to: GridPoint): boolean;
  /**
   * Lubab täpselt avaldatud keskjoonel läbida diagonaalselt võreraku nurka.
   * Otspunktide läbitavust ja `transitionAllowed` piiranguid kontrollitakse
   * sellest hoolimata; erand puudutab ainult kahte külgnevat kõrvalrakku.
   */
  diagonalCornerTransitionAllowed?(from: GridPoint, to: GridPoint): boolean;
  /** Liikumissuunast sõltuv lisakordaja, näiteks ühesuunalisel liiklusrajal. */
  transitionCostMultiplier?(from: GridPoint, to: GridPoint): number;
  /** Directional cost and risks at a cell crossed by a longer segment. */
  transitionDetails?(from: GridCoordinate, to: GridCoordinate, at: GridCoordinate): {
    costMultiplier: number; risk: RouteRisk; reasons: readonly string[];
  };
}

export const ROUTING_COST_MULTIPLIERS = Object.freeze({
  // 0,7: märgitud tee järgimine tasub kuni ~43% pikema tee korral. 0,8
  // (kuni +25%) oli liiga nõrk — pikal marsruudil läks trass väylä kõrvalt
  // lahtisele veele ega järginud soovituslikke teid peaaegu üldse.
  preferred: 0.7,
  clear: 1,
  lowClearance: 5,
  unknown: 25,
  warning: 50,
});

export type SearchFailureReason = 'no_route' | 'aborted' | 'timeout' | 'node_limit';

export interface PathSearchSuccess {
  readonly status: 'found';
  readonly path: readonly GridPoint[];
  /** Cost in grid-cell units, including cell multipliers. */
  readonly totalCost: number;
  readonly expandedNodes: number;
  /** Heap insertions during the search; a cheap probe for benchmarks. */
  readonly heapPushes?: number;
}

export interface PathSearchFailure {
  readonly status: 'not_found';
  readonly reason: SearchFailureReason;
  readonly expandedNodes: number;
  readonly heapPushes?: number;
}

export type PathSearchResult = PathSearchSuccess | PathSearchFailure;

export interface PathSearchOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxExpandedNodes?: number;
  /** A proven lower bound; overrides `grid.minimumCostMultiplier`. */
  readonly minimumCostMultiplier?: number;
  /** Number of expanded nodes between event-loop yields; 0 disables yielding. */
  readonly yieldEvery?: number;
  /** Injectable for tests and non-Node schedulers. */
  readonly yieldControl?: () => Promise<void>;
  /** Monotonic clock in milliseconds; injectable for deterministic tests. */
  readonly clock?: () => number;
}

export interface HierarchicalSearchOptions extends PathSearchOptions {
  /** Width/height of one coarse cell in fine-grid cells. */
  readonly coarseFactor?: number;
  /** Initial fine-search corridor around the coarse path, in coarse cells. */
  readonly corridorPadding?: number;
  /** Number of one-cell corridor expansions before an optional full search. */
  readonly corridorExpansionSteps?: number;
  readonly fallbackToFullGrid?: boolean;
}

export interface EndpointSnapOptions {
  readonly maxDistanceCells: number;
  /** Optional additional eligibility check for otherwise traversable cells. */
  readonly allowed?: (point: GridPoint) => boolean;
}

export interface SnappedEndpoint {
  readonly requested: GridCoordinate;
  readonly point: GridPoint;
  readonly distanceCells: number;
  readonly shifted: boolean;
}

export interface PathValidation {
  readonly valid: boolean;
  readonly totalCost: number;
  readonly cells: readonly GridPoint[];
  readonly blockedAt?: GridPoint;
}

export interface SimplifyPathOptions {
  /** Maximum multiplicative cost increase allowed for a shortcut. Defaults to 1. */
  readonly maxCostRatio?: number;
  /**
   * Absolute cost allowance (in grid-cell units) on top of the ratio. Lets
   * string pulling iron out short "refraction" jinks that grid search creates
   * at cost-region boundaries, without permitting large-scale detour changes.
   * Defaults to 0.
   */
  readonly maxCostIncrease?: number;
  /** Do not introduce a worse risk class than the original sub-path. Defaults true. */
  readonly preserveRisk?: boolean;
  /** Path points that string pulling must retain, in route order. */
  readonly requiredPoints?: readonly GridPoint[];
  /** Optional cancellation/deadline checkpoint for potentially quadratic work. */
  readonly checkpoint?: () => void;
}

export interface GridRiskSegment {
  readonly risk: RouteRisk;
  readonly reasons: readonly string[];
  readonly from: GridPoint;
  readonly to: GridPoint;
  readonly startCellIndex: number;
  readonly endCellIndex: number;
  readonly cellCount: number;
}
