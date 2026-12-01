import { describe, expect, it } from 'vitest';
import { LANE_WIDTH } from '../../src/engine/constants';
import { buildGeometry } from '../../src/engine/geometry';
import { Network } from '../../src/engine/network';
import { drawLine } from '../../src/engine/presets';

function cross(lanes = 1, extra?: (net: Network) => void) {
  const net = new Network();
  drawLine(net, { x: -120, y: 0 }, { x: 120, y: 0 }, { lanes });
  drawLine(net, { x: 0, y: -120 }, { x: 0, y: 120 }, { lanes });
  extra?.(net);
  const g = buildGeometry(net);
  const centre = net.findNodeNear({ x: 0, y: 0 }, 0.01)!;
  return { net, g, j: g.junctions.get(centre.id)! };
}

describe('lanes', () => {
  it('drives on the right: lane 0 is the outermost lane on the right-hand side', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 200, y: 0 }, { lanes: 2 });
    const g = buildGeometry(net);
    const road = g.roads.get([...net.roads.keys()][0])!;
    // Heading east, the right-hand side is +y (south) on screen.
    expect(road.forward[0].start.y).toBeCloseTo(1.5 * LANE_WIDTH);
    expect(road.forward[1].start.y).toBeCloseTo(0.5 * LANE_WIDTH);
    // The opposite direction mirrors it.
    expect(road.backward[0].start.y).toBeCloseTo(-1.5 * LANE_WIDTH);
    expect(road.backward[0].heading).toBeCloseTo(Math.PI);
  });

  it('gives a one-way road lanes in one direction only, centred on the axis', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 200, y: 0 }, { lanes: 2, oneWay: true });
    const g = buildGeometry(net);
    const road = g.roads.get([...net.roads.keys()][0])!;
    expect(road.backward).toHaveLength(0);
    expect(road.forward[0].start.y).toBeCloseTo(0.5 * LANE_WIDTH);
    expect(road.forward[1].start.y).toBeCloseTo(-0.5 * LANE_WIDTH);
  });

  it('trims lanes so they stop short of the junction', () => {
    const { g, j } = cross();
    for (const ap of j.approaches) for (const lane of ap.lanes) expect(Math.hypot(lane.end.x, lane.end.y)).toBeGreaterThan(4);
    expect(g.lanes.every((l) => l.length > 0)).toBe(true);
  });
});

describe('movements through a junction', () => {
  it('lets a single lane go straight, left and right but not turn around', () => {
    const { j } = cross(1);
    expect(j.approaches).toHaveLength(4);
    for (const ap of j.approaches) {
      const turns = ap.lanes[0].out.map((c) => c.turn).sort();
      expect(turns).toEqual(['L', 'R', 'S']);
    }
  });

  it('assigns turns by lane: right from the rightmost lane, left from the leftmost', () => {
    const { j } = cross(2);
    for (const ap of j.approaches) {
      expect(ap.lanes[0].out.map((c) => c.turn).sort()).toEqual(['R', 'S']);
      expect(ap.lanes[1].out.map((c) => c.turn).sort()).toEqual(['L', 'S']);
      // A right turn ends in the rightmost lane, a left turn in the leftmost.
      expect(ap.lanes[0].out.find((c) => c.turn === 'R')!.to.index).toBe(0);
      expect(ap.lanes[1].out.find((c) => c.turn === 'L')!.to.index).toBe(1);
    }
  });

  it('turns around at a dead end', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    const g = buildGeometry(net);
    for (const j of g.junctions.values()) {
      expect(j.deadEnd).toBe(true);
      expect(j.connectors.map((c) => c.turn)).toEqual(['U']);
    }
  });

  it('never strands a lane: at a T junction every lane of the stem has somewhere to go', () => {
    const net = new Network();
    drawLine(net, { x: -120, y: 0 }, { x: 120, y: 0 }, { lanes: 3 });
    drawLine(net, { x: 0, y: 0 }, { x: 0, y: 120 }, { lanes: 3 });
    const g = buildGeometry(net);
    const j = g.junctions.get(net.findNodeNear({ x: 0, y: 0 }, 0.01)!.id)!;
    const stem = j.approaches.find((ap) => Math.abs(ap.heading + Math.PI / 2) < 0.1)!;
    for (const lane of stem.lanes) expect(lane.out.length).toBeGreaterThan(0);
  });

  it('marks crossing paths as conflicting and parallel ones as compatible', () => {
    const { j } = cross(1);
    const straight = j.connectors.filter((c) => c.turn === 'S');
    const eastbound = straight.find((c) => Math.abs(c.from.heading) < 0.1)!;
    const westbound = straight.find((c) => Math.abs(Math.abs(c.from.heading) - Math.PI) < 0.1)!;
    const southbound = straight.find((c) => Math.abs(c.from.heading - Math.PI / 2) < 0.1)!;
    expect(eastbound.conflicts.has(southbound)).toBe(true);
    expect(eastbound.conflicts.has(westbound)).toBe(false);
    // A right turn and the opposite right turn never meet.
    const rights = j.connectors.filter((c) => c.turn === 'R');
    const eastRight = rights.find((c) => Math.abs(c.from.heading) < 0.1)!;
    const westRight = rights.find((c) => Math.abs(Math.abs(c.from.heading) - Math.PI) < 0.1)!;
    expect(eastRight.conflicts.has(westRight)).toBe(false);
  });

  it('treats two movements into the same lane as a conflict', () => {
    const { j } = cross(1);
    const byTarget = new Map<number, number>();
    for (const c of j.connectors) byTarget.set(c.to.id, (byTarget.get(c.to.id) ?? 0) + 1);
    for (const c of j.connectors) {
      const rivals = j.connectors.filter((o) => o !== c && o.to === c.to);
      for (const r of rivals) expect(c.conflicts.has(r)).toBe(true);
    }
  });

  it('slows turning traffic down more than straight traffic', () => {
    const { j } = cross(1);
    const s = j.connectors.find((c) => c.turn === 'S')!;
    const r = j.connectors.find((c) => c.turn === 'R')!;
    expect(r.speed).toBeLessThan(s.speed);
  });
});

describe('signal phases', () => {
  it('groups opposite approaches of a crossing into two phases', () => {
    const { j } = cross(1);
    expect(j.phases).toHaveLength(2);
    for (const phase of j.phases) {
      expect(phase).toHaveLength(2);
      expect(Math.abs(Math.abs(phase[0].heading - phase[1].heading) - Math.PI)).toBeLessThan(0.1);
    }
  });

  it('gives a T junction a phase for the main road and one for the side road', () => {
    const net = new Network();
    drawLine(net, { x: -120, y: 0 }, { x: 120, y: 0 });
    drawLine(net, { x: 0, y: 0 }, { x: 0, y: 120 });
    const g = buildGeometry(net);
    const j = g.junctions.get(net.findNodeNear({ x: 0, y: 0 }, 0.01)!.id)!;
    expect(j.phases.map((p) => p.length).sort()).toEqual([1, 2]);
  });
});
