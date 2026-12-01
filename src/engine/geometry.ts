import { LANE_WIDTH, MIN_JUNCTION_ANGLE, PHASE_AXIS_TOLERANCE, SIDEWALK_WIDTH, STRAIGHT_TOLERANCE, kphToMps } from './constants';
import {
  type Vec2,
  Polyline,
  add,
  angleDiff,
  angleOf,
  bezierPolyline,
  clamp,
  dist,
  fromAngle,
  normalizeAngle,
  rightNormal,
  scale,
  segmentDistance,
  shareAxis,
  sub,
} from './math';
import type { Network, NodeData, RoadData } from './network';
import type { Vehicle } from './vehicle';

/** Turn performed by a movement through a junction. */
export type Turn = 'S' | 'L' | 'R' | 'U';

/** Direction of travel along a road: 0 = from `a` to `b`, 1 = from `b` to `a`. */
export type Dir = 0 | 1;

export interface Lane {
  readonly id: number;
  readonly road: RoadData;
  readonly dir: Dir;
  /** 0 is the rightmost lane in the direction of travel (as in the original project). */
  readonly index: number;
  readonly count: number;
  readonly from: number;
  readonly to: number;
  readonly start: Vec2;
  readonly end: Vec2;
  readonly heading: number;
  readonly length: number;
  /** Lateral offset of the lane centre from the road axis, to the right of the travel direction. */
  readonly offset: number;
  /** Movements available at the end of the lane. */
  readonly out: Connector[];
  approach: Approach | null;
  /** A bus lane: only buses and emergency vehicles, and others about to turn right. */
  readonly reserved: boolean;
  /** Vehicles on the lane, kept sorted by position (ascending). */
  vehicles: Vehicle[];
}

/** How a movement through a roundabout uses the circular carriageway. */
export interface RingPart {
  /** Distance along the connector where the circular part starts and ends. */
  readonly start: number;
  readonly end: number;
  /** Angle (from the centre) where the vehicle joins the ring; it then circulates with falling angle. */
  readonly enter: number;
  /** Angle where it leaves the ring. */
  readonly leave: number;
  readonly radius: number;
}

export interface Roundabout {
  readonly centre: Vec2;
  /** Radius of the centre line of the circulating lane. */
  readonly radius: number;
  /** Radius of the central island. */
  readonly island: number;
  /** Outer edge of the carriageway. */
  readonly outer: number;
}

export interface Connector {
  readonly id: number;
  readonly node: number;
  readonly from: Lane;
  readonly to: Lane;
  readonly turn: Turn;
  readonly path: Polyline;
  readonly length: number;
  /** Comfortable speed through the turn, m/s. */
  readonly speed: number;
  readonly conflicts: Set<Connector>;
  /** Set on movements through a roundabout. */
  readonly ring?: RingPart;
  vehicles: Vehicle[];
}

export interface Approach {
  readonly id: number;
  readonly node: number;
  readonly road: RoadData;
  readonly dir: Dir;
  readonly lanes: Lane[];
  /** Heading of vehicles arriving through this approach. */
  readonly heading: number;
  phase: number;
  readonly stopLine: [Vec2, Vec2];
}

export interface RoadEnd {
  readonly road: RoadData;
  /** Direction pointing away from the junction. */
  readonly angle: number;
  readonly setback: number;
  readonly halfWidth: number;
  /** Corners of the asphalt where the road meets the junction (left/right seen from the junction). */
  readonly left: Vec2;
  readonly right: Vec2;
}

export interface Junction {
  readonly node: NodeData;
  readonly position: Vec2;
  readonly degree: number;
  readonly deadEnd: boolean;
  /** Whether pedestrian crossings are painted (real junctions, not mere bends). */
  readonly crossings: boolean;
  readonly radius: number;
  readonly ends: RoadEnd[];
  readonly approaches: Approach[];
  readonly connectors: Connector[];
  /** Approaches grouped into signal phases. */
  readonly phases: Approach[][];
  readonly roundabout: Roundabout | null;
}

