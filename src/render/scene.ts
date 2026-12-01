import { LANE_WIDTH, SIDEWALK_WIDTH } from '../engine/constants';
import { type Approach, type Geometry, type Junction, type Lane, type RoadGeom, laneOffset } from '../engine/geometry';
import { type Vec2, add, angleDiff, cross, fromAngle, normalizeAngle, rightNormal, scale, sub } from '../engine/math';
import { hash01 } from '../engine/random';

export interface SignalHead {
  approach: Approach;
  x: number;
  y: number;
  /** Heading of the traffic the head faces. */
  angle: number;
}

export interface Label {
  text: string;
  x: number;
  y: number;
  angle: number;
  length: number;
  roadId: number;
}

export interface Sign {
  x: number;
  y: number;
  roadId: number;
}

export interface Wear {
  roadId: number;
  x: number;
  y: number;
  angle: number;
  size: number;
  kind: 0 | 1 | 2;
  threshold: number;
}

export interface Lamp {
  x: number;
  y: number;
  /** Direction the lamp arm points (towards the road). */
  angle: number;
}

/** Everything about the map that only changes when the geometry changes, prepared for drawing. */
export interface StaticScene {
  revision: number;
  sidewalk: Path2D;
  asphalt: Path2D;
  curb: Path2D;
  roadShapes: Map<number, Path2D>;
  junctionShapes: Map<number, Path2D>;
  centreSolid: Path2D;
  centreDashed: Path2D;
  laneDashed: Path2D;
  edges: Path2D;
  stopLines: Path2D;
  zebras: Path2D;
  arrows: Path2D;
  oneWay: Path2D;
  signals: SignalHead[];
  labels: Label[];
  signs: Sign[];
  wear: Wear[];
  lamps: Lamp[];
  deadEndNoExit: Vec2[];
  /** Red surface of bus lanes, and where to paint "BUS". */
  busLanes: Path2D;
  busMarks: { x: number; y: number; angle: number }[];
  /** Central islands of roundabouts. */
  islands: { x: number; y: number; island: number; outer: number; radius: number }[];
  /** Give-way triangles at roundabout entries. */
  giveWay: Path2D;
}

const pt = (p: Path2D, v: Vec2, first: boolean) => (first ? p.moveTo(v.x, v.y) : p.lineTo(v.x, v.y));

function quad(path: Path2D, a: Vec2, b: Vec2, c: Vec2, d: Vec2): void {
  path.moveTo(a.x, a.y);
  path.lineTo(b.x, b.y);
  path.lineTo(c.x, c.y);
  path.lineTo(d.x, d.y);
  path.closePath();
}

function roadRect(g: RoadGeom, extra: number, path = new Path2D()): Path2D {
  const n = rightNormal(g.angle);
  const w = g.halfWidth + extra;
  quad(path, add(g.pA, scale(n, -w)), add(g.pB, scale(n, -w)), add(g.pB, scale(n, w)), add(g.pA, scale(n, w)));
  return path;
}

function lineIntersection(p: Vec2, d1: Vec2, q: Vec2, d2: Vec2): Vec2 | null {
  const den = cross(d1, d2);
  if (Math.abs(den) < 1e-6) return null;
  const t = cross(sub(q, p), d2) / den;
  return add(p, scale(d1, t));
}

