import { MAX_LANES, MAX_SPEED_LIMIT, MIN_ROAD_LENGTH, MIN_SPEED_LIMIT } from './constants';
import { type Vec2, clamp, dist, projectOnSegment } from './math';
import type { Endpoint, Network, RoadProps } from './network';

/** The parts of an Overpass API answer the importer reads. */
export interface OsmNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}

export interface OsmWay {
  type: 'way';
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
}

export interface OverpassResponse {
  elements: (OsmNode | OsmWay | { type: string })[];
}

export interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface ImportReport {
  ways: number;
  roads: number;
  /** Pieces that could not be built (too short, too sharp, overlapping a dual carriageway...). */
  skipped: number;
  signals: number;
}

/** Road classes imported, from the most to the least important. */
const CLASSES = [
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'motorway_link',
  'trunk_link',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
];

const DEFAULTS: Record<string, { lanes: number; speed: number }> = {
  motorway: { lanes: 2, speed: 110 },
  trunk: { lanes: 2, speed: 90 },
  primary: { lanes: 2, speed: 60 },
  secondary: { lanes: 1, speed: 60 },
  tertiary: { lanes: 1, speed: 50 },
  unclassified: { lanes: 1, speed: 50 },
  residential: { lanes: 1, speed: 40 },
  living_street: { lanes: 1, speed: 20 },
};

/** Overpass QL query for the drivable streets and traffic signals inside a box. */
export function overpassQuery(b: BBox): string {
  const box = `${b.south.toFixed(6)},${b.west.toFixed(6)},${b.north.toFixed(6)},${b.east.toFixed(6)}`;
  return `[out:json][timeout:25];(way["highway"~"^(${CLASSES.join('|')})$"]["area"!="yes"](${box}););(._;>;);out body;node["highway"="traffic_signals"](${box});out body;`;
}

/** A square box of `half` metres around a point. */
export function boxAround(lat: number, lon: number, half: number): BBox {
  const dLat = half / 110540;
  const dLon = half / (111320 * Math.cos((lat * Math.PI) / 180));
  return { south: lat - dLat, north: lat + dLat, west: lon - dLon, east: lon + dLon };
}

function parseSpeed(tag: string | undefined): number | undefined {
  if (!tag) return undefined;
  const m = /([\d.]+)\s*(mph)?/.exec(tag);
  if (!m) return undefined;
  const v = Number(m[1]) * (m[2] ? 1.609 : 1);
  return Number.isFinite(v) ? clamp(Math.round(v / 10) * 10, MIN_SPEED_LIMIT, MAX_SPEED_LIMIT) : undefined;
}

function roadProps(tags: Record<string, string>): { props: Partial<RoadProps>; reverse: boolean } {
  const kind = tags.highway.replace('_link', '');
  const d = DEFAULTS[kind] ?? DEFAULTS.residential;
  const oneWayTag = tags.oneway;
  const oneWay = oneWayTag === 'yes' || oneWayTag === '1' || oneWayTag === 'true' || oneWayTag === '-1' || tags.junction === 'roundabout' || tags.junction === 'circular' || tags.highway === 'motorway';
  const total = Number(tags.lanes);
  const lanes = Number.isFinite(total) && total > 0 ? (oneWay ? total : Math.ceil(total / 2)) : tags.highway.endsWith('_link') ? 1 : d.lanes;
  return {
    props: {
      oneWay,
      lanes: clamp(Math.round(lanes), 1, MAX_LANES),
      speedLimit: parseSpeed(tags.maxspeed) ?? d.speed,
      name: (tags.name ?? tags.ref ?? '').slice(0, 40),
      quality: 1,
    },
    reverse: oneWayTag === '-1',
  };
}

/** Douglas–Peucker simplification. */
function simplify(points: Vec2[], tolerance: number): Vec2[] {
  if (points.length <= 2) return points;
  let worst = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = projectOnSegment(points[i], points[0], points[points.length - 1]).distance;
    if (d > worst) {
      worst = d;
      index = i;
    }
  }
  if (worst <= tolerance) return [points[0], points[points.length - 1]];
  const left = simplify(points.slice(0, index + 1), tolerance);
  const right = simplify(points.slice(index), tolerance);
  return [...left.slice(0, -1), ...right];
}

/**
 * Turns OpenStreetMap streets into a city.
 *
 * OSM ways are polylines with many points and complicated junctions; the simulator wants straight
 * roads between junctions at least 14 m apart that meet at sensible angles. So the importer splits
 * ways at shared nodes, merges junction nodes closer than a few metres, straightens every piece
 * and drops bends that are too close together, then builds the most important roads first with the
 * same editor operation people use. A piece the editor refuses (typically one carriageway of a
 * dual carriageway running too close to the other) is skipped.
 */