export interface RoadGeom {
  readonly road: RoadData;
  readonly setbackA: number;
  readonly setbackB: number;
  /** Road axis, trimmed to where it meets the junctions. */
  readonly pA: Vec2;
  readonly pB: Vec2;
  readonly angle: number;
  readonly length: number;
  readonly halfWidth: number;
  readonly forward: Lane[];
  readonly backward: Lane[];
}

export interface Geometry {
  readonly revision: number;
  readonly roads: Map<number, RoadGeom>;
  readonly junctions: Map<number, Junction>;
  readonly lanes: Lane[];
  readonly connectors: Connector[];
}

export const roadHalfWidth = (road: RoadData): number => (road.oneWay ? road.lanes : road.lanes * 2) * LANE_WIDTH * 0.5;

/** Lateral offset of lane `index` (0 = rightmost) from the road axis, measured to the right. */
export function laneOffset(road: RoadData, index: number): number {
  return road.oneWay ? (road.lanes / 2 - index - 0.5) * LANE_WIDTH : (road.lanes - index - 0.5) * LANE_WIDTH;
}

export function lanePoint(lane: Lane, s: number): Vec2 {
  const t = lane.length < 1e-9 ? 0 : s / lane.length;
  return { x: lane.start.x + (lane.end.x - lane.start.x) * t, y: lane.start.y + (lane.end.y - lane.start.y) * t };
}

/** Radius of the turning circle at a dead end. */
export const deadEndRadius = (road: RoadData): number => Math.max(roadHalfWidth(road) + 2.5, 7);

const CURB = 1.5;
const CROSSWALK_ZONE = 4.5;
/** Distance from the zebra centre line to the edge of the crossing zone at the lane end. */
export const ZEBRA_SETBACK = 2.4;

/** Whether a junction is built as a roundabout (it needs three or more roads). */
export const isRoundabout = (net: Network, node: NodeData): boolean => node.control === 'roundabout' && net.degree(node.id) >= 3;