/** Outline of a junction: the road mouths joined by rounded curbs. */
export function junctionOutline(j: Junction, margin: number, path = new Path2D()): Path2D {
  if (j.ends.length === 0) return path;
  if (j.deadEnd) {
    path.moveTo(j.position.x + j.radius + margin, j.position.y);
    path.arc(j.position.x, j.position.y, j.radius + margin, 0, Math.PI * 2);
    path.closePath();
    // Connect the turning circle to the road end.
    const e = j.ends[0];
    const dir = fromAngle(e.angle);
    const n = rightNormal(e.angle);
    const c = add(j.position, scale(dir, e.setback + 0.05));
    const w = e.halfWidth + margin;
    quad(path, add(j.position, scale(n, -w)), add(c, scale(n, -w)), add(c, scale(n, w)), add(j.position, scale(n, w)));
    return path;
  }
  const corners = j.ends.map((e) => {
    const dir = fromAngle(e.angle);
    const n = rightNormal(e.angle);
    const c = add(j.position, scale(dir, e.setback + 0.05));
    const w = e.halfWidth + margin;
    return { dir, left: add(c, scale(n, -w)), right: add(c, scale(n, w)), setback: e.setback };
  });
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    pt(path, a.left, i === 0);
    path.lineTo(a.right.x, a.right.y);
    const gap = Math.abs(angleDiff(Math.atan2(a.dir.y, a.dir.x), Math.atan2(b.dir.y, b.dir.x)));
    let ctrl = corners.length > 1 && gap < Math.PI * 0.97 ? lineIntersection(a.right, a.dir, b.left, b.dir) : null;
    const limit = Math.max(a.setback, b.setback) * 2 + 10;
    if (ctrl && (Math.hypot(ctrl.x - j.position.x, ctrl.y - j.position.y) > limit || Math.hypot(ctrl.x - a.right.x, ctrl.y - a.right.y) > limit)) ctrl = null;
    // Only round the corner when the curb turns inwards (towards the junction).
    if (ctrl) path.quadraticCurveTo(ctrl.x, ctrl.y, b.left.x, b.left.y);
    else path.lineTo(b.left.x, b.left.y);
  }
  path.closePath();
  if (j.roundabout) {
    // The circular carriageway, wound the same way as the outline so the two merge when filled.
    let area = 0;
    const pts = corners.flatMap((c) => [c.left, c.right]);
    for (let i = 0; i < pts.length; i++) area += cross(pts[i], pts[(i + 1) % pts.length]);
    const r = j.roundabout.outer + margin;
    const { x, y } = j.roundabout.centre;
    path.moveTo(x + r, y);
    path.arc(x, y, r, 0, Math.PI * 2, area < 0);
    path.closePath();
  }
  return path;
}

/** Road arrow glyph in local coordinates: +x is forward, +y is to the right; about 6 m long. */
function arrowGlyph(turns: Set<string>): Path2D {
  const p = new Path2D();
  const w = 0.2; // half width of a stroke
  const head = (tip: Vec2, angle: number) => {
    const back = fromAngle(angle + Math.PI);
    const n = rightNormal(angle);
    const base = add(tip, scale(back, 1.5));
    p.moveTo(tip.x, tip.y);
    p.lineTo(base.x + n.x * 0.75, base.y + n.y * 0.75);
    p.lineTo(base.x - n.x * 0.75, base.y - n.y * 0.75);
    p.closePath();
  };
  const straight = turns.has('S');
  // Shaft.
  quad(p, { x: -3, y: -w }, { x: straight ? 1.6 : 0.2, y: -w }, { x: straight ? 1.6 : 0.2, y: w }, { x: -3, y: w });
  if (straight) head({ x: 3, y: 0 }, 0);
  const branch = (sign: number) => {
    // A diagonal branch leaving the shaft and bending to the side.
    const a = { x: -0.6, y: 0 };
    const b = { x: 0.7, y: sign * 1.3 };
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const n = rightNormal(ang);
    quad(p, add(a, scale(n, -w)), add(b, scale(n, -w)), add(b, scale(n, w)), add(a, scale(n, w)));
    head({ x: 1.6, y: sign * 2.3 }, ang);
  };
  if (turns.has('R')) branch(1);
  if (turns.has('L') || turns.has('U')) branch(-1);
  return p;
}

const glyphCache = new Map<string, Path2D>();
function glyph(turns: Set<string>): Path2D {
  const key = [...turns].sort().join('');
  let g = glyphCache.get(key);
  if (!g) {
    g = arrowGlyph(turns);
    glyphCache.set(key, g);
  }
  return g;
}

function addTransformed(target: Path2D, src: Path2D, at: Vec2, angle: number): void {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  target.addPath(src, new DOMMatrix([c, s, -s, c, at.x, at.y]));
}

