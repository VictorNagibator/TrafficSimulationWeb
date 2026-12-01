import { SIDEWALK_WIDTH } from '../engine/constants';
import { type Geometry, roadHalfWidth } from '../engine/geometry';
import { type Vec2, add, angleOf, cross, dist, fromAngle, pointInPolygon, projectOnSegment, rightNormal, scale, segmentDistance, sub } from '../engine/math';
import type { Network } from '../engine/network';
import { Random } from '../engine/random';

export interface Building {
  poly: Vec2[];
  height: number;
  roof: string;
  /** Small rooftop boxes (AC units, stairwells). */
  details: Vec2[][];
}

export interface Tree {
  x: number;
  y: number;
  r: number;
  variant: number;
}

export interface Block {
  poly: Vec2[];
  park: boolean;
  /** Green inner courtyard of a built-up block. */
  courtyard: Vec2[] | null;
}

export interface Decor {
  revision: number;
  blocks: Block[];
  buildings: Building[];
  trees: Tree[];
}

const ROOFS = ['#8d939b', '#7a8088', '#a3a8ae', '#6f747b', '#b0705a', '#9c5f4b', '#56606b', '#8a8172', '#c2b9a8', '#4f5a66'];

/**
 * Finds the bounded faces of the road graph. Roads never cross without a junction, so the network
 * is a planar straight-line graph and its faces are the city blocks.
 */
export function findFaces(net: Network): number[][] {
  const out = new Map<number, { to: number; angle: number }[]>();
  for (const n of net.nodes.values()) {
    const list = net.roadsAt(n.id).map((r) => {
      const to = net.other(r, n.id);
      return { to, angle: angleOf(sub(net.pos(to), net.pos(n.id))) };
    });
    list.sort((a, b) => a.angle - b.angle);
    out.set(n.id, list);
  }
  const visited = new Set<string>();
  const faces: number[][] = [];
  for (const [u, list] of out) {
    for (const e of list) {
      const key = `${u}>${e.to}`;
      if (visited.has(key)) continue;
      const face: number[] = [];
      let a = u;
      let b = e.to;
      for (let guard = 0; guard < 10000; guard++) {
        const k = `${a}>${b}`;
        if (visited.has(k)) break;
        visited.add(k);
        face.push(a);
        const theta = angleOf(sub(net.pos(a), net.pos(b)));
        const candidates = out.get(b)!;
        let next = candidates.find((c) => c.angle > theta + 1e-9);
        if (!next) next = candidates[0];
        a = b;
        b = next.to;
      }
      if (face.length >= 3) faces.push(face);
    }
  }
  return faces;
}

/** Removes back-and-forth spikes caused by dead-end roads poking into a face. */
function removeSpikes(ids: number[]): number[] {
  const r = [...ids];
  let changed = true;
  while (changed && r.length >= 3) {
    changed = false;
    for (let i = 0; i < r.length; i++) {
      const prev = r[(i - 1 + r.length) % r.length];
      const next = r[(i + 1) % r.length];
      if (prev === next) {
        // prev -> r[i] -> prev: drop the dead end and the repeated node after it.
        r.splice(i, 1);
        r.splice(i % r.length, 1);
        changed = true;
        break;
      }
    }
  }
  return r;
}

function insetPolygon(points: Vec2[], offsets: number[]): Vec2[] | null {
  const n = points.length;
  const lines = points.map((p, i) => {
    const q = points[(i + 1) % n];
    const angle = angleOf(sub(q, p));
    const nrm = rightNormal(angle);
    return { p: add(p, scale(nrm, offsets[i])), d: fromAngle(angle) };
  });
  const result: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const l1 = lines[(i - 1 + n) % n];
    const l2 = lines[i];
    const den = cross(l1.d, l2.d);
    if (Math.abs(den) < 0.05) {
      // Nearly collinear edges: average the two offset points at the shared vertex.
      const v = points[i];
      const a = add(v, scale(rightNormal(angleOf(l1.d)), offsets[(i - 1 + n) % n]));
      const b = add(v, scale(rightNormal(angleOf(l2.d)), offsets[i]));
      result.push(scale(add(a, b), 0.5));
      continue;
    }
    const t = cross(sub(l2.p, l1.p), l2.d) / den;
    result.push(add(l1.p, scale(l1.d, t)));
  }
  // Reject self-intersecting or flipped results.
  for (let i = 0; i < n; i++) {
    const a = sub(points[(i + 1) % n], points[i]);
    const b = sub(result[(i + 1) % n], result[i]);
    if (a.x * b.x + a.y * b.y <= 0) return null;
  }
  // Faces are traced with a positive area; an inset that flipped is unusable.
  if (shoelace(result) <= 0) return null;
  return result;
}

