import {
  DEFAULT_SPEED_LIMIT,
  MAX_LANES,
  MAX_PHASE_SECONDS,
  MAX_QUALITY,
  MAX_SPEED_LIMIT,
  MIN_JUNCTION_ANGLE,
  MIN_LANES,
  MIN_PHASE_SECONDS,
  MIN_QUALITY,
  MIN_ROAD_LENGTH,
  MIN_SPEED_LIMIT,
} from './constants';
import {
  type Vec2,
  angleDiff,
  angleOf,
  clamp,
  dist,
  projectOnSegment,
  segmentDistance,
  segmentIntersection,
  shareAxis,
  sub,
} from './math';

/** How right of way is decided at a junction. */
export type JunctionControl = 'priority' | 'signals' | 'roundabout';

/** Fixed-time signals follow their plan; adaptive ones extend or cut greens according to demand. */
export type SignalMode = 'fixed' | 'adaptive';

export interface NodeData {
  id: number;
  x: number;
  y: number;
  control: JunctionControl;
  /** Green time of each signal phase, in seconds. Missing entries use the city default. */
  greens: number[];
  signalMode?: SignalMode;
  /**
   * Offset of a coordinated fixed-time plan, seconds. When set, the signal runs on the city clock
   * (part of a green wave) instead of its own timer.
   */
  offset?: number;
}

export interface RoadData {
  id: number;
  /** Start node. A one-way road is driven from `a` to `b`. */
  a: number;
  /** End node. */
  b: number;
  oneWay: boolean;
  /** Lanes in each direction of travel. */
  lanes: number;
  /** km/h */
  speedLimit: number;
  /** 0.05 (wrecked) .. 1 (perfect). */
  quality: number;
  name: string;
  /** The rightmost lane of each direction is reserved for buses (needs two or more lanes). */
  busLane?: boolean;
}

export type RoadProps = Pick<RoadData, 'oneWay' | 'lanes' | 'speedLimit' | 'quality' | 'name' | 'busLane'>;

/**
 * A bus stop. It is stored as a place in the world rather than a road id, so splitting or moving
 * roads does not lose it: the geometry finds the nearest suitable lane every time it is rebuilt.
 */
export interface BusStop {
  id: number;
  x: number;
  y: number;
  /** Direction of travel of the buses serving it. */
  heading: number;
  name: string;
}

export interface BusLine {
  id: number;
  name: string;
  color: string;
  /** Stop ids in the order served; the line is a loop back to the first stop. */
  stops: number[];
  /** Number of buses running on the line. */
  buses: number;
}

export interface TransitJSON {
  stops: BusStop[];
  lines: BusLine[];
}

export interface NetworkJSON {
  nodes: NodeData[];
  roads: RoadData[];
  transit?: TransitJSON;
}

export const LINE_COLORS = ['#e5484d', '#2f80ed', '#f2994a', '#27ae60', '#9b51e0', '#00a3bf', '#d6409f', '#8d6e63'];

/** Where a road being drawn starts or ends. */
export type Endpoint =
  | { kind: 'node'; nodeId: number }
  | { kind: 'road'; roadId: number; point: Vec2 }
  | { kind: 'free'; point: Vec2 };

export type BuildError = 'tooShort' | 'tooClose' | 'sharpAngle' | 'overlap' | 'exists' | 'sameRoad';

type Stop = { t: number; point: Vec2; endpoint: Endpoint };

export interface RoadPlan {
  ok: boolean;
  error?: BuildError;
  start: Vec2;
  end: Vec2;
  stops: Stop[];
}

const NODE_ON_LINE_TOLERANCE = 1.0;

/**
 * The road network: junctions (nodes) and the straight roads between them.
 *
 * The network holds only what a person edits. Everything derived from it — lane geometry, turn
 * paths, conflicts, signal phases — is computed by {@link buildGeometry} and rebuilt whenever
 * {@link Network.geometryRevision} changes.
 */