/** Size of the circulating carriageway of a roundabout. */
function roundaboutSize(rs: RoadData[]): { radius: number; island: number; outer: number } {
  const widest = Math.max(...rs.map(roadHalfWidth));
  const radius = clamp(widest * 1.4 + 7, 11, 20);
  return { radius, island: radius - LANE_WIDTH / 2 - 0.4, outer: radius + LANE_WIDTH / 2 + 0.6 };
}
/** Builds every derived structure the simulation and the renderer need. */
export function buildGeometry(net: Network): Geometry {
  const roads = new Map<number, RoadGeom>();
  const junctions = new Map<number, Junction>();
  const lanes: Lane[] = [];
  const connectors: Connector[] = [];

  // ------------------------------------------------------------ set-backs
  const setbacks = new Map<string, number>(); // `${roadId}:${nodeId}`
  for (const node of net.nodes.values()) {
    const rs = net.roadsAt(node.id);
    if (rs.length === 1) {
      setbacks.set(`${rs[0].id}:${node.id}`, deadEndRadius(rs[0]) * 0.8);
      continue;
    }
    const full = isFullJunction(net, node, rs);
    const ring = isRoundabout(net, node) ? roundaboutSize(rs) : null;
    const entries = rs
      .map((r) => ({ r, angle: net.roadAngleFrom(r, node.id), hw: roadHalfWidth(r) }))
      .sort((x, y) => x.angle - y.angle);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      let need = 0;
      for (const j of [i - 1, i + 1]) {
        const o = entries[(j + entries.length) % entries.length];
        if (o === e) continue;
        const alpha = Math.max(Math.abs(angleDiff(e.angle, o.angle)), MIN_JUNCTION_ANGLE);
        if (alpha >= Math.PI - 1e-3) continue;
        // Distance along this road where its edge meets the edge of the neighbouring road.
        const d = (o.hw + SIDEWALK_WIDTH * 0.5 + e.hw * Math.cos(alpha)) / Math.sin(alpha);
        need = Math.max(need, d);
      }
      if (ring) {
        // The mouth of the road must clear the circulating carriageway, with room to flare in.
        const clear = Math.sqrt(Math.max(0, ring.outer * ring.outer - e.hw * e.hw)) + 5;
        need = Math.max(need, clear);
      }
      setbacks.set(`${e.r.id}:${node.id}`, need + (full ? CROSSWALK_ZONE : CURB));
    }
  }

  // ------------------------------------------------------------ roads and lanes
  let laneId = 0;
  for (const road of net.roads.values()) {
    const a = net.pos(road.a);
    const b = net.pos(road.b);
    const len = dist(a, b);
    const angle = angleOf(sub(b, a));
    let sa = setbacks.get(`${road.id}:${road.a}`) ?? 0;
    let sb = setbacks.get(`${road.id}:${road.b}`) ?? 0;
    const maxTotal = Math.max(len - 3, 1);
    if (sa + sb > maxTotal) {
      const k = maxTotal / (sa + sb);
      sa *= k;
      sb *= k;
    }
    const dir = fromAngle(angle);
    const pA = add(a, scale(dir, sa));
    const pB = sub(b, scale(dir, sb));
    const hw = roadHalfWidth(road);
    const forward: Lane[] = [];
    const backward: Lane[] = [];
    const makeLanes = (d: Dir, target: Lane[]) => {
      const heading = d === 0 ? angle : normalizeAngle(angle + Math.PI);
      const n = rightNormal(heading);
      const from = d === 0 ? pA : pB;
      const to = d === 0 ? pB : pA;
      for (let i = 0; i < road.lanes; i++) {
        const off = laneOffset(road, i);
        const lane: Lane = {
          id: laneId++,
          road,
          dir: d,
          index: i,
          count: road.lanes,
          from: d === 0 ? road.a : road.b,
          to: d === 0 ? road.b : road.a,
          start: add(from, scale(n, off)),
          end: add(to, scale(n, off)),
          heading,
          length: dist(from, to),
          offset: off,
          out: [],
          approach: null,
          reserved: Boolean(road.busLane) && road.lanes >= 2 && i === 0,
          vehicles: [],
        };
        target.push(lane);
        lanes.push(lane);
      }
    };
    makeLanes(0, forward);
    if (!road.oneWay) makeLanes(1, backward);
    roads.set(road.id, { road, setbackA: sa, setbackB: sb, pA, pB, angle, length: dist(pA, pB), halfWidth: hw, forward, backward });
  }

  // ------------------------------------------------------------ junctions
  let approachId = 0;
  let connectorId = 0;
  for (const node of net.nodes.values()) {
    const rs = net.roadsAt(node.id);
    const position = { x: node.x, y: node.y };
    const ends: RoadEnd[] = rs
      .map((r) => {
        const g = roads.get(r.id)!;
        const angle = net.roadAngleFrom(r, node.id);
        const setback = r.a === node.id ? g.setbackA : g.setbackB;
        const centre = add(position, fromAngle(angle, setback));
        const n = rightNormal(angle);
        return {
          road: r,
          angle,
          setback,
          halfWidth: g.halfWidth,
          left: sub(centre, scale(n, g.halfWidth)),
          right: add(centre, scale(n, g.halfWidth)),
        };
      })
      .sort((x, y) => x.angle - y.angle);

    // Approaches: every set of lanes arriving at this node.
    const approaches: Approach[] = [];
    const exits: Lane[][] = [];
    for (const r of rs) {
      const g = roads.get(r.id)!;
      const arriving = r.b === node.id ? g.forward : g.backward;
      const leaving = r.a === node.id ? g.forward : g.backward;
      if (arriving.length) {
        const heading = arriving[0].heading;
        const n = rightNormal(heading);
        const right = add(arriving[0].end, scale(n, LANE_WIDTH / 2));
        const left = sub(arriving[arriving.length - 1].end, scale(n, LANE_WIDTH / 2));
        const ap: Approach = {
          id: approachId++,
          node: node.id,
          road: r,
          dir: arriving[0].dir,
          lanes: arriving,
          heading,
          phase: 0,
          stopLine: [right, left],
        };
        for (const l of arriving) l.approach = ap;
        approaches.push(ap);
      }
      if (leaving.length) exits.push(leaving);
    }

    const deadEnd = rs.length === 1;
    const nodeConnectors: Connector[] = [];
    const ringSize = isRoundabout(net, node) ? roundaboutSize(rs) : null;
    const roundabout: Roundabout | null = ringSize ? { centre: position, ...ringSize } : null;
    if (roundabout) {
      // Every lane may leave by every exit, including going all the way round; the ring has one lane.
      for (const ap of approaches) {
        for (const lane of ap.lanes) {
          for (const exit of exits) {
            if (exit[0].road.id === ap.road.id && ap.road.oneWay) continue;
            const c = makeRingConnector(connectorId++, node.id, lane, exit[0], roundabout);
            lane.out.push(c);
            nodeConnectors.push(c);
            connectors.push(c);
          }
        }
      }
    }
    for (const ap of roundabout ? [] : approaches) {
      type Move = { turn: Turn; exit: Lane[] };
      const moves: Move[] = [];
      for (const exit of exits) {
        const isSame = exit[0].road.id === ap.road.id;
        if (isSame && ap.road.oneWay) continue;
        const turnAngle = angleDiff(ap.heading, exit[0].heading);
        const turn: Turn = isSame ? 'U' : Math.abs(turnAngle) <= STRAIGHT_TOLERANCE ? 'S' : turnAngle > 0 ? 'R' : 'L';
        moves.push({ turn, exit });
      }
      // U-turns only where there is nothing else to do: a dead end or a junction whose every exit is
      // the road the vehicle came from.
      const nonU = moves.filter((m) => m.turn !== 'U');
      const usable = nonU.length ? nonU : moves;
      const nIn = ap.lanes.length;
      for (const lane of ap.lanes) {
        const allowed = usable.filter((m) => laneAllows(lane.index, nIn, m.turn, usable));
        for (const m of allowed) {
          const nOut = m.exit.length;
          let target: number;
          if (m.turn === 'R') target = Math.min(lane.index, nOut - 1);
          else if (m.turn === 'L' || m.turn === 'U') target = clamp(nOut - (nIn - lane.index), 0, nOut - 1);
          else target = Math.min(lane.index, nOut - 1);
          const to = m.exit[target];
          const c = makeConnector(connectorId++, node.id, lane, to, m.turn, deadEnd ? deadEndRadius(ap.road) : 0);
          lane.out.push(c);
          nodeConnectors.push(c);
          connectors.push(c);
        }
      }
    }

    // Conflicts: two movements from different lanes whose paths meet or merge.
    for (let i = 0; i < nodeConnectors.length; i++) {
      for (let j = i + 1; j < nodeConnectors.length; j++) {
        const c1 = nodeConnectors[i];
        const c2 = nodeConnectors[j];
        if (c1.from === c2.from) continue;
        if (c1.to === c2.to || pathsConflict(c1.path, c2.path)) {
          c1.conflicts.add(c2);
          c2.conflicts.add(c1);
        }
      }
    }

    const phases = groupPhases(approaches);
    const full = isFullJunction(net, node, rs);
    junctions.set(node.id, {
      node,
      position,
      degree: rs.length,
      deadEnd,
      crossings: full,
      radius: deadEnd ? deadEndRadius(rs[0]) : Math.max(0, ...ends.map((e) => e.setback)),
      ends,
      approaches,
      connectors: nodeConnectors,
      phases,
      roundabout,
    });
  }

  return { revision: net.geometryRevision, roads, junctions, lanes, connectors };
}

