import type { Vec2 } from './math';
import type { Network, RoadProps } from './network';

export type PresetId = 'grid' | 'ring' | 'village' | 'empty';

export interface Preset {
  id: PresetId;
  vehicles: number;
  build(net: Network): void;
}

/** Draws a straight road, creating junctions wherever it crosses the existing network. */
export function drawLine(net: Network, from: Vec2, to: Vec2, props: Partial<RoadProps> = {}): boolean {
  const start = net.findNodeNear(from, 0.5);
  const end = net.findNodeNear(to, 0.5);
  const startRoad = start ? undefined : net.findRoadNear(from, 0.5);
  const endRoad = end ? undefined : net.findRoadNear(to, 0.5);
  const plan = net.planRoad(
    start ? { kind: 'node', nodeId: start.id } : startRoad ? { kind: 'road', roadId: startRoad.road.id, point: from } : { kind: 'free', point: from },
    end ? { kind: 'node', nodeId: end.id } : endRoad ? { kind: 'road', roadId: endRoad.road.id, point: to } : { kind: 'free', point: to },
  );
  if (!plan.ok) return false;
  net.applyRoad(plan, props);
  return true;
}

function signalise(net: Network, predicate: (degree: number, p: Vec2) => boolean): void {
  for (const n of net.nodes.values()) if (predicate(net.degree(n.id), n)) net.setControl(n.id, 'signals');
}

const grid: Preset = {
  id: 'grid',
  vehicles: 140,
  build(net) {
    const cols = [0, 140, 280, 420, 560];
    const rows = [0, 120, 240, 360];
    const avenueRows = new Set([1, 2]);
    rows.forEach((y, i) => {
      const avenue = avenueRows.has(i);
      drawLine(net, { x: cols[0] - 60, y }, { x: cols[cols.length - 1] + 60, y }, {
        lanes: avenue ? 2 : 1,
        speedLimit: avenue ? 60 : 50,
        name: avenue ? (i === 1 ? 'Central Avenue' : 'Harbour Avenue') : i === 0 ? 'North Street' : 'South Street',
      });
    });
    cols.forEach((x, i) => {
      const oneWay = i === 1 || i === 3;
      const from = { x, y: rows[0] - 50 };
      const to = { x, y: rows[rows.length - 1] + 50 };
      drawLine(net, i === 3 ? to : from, i === 3 ? from : to, {
        oneWay,
        lanes: oneWay ? 2 : 1,
        speedLimit: 50,
        name: ['Mill Lane', 'Elm Street', 'Market Street', 'Oak Street', 'River Lane'][i],
      });
    });
    signalise(net, (deg, p) => deg >= 4 && (p.y === rows[1] || p.y === rows[2]));
  },
};

const ring: Preset = {
  id: 'ring',
  vehicles: 120,
  build(net) {
    const n = 12;
    const r = 230;
    const pts: Vec2[] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    for (let i = 0; i < n; i++) drawLine(net, pts[i], pts[(i + 1) % n], { lanes: 2, speedLimit: 60, name: 'Ring Road' });
    const spokes = [0, 3, 6, 9];
    for (const i of spokes) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      drawLine(net, { x: 0, y: 0 }, pts[i], { lanes: 1, speedLimit: 50, name: 'Radial Street' });
      drawLine(net, pts[i], { x: Math.cos(a) * (r + 140), y: Math.sin(a) * (r + 140) }, { lanes: 1, speedLimit: 70, name: 'Highway' });
    }
    // Inner diagonal one-way loop.
    const inner = [1.5, 4.5, 7.5, 10.5].map((k) => {
      const a = (k / n) * Math.PI * 2 - Math.PI / 2;
      return { x: Math.cos(a) * 120, y: Math.sin(a) * 120 };
    });
    for (let i = 0; i < inner.length; i++) drawLine(net, inner[i], inner[(i + 1) % inner.length], { oneWay: true, lanes: 1, speedLimit: 40, name: 'Garden Loop' });
    signalise(net, (deg, p) => deg >= 4 && Math.hypot(p.x, p.y) < 1);
    signalise(net, (deg, p) => deg >= 4 && Math.abs(Math.hypot(p.x, p.y) - r) < 1);
  },
};

const village: Preset = {
  id: 'village',
  vehicles: 45,
  build(net) {
    drawLine(net, { x: -260, y: 20 }, { x: 280, y: -30 }, { lanes: 1, speedLimit: 60, name: 'High Street' });
    drawLine(net, { x: -40, y: -220 }, { x: 30, y: 230 }, { lanes: 1, speedLimit: 50, name: 'Church Road' });
    drawLine(net, { x: -230, y: -120 }, { x: -90, y: 230 }, { lanes: 1, speedLimit: 40, name: 'Meadow Way' });
    drawLine(net, { x: 120, y: -200 }, { x: 200, y: 120 }, { lanes: 1, speedLimit: 40, name: 'Brook Lane' });
    drawLine(net, { x: -90, y: 230 }, { x: 30, y: 230 }, { lanes: 1, speedLimit: 30, name: 'Orchard Close' });
    drawLine(net, { x: -40 + 70 * (100 / 450), y: -120 }, { x: 135, y: -140 }, { oneWay: true, lanes: 1, speedLimit: 30, name: 'Mill Row' });
  },
};

const empty: Preset = { id: 'empty', vehicles: 0, build() {} };

export const PRESETS: Record<PresetId, Preset> = { grid, ring, village, empty };