function shoelace(poly: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

export function buildDecor(net: Network, geometry: Geometry): Decor {
  const blocks: Block[] = [];
  const buildings: Building[] = [];
  const trees: Tree[] = [];
  const roads = [...net.roads.values()].map((r) => ({ a: net.pos(r.a), b: net.pos(r.b), clear: roadHalfWidth(r) + SIDEWALK_WIDTH + 1.2 }));
  const junctionClear = [...geometry.junctions.values()].map((j) => ({ p: j.position, r: j.radius + SIDEWALK_WIDTH + 1.5 }));

  const clearOfRoads = (poly: Vec2[], extra = 0): boolean => {
    for (const r of roads) {
      for (let i = 0; i < poly.length; i++) {
        if (segmentDistance(poly[i], poly[(i + 1) % poly.length], r.a, r.b) < r.clear + extra) return false;
      }
      if (pointInPolygon(r.a, poly) || pointInPolygon(r.b, poly)) return false;
    }
    for (const j of junctionClear) {
      for (let i = 0; i < poly.length; i++) if (projectOnSegment(j.p, poly[i], poly[(i + 1) % poly.length]).distance < j.r + extra) return false;
      if (pointInPolygon(j.p, poly)) return false;
    }
    return true;
  };
  const pointClear = (p: Vec2, radius: number): boolean => {
    for (const r of roads) if (projectOnSegment(p, r.a, r.b).distance < r.clear + radius) return false;
    for (const j of junctionClear) if (dist(p, j.p) < j.r + radius) return false;
    return true;
  };

  const faces = findFaces(net);
  const facePolys: Vec2[][] = [];
  for (const raw of faces) {
    // The traversal walks bounded faces with a negative area and the outer face of every
    // connected piece with a positive one. Reversing a bounded face puts its inside on the right
    // of every edge, which is what the inset below expects.
    if (shoelace(raw.map((id) => net.pos(id))) >= 0) continue;
    const ids = removeSpikes([...raw].reverse());
    if (ids.length < 3) continue;
    const pts = ids.map((id) => net.pos(id));
    const area = shoelace(pts);
    if (area <= 50 || area > 400000) continue;
    facePolys.push(pts);
    const offsets = ids.map((id, i) => {
      const r = net.roadBetween(id, ids[(i + 1) % ids.length]);
      return (r ? roadHalfWidth(r) : 3) + SIDEWALK_WIDTH + 0.6;
    });
    const inner = insetPolygon(pts, offsets);
    const seed = ids.reduce((h, id) => (Math.imul(h, 31) + id) | 0, 17);
    const rng = new Random(seed >>> 0);
    if (!inner || shoelace(inner) < 120) continue;
    const innerArea = shoelace(inner);
    const park = innerArea > 3000 && rng.chance(0.15);
    const courtyard = park ? null : insetPolygon(inner, inner.map(() => 25));
    const yard = courtyard && shoelace(courtyard) > 150 ? courtyard : null;
    blocks.push({ poly: inner, park, courtyard: yard });
    const placed: Vec2[][] = [];
    const overlaps = (poly: Vec2[]) => placed.some((o) => polysOverlap(o, poly));
    if (!park) {
      // Buildings along the street frontage.
      for (let i = 0; i < inner.length; i++) {
        const a = inner[i];
        const b = inner[(i + 1) % inner.length];
        const len = dist(a, b);
        if (len < 10) continue;
        const angle = angleOf(sub(b, a));
        const dir = fromAngle(angle);
        const nrm = rightNormal(angle);
        let s = 0.8 + rng.next() * 2;
        while (s < len - 6) {
          const w = Math.min(9 + rng.next() * 15, len - s - 0.5);
          if (w < 6) break;
          const depth = 10 + rng.next() * 11;
          const setback = 0.8 + rng.next() * 1.6;
          const p0 = add(add(a, scale(dir, s)), scale(nrm, setback));
          const poly = [p0, add(p0, scale(dir, w)), add(add(p0, scale(dir, w)), scale(nrm, depth)), add(p0, scale(nrm, depth))];
          if (poly.every((p) => pointInPolygon(p, inner)) && !overlaps(poly) && clearOfRoads(poly)) {
            placed.push(poly);
            const height = 6 + Math.floor(rng.next() * rng.next() * 10) * 3.2;
            const details: Vec2[][] = [];
            const nd = Math.floor(rng.next() * 3);
            for (let k = 0; k < nd; k++) {
              const u = 0.2 + rng.next() * 0.5;
              const v = 0.2 + rng.next() * 0.5;
              const c = add(add(p0, scale(dir, w * u)), scale(nrm, depth * v));
              const sz = 1 + rng.next() * 1.8;
              details.push([c, add(c, scale(dir, sz)), add(add(c, scale(dir, sz)), scale(nrm, sz * 0.8)), add(c, scale(nrm, sz * 0.8))]);
            }
            buildings.push({ poly, height, roof: ROOFS[Math.floor(rng.next() * ROOFS.length)], details });
          }
          s += w + 0.6 + rng.next() * 2.2;
        }
      }
    }
    // Trees in the remaining space.
    const bounds = bbox(inner);
    const green = park ? inner : yard;
    const want = green ? Math.min(160, Math.floor(shoelace(green) / (park ? 45 : 90))) : 0;
    for (let k = 0, tries = 0; green && k < want && tries < want * 6; tries++) {
      const p = { x: bounds.minX + rng.next() * (bounds.maxX - bounds.minX), y: bounds.minY + rng.next() * (bounds.maxY - bounds.minY) };
      const r = 1.8 + rng.next() * 2.6;
      if (!pointInPolygon(p, green)) continue;
      if (placed.some((poly) => pointInPolygon(p, poly) || polyDistance(p, poly) < r)) continue;
      if (trees.some((t) => Math.hypot(t.x - p.x, t.y - p.y) < (t.r + r) * 0.75)) continue;
      trees.push({ x: p.x, y: p.y, r, variant: Math.floor(rng.next() * 4) });
      k++;
    }
  }

  // Scattered trees along roads outside the blocks, so open country does not look bare.
  const rng = new Random(4242);
  for (const r of roads) {
    const len = dist(r.a, r.b);
    const angle = angleOf(sub(r.b, r.a));
    const dir = fromAngle(angle);
    const nrm = rightNormal(angle);
    for (let s = 6; s < len - 6; s += 7 + rng.next() * 9) {
      for (const side of [-1, 1]) {
        if (!rng.chance(0.55)) continue;
        const off = r.clear + 3 + rng.next() * 22;
        const p = add(add(r.a, scale(dir, s)), scale(nrm, side * off));
        const radius = 2 + rng.next() * 2.6;
        if (facePolys.some((f) => pointInPolygon(p, f))) continue;
        if (!pointClear(p, radius)) continue;
        if (trees.some((t) => Math.hypot(t.x - p.x, t.y - p.y) < (t.r + radius) * 0.8)) continue;
        trees.push({ x: p.x, y: p.y, r: radius, variant: Math.floor(rng.next() * 4) });
      }
    }
  }

  return { revision: geometry.revision, blocks, buildings, trees };
}

function bbox(poly: Vec2[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of poly) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { minX, minY, maxX, maxY };
}

function polyDistance(p: Vec2, poly: Vec2[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) d = Math.min(d, projectOnSegment(p, poly[i], poly[(i + 1) % poly.length]).distance);
  return d;
}

/** Separating axis test for convex polygons. */
function polysOverlap(a: Vec2[], b: Vec2[]): boolean {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      const axis = { x: -(q.y - p.y), y: q.x - p.x };
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (const v of a) {
        const d = v.x * axis.x + v.y * axis.y;
        minA = Math.min(minA, d);
        maxA = Math.max(maxA, d);
      }
      for (const v of b) {
        const d = v.x * axis.x + v.y * axis.y;
        minB = Math.min(minB, d);
        maxB = Math.max(maxB, d);
      }
      const len = Math.hypot(axis.x, axis.y) || 1;
      if (maxA < minB - 0.8 * len || maxB < minA - 0.8 * len) return false;
    }
  }
  return true;
}
