/**
 * Small, allocation-friendly 2D math helpers.
 *
 * Coordinate convention (inherited from the original project): X points right, Y points down,
 * angles are measured in radians and grow clockwise. With that convention a positive turn angle
 * is a turn to the driver's RIGHT.
 */

export interface Vec2 {
  x: number;
  y: number;
}

export const vec = (x: number, y: number): Vec2 => ({ x, y });
export const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
export const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
export const dot = (a: Vec2, b: Vec2): number => a.x * b.x + a.y * b.y;
export const cross = (a: Vec2, b: Vec2): number => a.x * b.y - a.y * b.x;
export const length = (a: Vec2): number => Math.hypot(a.x, a.y);
export const dist = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const lerpVec = (a: Vec2, b: Vec2, t: number): Vec2 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
export const fromAngle = (angle: number, len = 1): Vec2 => ({ x: Math.cos(angle) * len, y: Math.sin(angle) * len });
export const angleOf = (a: Vec2): number => Math.atan2(a.y, a.x);
export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** The unit normal pointing to the right of a heading (Y down). */
export const rightNormal = (angle: number): Vec2 => ({ x: -Math.sin(angle), y: Math.cos(angle) });

export function normalize(a: Vec2): Vec2 {
  const l = Math.hypot(a.x, a.y);
  return l < 1e-12 ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Wraps an angle into (-PI, PI]. */
export function normalizeAngle(radians: number): number {
  const full = Math.PI * 2;
  let r = radians % full;
  if (r > Math.PI) r -= full;
  else if (r <= -Math.PI) r += full;
  return r;
}

/** Signed smallest rotation from `from` to `to`. Positive means clockwise (a right turn). */
export const angleDiff = (from: number, to: number): number => normalizeAngle(to - from);

/** True when two directions are parallel or anti-parallel within the tolerance. */
export function shareAxis(a: number, b: number, tolerance: number): boolean {
  const d = Math.abs(angleDiff(a, b));
  return d <= tolerance || Math.abs(d - Math.PI) <= tolerance;
}

export const toDegrees = (r: number): number => (r * 180) / Math.PI;
export const toRadians = (d: number): number => (d * Math.PI) / 180;

/** Closest point to `p` on the segment a-b, together with the parameter t in [0, 1]. */
export function projectOnSegment(p: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number; distance: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 < 1e-12 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = clamp(t, 0, 1);
  const point = { x: a.x + dx * t, y: a.y + dy * t };
  return { point, t, distance: dist(p, point) };
}

/**
 * Proper intersection of segments p1-p2 and q1-q2. Returns the parameters along both segments,
 * or null when they are parallel or do not meet.
 */
export function segmentIntersection(
  p1: Vec2,
  p2: Vec2,
  q1: Vec2,
  q2: Vec2,
): { t: number; u: number; point: Vec2 } | null {
  const r = sub(p2, p1);
  const s = sub(q2, q1);
  const denom = cross(r, s);
  if (Math.abs(denom) < 1e-12) return null;
  const qp = sub(q1, p1);
  const t = cross(qp, s) / denom;
  const u = cross(qp, r) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u, point: add(p1, scale(r, t)) };
}

/** Minimum distance between two segments. */
export function segmentDistance(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2): number {
  if (segmentIntersection(p1, p2, q1, q2)) return 0;
  return Math.min(
    projectOnSegment(p1, q1, q2).distance,
    projectOnSegment(p2, q1, q2).distance,
    projectOnSegment(q1, p1, p2).distance,
    projectOnSegment(q2, p1, p2).distance,
  );
}

export function cubicBezier(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): Vec2 {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/**
 * A polyline with an arc-length table, so that a point and a heading can be looked up by the
 * distance travelled along it.
 */
export class Polyline {
  readonly points: Vec2[];
  readonly cumulative: number[];
  readonly length: number;

  constructor(points: Vec2[]) {
    this.points = points;
    this.cumulative = [0];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      total += dist(points[i - 1], points[i]);
      this.cumulative.push(total);
    }
    this.length = total;
  }

  private segmentIndex(s: number): number {
    const c = this.cumulative;
    if (s <= 0) return 0;
    if (s >= this.length) return c.length - 2;
    let lo = 0;
    let hi = c.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (c[mid] <= s) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  pointAt(s: number): Vec2 {
    const i = this.segmentIndex(s);
    const segLen = this.cumulative[i + 1] - this.cumulative[i];
    const t = segLen < 1e-9 ? 0 : clamp((s - this.cumulative[i]) / segLen, 0, 1);
    return lerpVec(this.points[i], this.points[i + 1], t);
  }

  headingAt(s: number): number {
    const i = this.segmentIndex(s);
    return angleOf(sub(this.points[i + 1], this.points[i]));
  }
}

export function bezierPolyline(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, samples = 20): Polyline {
  const pts: Vec2[] = [];
  for (let i = 0; i <= samples; i++) pts.push(cubicBezier(p0, p1, p2, p3, i / samples));
  return new Polyline(pts);
}

/** Even-odd point in polygon test. */
export function pointInPolygon(p: Vec2, polygon: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Signed area (positive for clockwise polygons in a Y-down frame). */
export function polygonArea(polygon: Vec2[]): number {
  let area = 0;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    area += (polygon[j].x + polygon[i].x) * (polygon[j].y - polygon[i].y);
  }
  return -area / 2;
}

export function convexHull(points: Vec2[]): Vec2[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const lower: Vec2[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(sub(lower[lower.length - 1], lower[lower.length - 2]), sub(p, lower[lower.length - 2])) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(sub(upper[upper.length - 1], upper[upper.length - 2]), sub(p, upper[upper.length - 2])) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}