function isFullJunction(net: Network, node: NodeData, rs: RoadData[]): boolean {
  if (rs.length >= 3 || node.control === 'signals') return true;
  if (rs.length < 2) return false;
  // A bend or a change of road type is not a junction worth a zebra crossing.
  const a1 = net.roadAngleFrom(rs[0], node.id);
  const a2 = net.roadAngleFrom(rs[1], node.id);
  return Math.abs(Math.abs(angleDiff(a1, a2)) - Math.PI) > (60 * Math.PI) / 180;
}

/**
 * Lane discipline, as in the original: the rightmost lane may also turn right, the leftmost lane may
 * also turn left (or make a U-turn), middle lanes go straight on and a single lane may do anything.
 * When a junction offers no straight-on movement, lanes that would otherwise have nothing to do
 * take the turn on their side, so no lane is ever a trap.
 */
function laneAllows(index: number, count: number, turn: Turn, moves: { turn: Turn }[]): boolean {
  if (count === 1) return true;
  const hasStraight = moves.some((m) => m.turn === 'S');
  const hasLeft = moves.some((m) => m.turn === 'L' || m.turn === 'U');
  const hasRight = moves.some((m) => m.turn === 'R');
  const rightmost = index === 0;
  const leftmost = index === count - 1;
  if (turn === 'S') return true;
  if (turn === 'R') return rightmost || (!hasStraight && (index < count / 2 || !hasLeft));
  // Left or U
  return leftmost || (!hasStraight && (index >= count / 2 || !hasRight));
}