export class Network {
  readonly nodes = new Map<number, NodeData>();
  readonly roads = new Map<number, RoadData>();
  readonly stops = new Map<number, BusStop>();
  readonly lines = new Map<number, BusLine>();
  private readonly adjacency = new Map<number, Set<number>>();
  private nextId = 1;

  /** Bumped on every change (used for saving and redrawing). */
  revision = 0;
  /** Bumped only on changes that affect lane geometry. */
  geometryRevision = 0;

  // ---------------------------------------------------------------- queries

  node(id: number): NodeData {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`Unknown node ${id}`);
    return n;
  }

  road(id: number): RoadData {
    const r = this.roads.get(id);
    if (!r) throw new Error(`Unknown road ${id}`);
    return r;
  }

  roadsAt(nodeId: number): RoadData[] {
    const ids = this.adjacency.get(nodeId);
    return ids ? [...ids].map((id) => this.road(id)) : [];
  }

  degree(nodeId: number): number {
    return this.adjacency.get(nodeId)?.size ?? 0;
  }

  pos(nodeId: number): Vec2 {
    const n = this.node(nodeId);
    return { x: n.x, y: n.y };
  }

  roadLength(road: RoadData): number {
    return dist(this.pos(road.a), this.pos(road.b));
  }

  /** Angle of the road leaving `nodeId`. */
  roadAngleFrom(road: RoadData, nodeId: number): number {
    const from = this.pos(nodeId);
    const to = this.pos(road.a === nodeId ? road.b : road.a);
    return angleOf(sub(to, from));
  }

  other(road: RoadData, nodeId: number): number {
    return road.a === nodeId ? road.b : road.a;
  }

  roadBetween(n1: number, n2: number): RoadData | undefined {
    for (const r of this.roadsAt(n1)) if (this.other(r, n1) === n2) return r;
    return undefined;
  }

  findNodeNear(p: Vec2, radius: number, exclude?: number): NodeData | undefined {
    let best: NodeData | undefined;
    let bestD = radius;
    for (const n of this.nodes.values()) {
      if (n.id === exclude) continue;
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d <= bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  }

  findRoadNear(p: Vec2, tolerance: number): { road: RoadData; point: Vec2; t: number; distance: number } | undefined {
    let best: { road: RoadData; point: Vec2; t: number; distance: number } | undefined;
    for (const r of this.roads.values()) {
      const proj = projectOnSegment(p, this.pos(r.a), this.pos(r.b));
      if (proj.distance <= tolerance && (!best || proj.distance < best.distance)) {
        best = { road: r, point: proj.point, t: proj.t, distance: proj.distance };
      }
    }
    return best;
  }

  bounds(): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
    if (this.nodes.size === 0) return undefined;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of this.nodes.values()) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x);
      maxY = Math.max(maxY, n.y);
    }
    return { minX, minY, maxX, maxY };
  }

  // ---------------------------------------------------------------- low level mutations

  private touch(geometry: boolean): void {
    this.revision++;
    if (geometry) this.geometryRevision++;
  }

  addNode(p: Vec2): NodeData {
    const node: NodeData = { id: this.nextId++, x: round3(p.x), y: round3(p.y), control: 'priority', greens: [] };
    this.nodes.set(node.id, node);
    this.adjacency.set(node.id, new Set());
    this.touch(true);
    return node;
  }

  addRoad(a: number, b: number, props: Partial<RoadProps> = {}): RoadData {
    if (a === b) throw new Error('A road needs two different end points');
    this.node(a);
    this.node(b);
    const road: RoadData = {
      id: this.nextId++,
      a,
      b,
      oneWay: props.oneWay ?? false,
      lanes: clamp(Math.round(props.lanes ?? 1), MIN_LANES, MAX_LANES),
      speedLimit: clamp(props.speedLimit ?? DEFAULT_SPEED_LIMIT, MIN_SPEED_LIMIT, MAX_SPEED_LIMIT),
      quality: clamp(props.quality ?? 1, MIN_QUALITY, MAX_QUALITY),
      name: props.name ?? '',
    };
    if (props.busLane) road.busLane = true;
    this.roads.set(road.id, road);
    this.adjacency.get(a)!.add(road.id);
    this.adjacency.get(b)!.add(road.id);
    this.touch(true);
    return road;
  }

  /** Removes a road. Junctions left without roads disappear too (unlike in the original, where they lingered). */
  removeRoad(id: number, heal = true): boolean {
    const road = this.roads.get(id);
    if (!road) return false;
    this.roads.delete(id);
    this.adjacency.get(road.a)?.delete(id);
    this.adjacency.get(road.b)?.delete(id);
    for (const n of [road.a, road.b]) {
      if (this.degree(n) === 0) this.deleteNodeRecord(n);
      else if (heal) this.healNode(n);
    }
    this.touch(true);
    return true;
  }

  removeNode(id: number): boolean {
    if (!this.nodes.has(id)) return false;
    const neighbours = new Set<number>();
    for (const r of this.roadsAt(id)) {
      neighbours.add(this.other(r, id));
      this.removeRoad(r.id, false);
    }
    this.deleteNodeRecord(id);
    for (const n of neighbours) if (this.nodes.has(n)) this.healNode(n);
    this.touch(true);
    return true;
  }

  private deleteNodeRecord(id: number): void {
    this.nodes.delete(id);
    this.adjacency.delete(id);
  }

  /**
   * Merges a junction that only joins two collinear, identical roads back into a single road. This
   * undoes the leftovers of splitting a road and deleting the branch afterwards.
   */
  healNode(id: number): boolean {
    const node = this.nodes.get(id);
    if (!node || node.control !== 'priority' || this.degree(id) !== 2) return false;
    const [r1, r2] = this.roadsAt(id);
    const a1 = this.roadAngleFrom(r1, id);
    const a2 = this.roadAngleFrom(r2, id);
    if (Math.abs(Math.abs(angleDiff(a1, a2)) - Math.PI) > (2 * Math.PI) / 180) return false;
    if (r1.oneWay !== r2.oneWay || r1.lanes !== r2.lanes || r1.speedLimit !== r2.speedLimit || r1.name !== r2.name || Boolean(r1.busLane) !== Boolean(r2.busLane)) return false;
    // A one-way chain must keep flowing in one direction through the node.
    if (r1.oneWay && !((r1.b === id && r2.a === id) || (r2.b === id && r1.a === id))) return false;
    const first = r1.b === id ? r1 : r2;
    const second = first === r1 ? r2 : r1;
    const start = first.a === id ? first.b : first.a;
    const end = second.a === id ? second.b : second.a;
    if (start === end || this.roadBetween(start, end)) return false;
    const quality = Math.min(r1.quality, r2.quality);
    // Drop the two halves without the usual clean-up: their far ends must survive even when the
    // halves were their only roads.
    for (const r of [r1, r2]) {
      this.roads.delete(r.id);
      this.adjacency.get(r.a)?.delete(r.id);
      this.adjacency.get(r.b)?.delete(r.id);
    }
    this.deleteNodeRecord(id);
    this.addRoad(start, end, { ...first, quality });
    return true;
  }

  /** Splits a road at the point closest to `p` and returns the new junction. */
  splitRoad(roadId: number, p: Vec2): NodeData {
    const road = this.road(roadId);
    const a = this.pos(road.a);
    const b = this.pos(road.b);
    const proj = projectOnSegment(p, a, b);
    const node = this.addNode(proj.point);
    const props: RoadProps = { oneWay: road.oneWay, lanes: road.lanes, speedLimit: road.speedLimit, quality: road.quality, name: road.name, busLane: road.busLane };
    this.roads.delete(road.id);
    this.adjacency.get(road.a)!.delete(road.id);
    this.adjacency.get(road.b)!.delete(road.id);
    this.addRoad(road.a, node.id, props);
    this.addRoad(node.id, road.b, props);
    return node;
  }

  // ---------------------------------------------------------------- editing API

  updateRoad(id: number, patch: Partial<RoadProps>): void {
    const road = this.road(id);
    const geometry =
      (patch.lanes !== undefined && patch.lanes !== road.lanes) ||
      (patch.oneWay !== undefined && patch.oneWay !== road.oneWay) ||
      (patch.busLane !== undefined && Boolean(patch.busLane) !== Boolean(road.busLane));
    if (patch.lanes !== undefined) road.lanes = clamp(Math.round(patch.lanes), MIN_LANES, MAX_LANES);
    if (patch.oneWay !== undefined) road.oneWay = patch.oneWay;
    if (patch.speedLimit !== undefined) road.speedLimit = clamp(patch.speedLimit, MIN_SPEED_LIMIT, MAX_SPEED_LIMIT);
    if (patch.quality !== undefined) road.quality = clamp(patch.quality, MIN_QUALITY, MAX_QUALITY);
    if (patch.name !== undefined) road.name = patch.name.slice(0, 40);
    if (patch.busLane !== undefined) road.busLane = patch.busLane || undefined;
    this.touch(geometry);
  }

  /** Swaps the direction of a road (matters for one-way roads). */
  reverseRoad(id: number): void {
    const road = this.road(id);
    [road.a, road.b] = [road.b, road.a];
    this.touch(true);
  }

  setControl(nodeId: number, control: JunctionControl): void {
    const node = this.node(nodeId);
    if (node.control === control) return;
    node.control = control;
    this.touch(true);
  }

  setPhaseGreen(nodeId: number, phase: number, seconds: number): void {
    const node = this.node(nodeId);
    node.greens[phase] = clamp(seconds, MIN_PHASE_SECONDS, MAX_PHASE_SECONDS);
    this.touch(false);
  }

  setSignalMode(nodeId: number, mode: SignalMode): void {
    const node = this.node(nodeId);
    node.signalMode = mode === 'adaptive' ? 'adaptive' : undefined;
    if (mode === 'adaptive') node.offset = undefined;
    this.touch(false);
  }

  /** Sets (or clears, with undefined) the green-wave offset of a signal. */
  setOffset(nodeId: number, offset: number | undefined): void {
    const node = this.node(nodeId);
    node.offset = offset === undefined || !Number.isFinite(offset) ? undefined : Math.round(offset * 10) / 10;
    this.touch(false);
  }

  // ---------------------------------------------------------------- public transport

  addStop(p: Vec2, heading: number, name = ''): BusStop {
    const stop: BusStop = { id: this.nextId++, x: round3(p.x), y: round3(p.y), heading, name: name.slice(0, 40) };
    this.stops.set(stop.id, stop);
    this.touch(false);
    return stop;
  }

  removeStop(id: number): void {
    if (!this.stops.delete(id)) return;
    for (const line of [...this.lines.values()]) {
      line.stops = line.stops.filter((s) => s !== id);
      if (line.stops.length < 2) this.lines.delete(line.id);
    }
    this.touch(false);
  }

  renameStop(id: number, name: string): void {
    const stop = this.stops.get(id);
    if (!stop) return;
    stop.name = name.slice(0, 40);
    this.touch(false);
  }

  addLine(stops: number[], buses = 2): BusLine | undefined {
    const valid = stops.filter((s) => this.stops.has(s));
    if (valid.length < 2) return undefined;
    const n = this.lines.size;
    const line: BusLine = { id: this.nextId++, name: String(n + 1), color: LINE_COLORS[n % LINE_COLORS.length], stops: valid, buses: clamp(Math.round(buses), 0, 20) };
    this.lines.set(line.id, line);
    this.touch(false);
    return line;
  }

  updateLine(id: number, patch: Partial<Pick<BusLine, 'name' | 'color' | 'buses'>>): void {
    const line = this.lines.get(id);
    if (!line) return;
    if (patch.name !== undefined) line.name = patch.name.slice(0, 20);
    if (patch.color !== undefined) line.color = patch.color;
    if (patch.buses !== undefined) line.buses = clamp(Math.round(patch.buses), 0, 20);
    this.touch(false);
  }

  removeLine(id: number): void {
    if (this.lines.delete(id)) this.touch(false);
  }

  /** Changes the quality of a road without counting it as an edit. */
  setQualitySilently(road: RoadData, quality: number): void {
    road.quality = clamp(quality, MIN_QUALITY, MAX_QUALITY);
  }

  /** Checks whether a junction may be moved to `p` without breaking the network rules. */
  canMoveNode(id: number, p: Vec2): boolean {
    const node = this.node(id);
    const other = this.findNodeNear(p, MIN_ROAD_LENGTH, id);
    if (other) return false;
    const incident = this.roadsAt(id);
    const incidentIds = new Set(incident.map((r) => r.id));
    for (const r of incident) {
      const o = this.pos(this.other(r, id));
      if (dist(o, p) < MIN_ROAD_LENGTH) return false;
      for (const s of this.roads.values()) {
        if (incidentIds.has(s.id)) continue;
        const sa = this.pos(s.a);
        const sb = this.pos(s.b);
        const shared = s.a === this.other(r, id) || s.b === this.other(r, id);
        if (!shared && segmentIntersection(p, o, sa, sb)) return false;
        if (shared) {
          // Sharing the far end: only the angle there matters.
          const far = this.other(r, id);
          const aNew = angleOf(sub(p, o));
          const aOld = this.roadAngleFrom(s, far);
          if (Math.abs(angleDiff(aNew, aOld)) < MIN_JUNCTION_ANGLE) return false;
        } else if (segmentDistance(p, o, sa, sb) < 2) {
          return false;
        }
      }
      for (const n of this.nodes.values()) {
        if (n.id === id || n.id === r.a || n.id === r.b) continue;
        if (projectOnSegment({ x: n.x, y: n.y }, p, o).distance < 3) return false;
      }
    }
    // Angles between the roads meeting at the moved node.
    const angles = incident.map((r) => angleOf(sub(this.pos(this.other(r, id)), p)));
    for (let i = 0; i < angles.length; i++)
      for (let j = i + 1; j < angles.length; j++) if (Math.abs(angleDiff(angles[i], angles[j])) < MIN_JUNCTION_ANGLE) return false;
    void node;
    return true;
  }

  moveNode(id: number, p: Vec2): boolean {
    if (!this.canMoveNode(id, p)) return false;
    const node = this.node(id);
    node.x = round3(p.x);
    node.y = round3(p.y);
    this.touch(true);
    return true;
  }

  // ---------------------------------------------------------------- building roads

  endpointPosition(e: Endpoint): Vec2 {
    if (e.kind === 'node') return this.pos(e.nodeId);
    if (e.kind === 'road') {
      const r = this.road(e.roadId);
      return projectOnSegment(e.point, this.pos(r.a), this.pos(r.b)).point;
    }
    return e.point;
  }

  /**
   * Plans a straight road between two endpoints. Wherever the new road crosses an existing road a
   * junction is created, and wherever it passes over an existing junction it connects to it, so
   * roads never cross without a junction (in the original the editor simply refused).
   */
  planRoad(start: Endpoint, end: Endpoint): RoadPlan {
    const P = this.endpointPosition(start);
    const Q = this.endpointPosition(end);
    const plan: RoadPlan = { ok: false, start: P, end: Q, stops: [] };
    const total = dist(P, Q);
    if (total < MIN_ROAD_LENGTH) return { ...plan, error: 'tooShort' };
    if (start.kind === 'road' && end.kind === 'road' && start.roadId === end.roadId) return { ...plan, error: 'sameRoad' };
    if (start.kind === 'node' && end.kind === 'node' && start.nodeId === end.nodeId) return { ...plan, error: 'tooShort' };

    const stops: Stop[] = [
      { t: 0, point: P, endpoint: start },
      { t: 1, point: Q, endpoint: end },
    ];
    const heading = angleOf(sub(Q, P));
    const eps = 1e-6;
    const endpointNodes = new Set<number>();
    if (start.kind === 'node') endpointNodes.add(start.nodeId);
    if (end.kind === 'node') endpointNodes.add(end.nodeId);
    const endpointRoads = new Set<number>();
    if (start.kind === 'road') endpointRoads.add(start.roadId);
    if (end.kind === 'road') endpointRoads.add(end.roadId);

    // Existing junctions the new road passes over.
    for (const n of this.nodes.values()) {
      if (endpointNodes.has(n.id)) continue;
      const proj = projectOnSegment({ x: n.x, y: n.y }, P, Q);
      if (proj.distance <= NODE_ON_LINE_TOLERANCE && proj.t > eps && proj.t < 1 - eps) {
        stops.push({ t: proj.t, point: { x: n.x, y: n.y }, endpoint: { kind: 'node', nodeId: n.id } });
      } else if (proj.distance < 4 && proj.t > eps && proj.t < 1 - eps) {
        return { ...plan, error: 'tooClose' };
      }
    }

    for (const r of this.roads.values()) {
      const a = this.pos(r.a);
      const b = this.pos(r.b);
      const roadAngle = angleOf(sub(b, a));
      const hit = segmentIntersection(P, Q, a, b);
      // Nearly parallel and close: the new road would run along this one.
      if (shareAxis(heading, roadAngle, MIN_JUNCTION_ANGLE) && segmentDistance(P, Q, a, b) < 3) {
        const onLine = (p: Vec2) => {
          const proj = projectOnSegment(p, P, Q);
          return proj.distance <= NODE_ON_LINE_TOLERANCE;
        };
        // Lying exactly on our path: it is reused as one of the pieces.
        if (onLine(a) && onLine(b)) continue;
        const crossesInside = hit && hit.t > eps && hit.t < 1 - eps && hit.u > 0.01 && hit.u < 0.99;
        if (crossesInside) return { ...plan, error: 'sharpAngle' };
        if (this.overlapsAlong(P, Q, a, b)) return { ...plan, error: 'overlap' };
        continue;
      }
      if (endpointRoads.has(r.id)) continue;
      if (!hit) continue;
      if (hit.t <= eps || hit.t >= 1 - eps) continue; // at our own endpoints
      const along = hit.u * this.roadLength(r);
      if (along < 0.5 || along > this.roadLength(r) - 0.5) continue; // passes through a node: handled above
      stops.push({ t: hit.t, point: hit.point, endpoint: { kind: 'road', roadId: r.id, point: hit.point } });
    }

    stops.sort((x, y) => x.t - y.t);
    // Deduplicate stops that resolved to the same node.
    const unique: Stop[] = [];
    for (const s of stops) {
      const prev = unique[unique.length - 1];
      if (prev && prev.endpoint.kind === 'node' && s.endpoint.kind === 'node' && prev.endpoint.nodeId === s.endpoint.nodeId) continue;
      unique.push(s);
    }

    for (let i = 1; i < unique.length; i++) {
      if ((unique[i].t - unique[i - 1].t) * total < MIN_ROAD_LENGTH) return { ...plan, stops: unique, error: unique.length > 2 ? 'tooClose' : 'tooShort' };
    }

    // Validate each stop: room on split roads and junction angles.
    for (const s of unique) {
      const e = s.endpoint;
      if (e.kind === 'road') {
        const r = this.road(e.roadId);
        const a = this.pos(r.a);
        const along = dist(a, s.point);
        const len = this.roadLength(r);
        if (along < MIN_ROAD_LENGTH || len - along < MIN_ROAD_LENGTH) return { ...plan, stops: unique, error: 'tooClose' };
        const ra = this.roadAngleFrom(r, r.a);
        if (shareAxis(ra, heading, MIN_JUNCTION_ANGLE)) return { ...plan, stops: unique, error: 'sharpAngle' };
      } else if (e.kind === 'node') {
        for (const r of this.roadsAt(e.nodeId)) {
          const ra = this.roadAngleFrom(r, e.nodeId);
          const outgoing = s.t < 1 ? heading : heading + Math.PI;
          const incoming = s.t > 0 ? heading + Math.PI : heading;
          const other = this.other(r, e.nodeId);
          const isSame = unique.some((u) => u.endpoint.kind === 'node' && u.endpoint.nodeId === other);
          if (isSame) continue; // an existing road along our own path is reused
          if ((s.t < 1 && Math.abs(angleDiff(ra, outgoing)) < MIN_JUNCTION_ANGLE) || (s.t > 0 && Math.abs(angleDiff(ra, incoming)) < MIN_JUNCTION_ANGLE)) {
            return { ...plan, stops: unique, error: 'sharpAngle' };
          }
        }
      }
    }

    // All pieces already exist?
    let anyNew = false;
    for (let i = 1; i < unique.length; i++) {
      const p = unique[i - 1].endpoint;
      const q = unique[i].endpoint;
      if (!(p.kind === 'node' && q.kind === 'node' && this.roadBetween(p.nodeId, q.nodeId))) anyNew = true;
    }
    if (!anyNew) return { ...plan, stops: unique, error: 'exists' };

    return { ok: true, start: P, end: Q, stops: unique };
  }

  private overlapsAlong(P: Vec2, Q: Vec2, a: Vec2, b: Vec2): boolean {
    // Parallel segments that share an end point overlap only when one continues over the other.
    const pa = projectOnSegment(a, P, Q);
    const pb = projectOnSegment(b, P, Q);
    const qa = projectOnSegment(P, a, b);
    const qb = projectOnSegment(Q, a, b);
    const inner = (x: { t: number; distance: number }) => x.distance < 3 && x.t > 0.01 && x.t < 0.99;
    return inner(pa) || inner(pb) || inner(qa) || inner(qb);
  }

  /** Executes a plan produced by {@link planRoad}. Returns the junction at the far end. */
  applyRoad(plan: RoadPlan, props: Partial<RoadProps>): { endNode: number; roads: number[] } {
    if (!plan.ok) throw new Error(`Cannot build road: ${plan.error}`);
    const nodeIds: number[] = [];
    for (const s of plan.stops) nodeIds.push(this.resolveEndpoint(s.endpoint, s.point));
    const created: number[] = [];
    for (let i = 1; i < nodeIds.length; i++) {
      if (nodeIds[i] === nodeIds[i - 1] || this.roadBetween(nodeIds[i - 1], nodeIds[i])) continue;
      created.push(this.addRoad(nodeIds[i - 1], nodeIds[i], props).id);
    }
    return { endNode: nodeIds[nodeIds.length - 1], roads: created };
  }

  private resolveEndpoint(e: Endpoint, point: Vec2): number {
    if (e.kind === 'node') return e.nodeId;
    if (e.kind === 'free') {
      const existing = this.findNodeNear(point, 0.01);
      return existing ? existing.id : this.addNode(point).id;
    }
    // The road may have been replaced by an earlier split in this very operation: find the piece
    // that now contains the point.
    const road = this.roads.get(e.roadId) ?? this.findRoadNear(point, 0.5)?.road;
    if (!road) return this.addNode(point).id;
    return this.splitRoad(road.id, point).id;
  }

  // ---------------------------------------------------------------- persistence

  clear(): void {
    this.nodes.clear();
    this.roads.clear();
    this.adjacency.clear();
    this.stops.clear();
    this.lines.clear();
    this.touch(true);
  }

  toJSON(): NetworkJSON {
    const json: NetworkJSON = {
      nodes: [...this.nodes.values()].map((n) => ({ ...n, greens: [...n.greens] })),
      roads: [...this.roads.values()].map((r) => ({ ...r })),
    };
    if (this.stops.size) {
      json.transit = {
        stops: [...this.stops.values()].map((s) => ({ ...s })),
        lines: [...this.lines.values()].map((l) => ({ ...l, stops: [...l.stops] })),
      };
    }
    return json;
  }

  load(data: NetworkJSON): void {
    this.clear();
    let maxId = 0;
    for (const n of data.nodes ?? []) {
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
      const node: NodeData = {
        id: n.id,
        x: n.x,
        y: n.y,
        control: n.control === 'signals' || n.control === 'roundabout' ? n.control : 'priority',
        greens: Array.isArray(n.greens) ? n.greens.map((g) => clamp(Number(g) || 20, MIN_PHASE_SECONDS, MAX_PHASE_SECONDS)) : [],
      };
      if (n.signalMode === 'adaptive') node.signalMode = 'adaptive';
      if (typeof n.offset === 'number' && Number.isFinite(n.offset)) node.offset = n.offset;
      this.nodes.set(node.id, node);
      this.adjacency.set(node.id, new Set());
      maxId = Math.max(maxId, node.id);
    }
    for (const r of data.roads ?? []) {
      if (!this.nodes.has(r.a) || !this.nodes.has(r.b) || r.a === r.b) continue;
      const road: RoadData = {
        id: r.id,
        a: r.a,
        b: r.b,
        oneWay: Boolean(r.oneWay),
        lanes: clamp(Math.round(r.lanes || 1), MIN_LANES, MAX_LANES),
        speedLimit: clamp(r.speedLimit || DEFAULT_SPEED_LIMIT, MIN_SPEED_LIMIT, MAX_SPEED_LIMIT),
        quality: clamp(r.quality ?? 1, MIN_QUALITY, MAX_QUALITY),
        name: typeof r.name === 'string' ? r.name : '',
      };
      if (r.busLane) road.busLane = true;
      this.roads.set(road.id, road);
      this.adjacency.get(road.a)!.add(road.id);
      this.adjacency.get(road.b)!.add(road.id);
      maxId = Math.max(maxId, road.id);
    }
    for (const n of [...this.nodes.keys()]) if (this.degree(n) === 0) this.deleteNodeRecord(n);
    for (const s of data.transit?.stops ?? []) {
      if (!Number.isFinite(s.x) || !Number.isFinite(s.y) || !Number.isFinite(s.heading)) continue;
      this.stops.set(s.id, { id: s.id, x: s.x, y: s.y, heading: s.heading, name: typeof s.name === 'string' ? s.name.slice(0, 40) : '' });
      maxId = Math.max(maxId, s.id);
    }
    for (const l of data.transit?.lines ?? []) {
      const stops = Array.isArray(l.stops) ? l.stops.filter((id) => this.stops.has(id)) : [];
      if (stops.length < 2) continue;
      this.lines.set(l.id, {
        id: l.id,
        name: typeof l.name === 'string' ? l.name.slice(0, 20) : String(this.lines.size + 1),
        color: typeof l.color === 'string' && /^#[0-9a-f]{6}$/i.test(l.color) ? l.color : LINE_COLORS[this.lines.size % LINE_COLORS.length],
        stops,
        buses: clamp(Math.round(Number(l.buses) || 0), 0, 20),
      });
      maxId = Math.max(maxId, l.id);
    }
    this.nextId = maxId + 1;
    this.touch(true);
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