export function importOsm(net: Network, data: OverpassResponse, centre?: { lat: number; lon: number }): ImportReport {
  const nodes = new Map<number, OsmNode>();
  const ways: OsmWay[] = [];
  for (const e of data.elements) {
    if (e.type === 'node') nodes.set((e as OsmNode).id, e as OsmNode);
    else if (e.type === 'way') {
      const w = e as OsmWay;
      if (w.tags?.highway && CLASSES.includes(w.tags.highway) && w.tags.area !== 'yes' && w.nodes.length >= 2) ways.push(w);
    }
  }
  const report: ImportReport = { ways: ways.length, roads: 0, skipped: 0, signals: 0 };
  if (!ways.length) return report;

  // Projection: metres east and south of the centre (Y points down, north is up on screen).
  let lat0 = centre?.lat;
  let lon0 = centre?.lon;
  if (lat0 === undefined || lon0 === undefined) {
    const used = ways.flatMap((w) => w.nodes.map((id) => nodes.get(id)).filter(Boolean) as OsmNode[]);
    lat0 = used.reduce((a, n) => a + n.lat, 0) / used.length;
    lon0 = used.reduce((a, n) => a + n.lon, 0) / used.length;
  }
  const k = Math.cos((lat0 * Math.PI) / 180);
  const project = (n: OsmNode): Vec2 => ({ x: (n.lon - lon0!) * 111320 * k, y: -(n.lat - lat0!) * 110540 });

  // Junction nodes: shared by several ways, or the ends of a way.
  const uses = new Map<number, number>();
  for (const w of ways) for (const id of w.nodes) uses.set(id, (uses.get(id) ?? 0) + 1);
  for (const w of ways) {
    uses.set(w.nodes[0], (uses.get(w.nodes[0]) ?? 0) + 1);
    uses.set(w.nodes[w.nodes.length - 1], (uses.get(w.nodes[w.nodes.length - 1]) ?? 0) + 1);
  }
  const isKey = (id: number) => (uses.get(id) ?? 0) > 1;

  // Merge junction nodes that lie very close together (one complex junction in OSM).
  const keyPos = new Map<number, Vec2>();
  for (const [id, n] of uses) if (n > 1 && nodes.has(id)) keyPos.set(id, project(nodes.get(id)!));
  const parent = new Map<number, number>();
  const find = (id: number): number => {
    let p = parent.get(id) ?? id;
    while (p !== (parent.get(p) ?? p)) p = parent.get(p) ?? p;
    return p;
  };
  const keys = [...keyPos.keys()];
  const cell = 12;
  const grid = new Map<string, number[]>();
  for (const id of keys) {
    const p = keyPos.get(id)!;
    const key = `${Math.floor(p.x / cell)}:${Math.floor(p.y / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key)!.push(id);
  }
  for (const id of keys) {
    const p = keyPos.get(id)!;
    const cx = Math.floor(p.x / cell);
    const cy = Math.floor(p.y / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const other of grid.get(`${cx + dx}:${cy + dy}`) ?? []) {
          if (other <= id || dist(p, keyPos.get(other)!) > 10) continue;
          const a = find(id);
          const b = find(other);
          if (a !== b) parent.set(b, a);
        }
      }
    }
  }
  const clusters = new Map<number, Vec2[]>();
  for (const id of keys) {
    const r = find(id);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r)!.push(keyPos.get(id)!);
  }
  const clusterPos = new Map<number, Vec2>();
  for (const [r, ps] of clusters) clusterPos.set(r, { x: ps.reduce((a, p) => a + p.x, 0) / ps.length, y: ps.reduce((a, p) => a + p.y, 0) / ps.length });
  const at = (id: number): Vec2 => (isKey(id) ? clusterPos.get(find(id))! : project(nodes.get(id)!));

  // Pieces between junctions, most important class first.
  type Piece = { points: Vec2[]; props: Partial<RoadProps>; rank: number };
  const pieces: Piece[] = [];
  for (const w of ways) {
    const ids = w.nodes.filter((id) => nodes.has(id));
    if (ids.length < 2) continue;
    const { props, reverse } = roadProps(w.tags!);
    if (reverse) ids.reverse();
    const rank = CLASSES.indexOf(w.tags!.highway);
    let current: Vec2[] = [at(ids[0])];
    for (let i = 1; i < ids.length; i++) {
      const p = at(ids[i]);
      if (dist(p, current[current.length - 1]) > 0.5) current.push(p);
      if (isKey(ids[i]) || i === ids.length - 1) {
        if (current.length >= 2) pieces.push({ points: current, props, rank });
        current = [p];
      }
    }
  }
  pieces.sort((a, b) => a.rank - b.rank);

  const endpoint = (p: Vec2): Endpoint => {
    const node = net.findNodeNear(p, 9);
    if (node) return { kind: 'node', nodeId: node.id };
    const road = net.findRoadNear(p, 2.5);
    if (road) {
      const len = net.roadLength(road.road);
      const along = road.t * len;
      if (along > MIN_ROAD_LENGTH && len - along > MIN_ROAD_LENGTH) return { kind: 'road', roadId: road.road.id, point: road.point };
    }
    return { kind: 'free', point: p };
  };

  for (const piece of pieces) {
    // Straighten, then drop bends that would make roads shorter than the minimum.
    let pts = simplify(piece.points, 3.5);
    const kept: Vec2[] = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) if (dist(pts[i], kept[kept.length - 1]) >= MIN_ROAD_LENGTH * 1.2 && dist(pts[i], pts[pts.length - 1]) >= MIN_ROAD_LENGTH * 1.2) kept.push(pts[i]);
    kept.push(pts[pts.length - 1]);
    pts = kept;
    if (pts.length === 2 && dist(pts[0], pts[1]) < MIN_ROAD_LENGTH) {
      report.skipped++;
      continue;
    }
    for (let i = 1; i < pts.length; i++) {
      const plan = net.planRoad(endpoint(pts[i - 1]), endpoint(pts[i]));
      if (!plan.ok) {
        if (plan.error !== 'exists') report.skipped++;
        continue;
      }
      report.roads += net.applyRoad(plan, piece.props).roads.length;
    }
  }

  // Traffic signals: on the nearest real junction.
  for (const n of nodes.values()) {
    if (n.tags?.highway !== 'traffic_signals') continue;
    const near = net.findNodeNear(project(n), 25);
    if (near && net.degree(near.id) >= 3 && near.control !== 'signals') {
      net.setControl(near.id, 'signals');
      report.signals++;
    }
  }
  return report;
}