function makeConnector(id: number, node: number, from: Lane, to: Lane, turn: Turn, deadEndR: number): Connector {
  const p0 = from.end;
  const p3 = to.start;
  const h0 = fromAngle(from.heading);
  const h1 = fromAngle(to.heading);
  let path: Polyline;
  if (turn === 'U') {
    const reach = Math.max(deadEndR * 1.5, dist(p0, p3) * 1.1, 6);
    path = bezierPolyline(p0, add(p0, scale(h0, reach)), sub(p3, scale(h1, reach)), p3, 24);
  } else {
    const d = dist(p0, p3);
    const k = turn === 'S' ? 0.35 : 0.5;
    path = bezierPolyline(p0, add(p0, scale(h0, d * k)), sub(p3, scale(h1, d * k)), p3, 20);
  }
  // Comfortable speed from the curvature of the turn: v = sqrt(a_lat * r).
  const deltaHeading = Math.abs(angleDiff(from.heading, to.heading)) || 1e-3;
  const radius = path.length / deltaHeading;
  const limit = kphToMps(Math.min(from.road.speedLimit, to.road.speedLimit));
  const speed = clamp(Math.sqrt(2.2 * radius), 3, limit);
  return { id, node, from, to, turn, path, length: path.length, speed, conflicts: new Set(), vehicles: [] };
}

/**
 * A movement through a roundabout: a curve from the lane end onto the ring, an arc around the
 * island (circulating clockwise in angle terms, which is anticlockwise on screen with Y pointing
 * down, as in right-hand traffic) and a curve off the ring onto the exit lane.
 */
function makeRingConnector(id: number, node: number, from: Lane, to: Lane, r: Roundabout): Connector {
  const C = r.centre;
  const R = r.radius;
  const armIn = angleOf(sub(from.end, C));
  const armOut = angleOf(sub(to.start, C));
  // Join the ring a little before the arm (in the direction of circulation) and leave it a little after.
  const spread = clamp((LANE_WIDTH * 1.6) / R, 0.32, 0.75);
  const enter = armIn - spread;
  const leave = armOut + spread;
  let sweep = normalizeAngle(enter - leave);
  if (sweep <= 0.15) sweep += Math.PI * 2;
  const onRing = (a: number) => ({ x: C.x + Math.cos(a) * R, y: C.y + Math.sin(a) * R });
  const tangent = (a: number) => ({ x: Math.sin(a), y: -Math.cos(a) });
  const E = onRing(enter);
  const X = onRing(leave);
  const p0 = from.end;
  const p3 = to.start;
  const dIn = dist(p0, E) * 0.55;
  const dOut = dist(X, p3) * 0.55;
  const entry = bezierPolyline(p0, add(p0, scale(fromAngle(from.heading), dIn)), sub(E, scale(tangent(enter), dIn)), E, 12);
  const steps = Math.max(6, Math.ceil(sweep / 0.12));
  const arc: Vec2[] = [];
  for (let k = 1; k < steps; k++) arc.push(onRing(enter - (sweep * k) / steps));
  const exit = bezierPolyline(X, add(X, scale(tangent(leave), dOut)), sub(p3, scale(fromAngle(to.heading), dOut)), p3, 12);
  const path = new Polyline([...entry.points, ...arc, ...exit.points]);
  const start = entry.length;
  const end = path.length - exit.length;
  const speed = clamp(Math.sqrt(2.2 * R), 3, kphToMps(Math.min(from.road.speedLimit, to.road.speedLimit)));
  const turnAngle = angleDiff(from.heading, to.heading);
  const turn: Turn = to.road.id === from.road.id ? 'U' : Math.abs(turnAngle) <= STRAIGHT_TOLERANCE ? 'S' : turnAngle > 0 ? 'R' : 'L';
  return {
    id,
    node,
    from,
    to,
    turn,
    path,
    length: path.length,
    speed,
    conflicts: new Set(),
    ring: { start, end, enter, leave: enter - sweep, radius: R },
    vehicles: [],
  };
}