export function buildScene(geometry: Geometry): StaticScene {
  const sidewalk = new Path2D();
  const asphalt = new Path2D();
  const curb = new Path2D();
  const roadShapes = new Map<number, Path2D>();
  const junctionShapes = new Map<number, Path2D>();
  const centreSolid = new Path2D();
  const centreDashed = new Path2D();
  const laneDashed = new Path2D();
  const edges = new Path2D();
  const stopLines = new Path2D();
  const zebras = new Path2D();
  const arrows = new Path2D();
  const oneWay = new Path2D();
  const signals: SignalHead[] = [];
  const labels: Label[] = [];
  const signs: Sign[] = [];
  const wear: Wear[] = [];
  const lamps: Lamp[] = [];
  const deadEndNoExit: Vec2[] = [];
  const busLanes = new Path2D();
  const busMarks: { x: number; y: number; angle: number }[] = [];
  const islands: StaticScene['islands'] = [];
  const giveWay = new Path2D();

  for (const g of geometry.roads.values()) {
    const road = g.road;
    roadRect(g, SIDEWALK_WIDTH, sidewalk);
    roadRect(g, 0.25, curb);
    roadRect(g, 0, asphalt);
    roadShapes.set(road.id, roadRect(g, 0));
    const n = rightNormal(g.angle);
    const dir = fromAngle(g.angle);
    const line = (path: Path2D, offset: number, trim = 0) => {
      const a = add(add(g.pA, scale(dir, trim)), scale(n, offset));
      const b = add(sub(g.pB, scale(dir, trim)), scale(n, offset));
      path.moveTo(a.x, a.y);
      path.lineTo(b.x, b.y);
    };
    if (!road.oneWay) {
      if (road.lanes >= 2) {
        line(centreSolid, -0.18);
        line(centreSolid, 0.18);
      } else line(centreDashed, 0);
    }
    // Lane separators.
    for (let i = 0; i < road.lanes - 1; i++) {
      const boundary = laneOffset(road, i) - LANE_WIDTH / 2;
      line(laneDashed, boundary, 0.5);
      if (!road.oneWay) line(laneDashed, -boundary, 0.5);
    }
    line(edges, g.halfWidth - 0.3);
    line(edges, -(g.halfWidth - 0.3));

    // Bus lanes: the rightmost lane of each direction.
    for (const lane of [g.forward[0], g.backward[0]]) {
      if (!lane?.reserved) continue;
      const ln = rightNormal(lane.heading);
      const ld = fromAngle(lane.heading);
      const w = LANE_WIDTH / 2 - 0.15;
      quad(busLanes, add(lane.start, scale(ln, -w)), add(lane.end, scale(ln, -w)), add(lane.end, scale(ln, w)), add(lane.start, scale(ln, w)));
      for (let at = 20; at < lane.length - 15; at += 45) busMarks.push({ ...add(lane.start, scale(ld, at)), angle: lane.heading });
    }

    // One-way arrows.
    if (road.oneWay && g.length > 30) {
      const count = Math.max(1, Math.floor(g.length / 60));
      for (let k = 0; k < count; k++) {
        const at = add(g.pA, scale(dir, (g.length * (k + 0.5)) / count));
        const big = new Path2D();
        quad(big, { x: -4, y: -0.35 }, { x: 2, y: -0.35 }, { x: 2, y: 0.35 }, { x: -4, y: 0.35 });
        big.moveTo(4, 0);
        big.lineTo(1.6, -1.2);
        big.lineTo(1.6, 1.2);
        big.closePath();
        if (road.lanes % 2 === 1 && road.lanes > 1) addTransformed(oneWay, big, add(at, scale(n, LANE_WIDTH / 2)), g.angle);
        else addTransformed(oneWay, big, at, g.angle);
      }
    }

    // Name labels.
    if (road.name && g.length > 45) {
      let angle = g.angle;
      if (angle > Math.PI / 2 || angle < -Math.PI / 2) angle = normalizeAngle(angle + Math.PI);
      const mid = scale(add(g.pA, g.pB), 0.5);
      labels.push({ text: road.name, x: mid.x, y: mid.y, angle, length: g.length, roadId: road.id });
    }

    // Wear features, revealed progressively as the quality drops.
    const count = Math.floor(g.length / 5) * Math.max(1, road.lanes);
    for (let k = 0; k < count; k++) {
      const h = hash01(road.id * 7919 + k * 31);
      const t = hash01(road.id * 104729 + k * 17);
      const lat = (hash01(road.id * 1299709 + k * 13) * 2 - 1) * (g.halfWidth - 0.6);
      const at = add(add(g.pA, scale(dir, t * g.length)), scale(n, lat));
      wear.push({
        roadId: road.id,
        x: at.x,
        y: at.y,
        angle: g.angle + (hash01(k * 7 + road.id) - 0.5) * 2,
        size: 0.4 + hash01(k * 3 + road.id * 5) * 1.4,
        kind: (Math.floor(hash01(k * 11 + road.id * 3) * 3) as 0 | 1 | 2),
        threshold: h,
      });
    }

    // Street lamps along both sides.
    if (g.length > 24) {
      const spacing = 32;
      const count2 = Math.max(1, Math.floor(g.length / spacing));
      for (let k = 0; k < count2; k++) {
        const side = k % 2 === 0 ? 1 : -1;
        const at = add(add(g.pA, scale(dir, ((k + 0.5) * g.length) / count2)), scale(n, side * (g.halfWidth + SIDEWALK_WIDTH * 0.55)));
        lamps.push({ x: at.x, y: at.y, angle: g.angle + (side > 0 ? -Math.PI / 2 : Math.PI / 2) });
      }
    }
  }

  for (const j of geometry.junctions.values()) {
    junctionOutline(j, SIDEWALK_WIDTH, sidewalk);
    junctionOutline(j, 0.25, curb);
    junctionOutline(j, 0, asphalt);
    junctionShapes.set(j.node.id, junctionOutline(j, 0));
    const signalised = j.node.control === 'signals';
    for (const ap of j.approaches) {
      const first = ap.lanes[0];
      const dir = fromAngle(ap.heading);
      const n = rightNormal(ap.heading);
      // Give way to the ring: triangles across the entry instead of a stop line.
      if (j.roundabout) {
        const [r, l] = ap.stopLine;
        const across = sub(l, r);
        const len = Math.hypot(across.x, across.y);
        const u = scale(across, 1 / Math.max(len, 1e-6));
        for (let t = 0.3; t + 0.6 <= len; t += 0.9) {
          const a = add(r, scale(u, t));
          const b = add(r, scale(u, t + 0.6));
          const tip = add(add(a, scale(u, 0.3)), scale(dir, -0.9));
          giveWay.moveTo(a.x, a.y);
          giveWay.lineTo(b.x, b.y);
          giveWay.lineTo(tip.x, tip.y);
          giveWay.closePath();
        }
      } else if (j.crossings) {
        const [r, l] = ap.stopLine;
        const back = scale(dir, -0.25);
        quad(stopLines, add(r, back), add(l, back), add(l, scale(dir, 0.25)), add(r, scale(dir, 0.25)));
      }
      // Turn arrows painted on the lanes before the junction.
      for (const lane of ap.lanes) addLaneArrow(arrows, lane);
      if (signalised) {
        const base = add(ap.stopLine[0], add(scale(n, 1.1), scale(dir, -0.6)));
        signals.push({ approach: ap, x: base.x, y: base.y, angle: ap.heading });
      }
      // Speed limit sign at the start of the far end of each approach's road.
      const start = add(first.start, add(scale(n, LANE_WIDTH / 2 + SIDEWALK_WIDTH * 0.5), scale(dir, 5)));
      if (first.length > 35) signs.push({ x: start.x, y: start.y, roadId: ap.road.id });
    }
    if (j.crossings) {
      for (const e of j.ends) {
        const dir = fromAngle(e.angle);
        const n = rightNormal(e.angle);
        const centre = add(j.position, scale(dir, e.setback - 2.4));
        const w = e.halfWidth - 0.4;
        for (let t = -w + 0.3; t <= w - 0.2; t += 1.0) {
          const a = add(centre, scale(n, t));
          quad(zebras, add(a, scale(dir, -1.4)), add(a, scale(dir, 1.4)), add(add(a, scale(dir, 1.4)), scale(n, 0.5)), add(add(a, scale(dir, -1.4)), scale(n, 0.5)));
        }
      }
    }
    if (j.deadEnd && j.connectors.length === 0) deadEndNoExit.push(j.position);
    if (j.roundabout) islands.push({ x: j.position.x, y: j.position.y, island: j.roundabout.island, outer: j.roundabout.outer, radius: j.roundabout.radius });
  }

  return {
    revision: geometry.revision,
    sidewalk,
    asphalt,
    curb,
    roadShapes,
    junctionShapes,
    centreSolid,
    centreDashed,
    laneDashed,
    edges,
    stopLines,
    zebras,
    arrows,
    oneWay,
    signals,
    labels,
    signs,
    wear,
    lamps,
    deadEndNoExit,
    busLanes,
    busMarks,
    islands,
    giveWay,
  };
}

function addLaneArrow(target: Path2D, lane: Lane): void {
  if (lane.length < 30 || lane.out.length === 0) return;
  const turns = new Set(lane.out.map((c) => c.turn));
  const at = add(lane.start, scale(fromAngle(lane.heading), lane.length - 9));
  addTransformed(target, glyph(turns), at, lane.heading);
}