/** Angle around the roundabout centre of a point at distance `s` along a ring connector's arc. */
export function ringAngle(c: Connector, s: number): number {
  const r = c.ring!;
  return r.enter - (clamp(s, r.start, r.end) - r.start) / r.radius;
}

function pathsConflict(p: Polyline, q: Polyline): boolean {
  const threshold = 2.0;
  const a = p.points;
  const b = q.points;
  // Cheap bounding box rejection first.
  const bb = (pts: Vec2[]) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const v of pts) {
      if (v.x < minX) minX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.x > maxX) maxX = v.x;
      if (v.y > maxY) maxY = v.y;
    }
    return { minX, minY, maxX, maxY };
  };
  const ba = bb(a);
  const bq = bb(b);
  if (ba.minX - threshold > bq.maxX || bq.minX - threshold > ba.maxX || ba.minY - threshold > bq.maxY || bq.minY - threshold > ba.maxY) return false;
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      if (segmentDistance(a[i - 1], a[i], b[j - 1], b[j]) < threshold) return true;
    }
  }
  return false;
}

/** Approaches sharing an axis (opposite directions of one street) get green together. */
function groupPhases(approaches: Approach[]): Approach[][] {
  const phases: Approach[][] = [];
  const sorted = [...approaches].sort((x, y) => x.heading - y.heading);
  for (const ap of sorted) {
    const group = phases.find((g) => shareAxis(g[0].heading, ap.heading, PHASE_AXIS_TOLERANCE));
    if (group) group.push(ap);
    else phases.push([ap]);
  }
  if (phases.length === 1 && approaches.length > 1) {
    phases.length = 0;
    for (const ap of sorted) phases.push([ap]);
  }
  phases.forEach((g, i) => g.forEach((ap) => (ap.phase = i)));
  return phases;
}

/** Distance from `p` to the nearest lane, used to map vehicles onto a rebuilt network. */
export function nearestLane(geometry: Geometry, p: Vec2, heading: number, maxDistance: number): { lane: Lane; s: number } | null {
  let best: { lane: Lane; s: number; d: number } | null = null;
  for (const lane of geometry.lanes) {
    if (Math.abs(angleDiff(lane.heading, heading)) > Math.PI / 6) continue;
    const dx = lane.end.x - lane.start.x;
    const dy = lane.end.y - lane.start.y;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) continue;
    const t = ((p.x - lane.start.x) * dx + (p.y - lane.start.y) * dy) / len2;
    if (t < -0.05 || t > 1.05) continue;
    const tc = clamp(t, 0, 1);
    const d = Math.hypot(lane.start.x + dx * tc - p.x, lane.start.y + dy * tc - p.y);
    if (d <= maxDistance && (!best || d < best.d)) best = { lane, s: tc * lane.length, d };
  }
  return best ? { lane: best.lane, s: best.s } : null;
}
