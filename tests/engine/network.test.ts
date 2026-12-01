import { describe, expect, it } from 'vitest';
import { Network } from '../../src/engine/network';
import { drawLine } from '../../src/engine/presets';

const free = (x: number, y: number) => ({ kind: 'free' as const, point: { x, y } });

describe('building roads', () => {
  it('creates two junctions for a road on empty ground', () => {
    const net = new Network();
    const plan = net.planRoad(free(0, 0), free(100, 0));
    expect(plan.ok).toBe(true);
    net.applyRoad(plan, { lanes: 2 });
    expect(net.nodes.size).toBe(2);
    expect(net.roads.size).toBe(1);
    expect([...net.roads.values()][0].lanes).toBe(2);
  });

  it('refuses roads that are too short', () => {
    const net = new Network();
    expect(net.planRoad(free(0, 0), free(5, 0)).error).toBe('tooShort');
  });

  it('creates a junction where a new road crosses an existing one', () => {
    // The original editor refused crossing roads; now the crossing becomes a junction.
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: -100 }, { x: 0, y: 100 });
    expect(net.roads.size).toBe(4);
    expect(net.nodes.size).toBe(5);
    const centre = net.findNodeNear({ x: 0, y: 0 }, 0.01)!;
    expect(net.degree(centre.id)).toBe(4);
  });

  it('crosses several roads in one go', () => {
    const net = new Network();
    for (const y of [-60, 0, 60]) drawLine(net, { x: -100, y }, { x: 100, y });
    drawLine(net, { x: 0, y: -100 }, { x: 0, y: 100 });
    expect(net.roads.size).toBe(3 * 2 + 4);
    for (const y of [-60, 0, 60]) expect(net.degree(net.findNodeNear({ x: 0, y }, 0.01)!.id)).toBe(4);
  });

  it('connects to junctions the new road passes over', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: -50 }, { x: 0, y: 50 });
    drawLine(net, { x: 0, y: 50 }, { x: 80, y: 50 });
    drawLine(net, { x: -80, y: 50 }, { x: 160, y: 50 });
    const corner = net.findNodeNear({ x: 0, y: 50 }, 0.01)!;
    expect(net.degree(corner.id)).toBe(3);
  });

  it('rejects crossings too close to an existing junction', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: -100 }, { x: 0, y: 100 });
    const plan = net.planRoad(free(5, -50), free(5, 50));
    expect(plan.ok).toBe(false);
    expect(['tooClose', 'tooShort']).toContain(plan.error);
  });

  it('rejects roads laid on top of another road', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    expect(net.planRoad(free(20, 0.5), free(80, 0.5)).error).toBe('overlap');
  });

  it('rejects crossings at a very sharp angle', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    expect(net.planRoad(free(-90, -8), free(90, 8)).error).toBe('sharpAngle');
  });

  it('reports a road that already exists', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    const [a, b] = [...net.nodes.values()];
    expect(net.planRoad({ kind: 'node', nodeId: a.id }, { kind: 'node', nodeId: b.id }).error).toBe('exists');
  });
});

describe('editing', () => {
  it('keeps the properties of a road when it is split', () => {
    // Regression: the original City.AddRoad overwrote the speed limit and quality of the pieces.
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 200, y: 0 }, { speedLimit: 80, quality: 0.6, lanes: 3, oneWay: true, name: 'Main' });
    const road = [...net.roads.values()][0];
    net.splitRoad(road.id, { x: 100, y: 0 });
    expect(net.roads.size).toBe(2);
    for (const r of net.roads.values()) {
      expect(r).toMatchObject({ speedLimit: 80, quality: 0.6, lanes: 3, oneWay: true, name: 'Main' });
    }
  });

  it('keeps a one-way road flowing the same way after a split', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 200, y: 0 }, { oneWay: true });
    net.splitRoad([...net.roads.values()][0].id, { x: 100, y: 0 });
    const start = net.findNodeNear({ x: 0, y: 0 }, 0.01)!;
    const mid = net.findNodeNear({ x: 100, y: 0 }, 0.01)!;
    expect(net.roadBetween(start.id, mid.id)!.a).toBe(start.id);
  });

  it('removes junctions left without roads', () => {
    // Regression: the original left orphan intersections behind.
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    net.removeRoad([...net.roads.values()][0].id);
    expect(net.nodes.size).toBe(0);
  });

  it('merges a road back together when the branch that split it is removed', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: 0 }, { x: 0, y: 100 });
    expect(net.roads.size).toBe(3);
    const branch = net.roadBetween(net.findNodeNear({ x: 0, y: 0 }, 0.01)!.id, net.findNodeNear({ x: 0, y: 100 }, 0.01)!.id)!;
    net.removeRoad(branch.id);
    expect(net.roads.size).toBe(1);
    expect(net.nodes.size).toBe(2);
  });

  it('does not merge junctions with traffic lights', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: 0 }, { x: 0, y: 100 });
    const centre = net.findNodeNear({ x: 0, y: 0 }, 0.01)!;
    net.setControl(centre.id, 'signals');
    net.removeNode(net.findNodeNear({ x: 0, y: 100 }, 0.01)!.id);
    expect(net.roads.size).toBe(2);
  });

  it('removes a junction together with its roads', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: -100 }, { x: 0, y: 100 });
    net.removeNode(net.findNodeNear({ x: 0, y: 0 }, 0.01)!.id);
    expect(net.roads.size).toBe(0);
    expect(net.nodes.size).toBe(0);
  });

  it('refuses to move a junction across another road', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 });
    drawLine(net, { x: 0, y: 40 }, { x: 0, y: 120 });
    const tip = net.findNodeNear({ x: 0, y: 40 }, 0.01)!;
    expect(net.canMoveNode(tip.id, { x: 10, y: 60 })).toBe(true);
    expect(net.canMoveNode(tip.id, { x: 0, y: -40 })).toBe(false);
    expect(net.moveNode(tip.id, { x: 0, y: -40 })).toBe(false);
    expect(net.node(tip.id)).toMatchObject({ x: 0, y: 40 });
  });

  it('clamps road properties', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    const id = [...net.roads.keys()][0];
    net.updateRoad(id, { lanes: 99, speedLimit: 5, quality: 7 });
    expect(net.road(id)).toMatchObject({ lanes: 5, speedLimit: 20, quality: 1 });
  });

  it('only bumps the geometry revision for changes that move lanes', () => {
    const net = new Network();
    drawLine(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    const id = [...net.roads.keys()][0];
    const g = net.geometryRevision;
    net.updateRoad(id, { speedLimit: 70, name: 'X' });
    expect(net.geometryRevision).toBe(g);
    net.updateRoad(id, { lanes: 2 });
    expect(net.geometryRevision).toBe(g + 1);
  });

  it('survives a JSON round trip', () => {
    const net = new Network();
    drawLine(net, { x: -100, y: 0 }, { x: 100, y: 0 }, { name: 'A', lanes: 2 });
    drawLine(net, { x: 0, y: -100 }, { x: 0, y: 100 }, { oneWay: true });
    net.setControl(net.findNodeNear({ x: 0, y: 0 }, 0.01)!.id, 'signals');
    const copy = new Network();
    copy.load(JSON.parse(JSON.stringify(net.toJSON())));
    expect(copy.toJSON()).toEqual(net.toJSON());
    // New ids do not collide with loaded ones.
    const before = new Set([...copy.nodes.keys(), ...copy.roads.keys()]);
    const n = copy.addNode({ x: 500, y: 500 });
    expect(before.has(n.id)).toBe(false);
  });

  it('ignores broken data when loading', () => {
    const net = new Network();
    net.load({
      nodes: [
        { id: 1, x: 0, y: 0, control: 'priority', greens: [] },
        { id: 2, x: NaN, y: 0, control: 'priority', greens: [] },
      ],
      roads: [{ id: 3, a: 1, b: 2, oneWay: false, lanes: 1, speedLimit: 50, quality: 1, name: '' }],
    });
    expect(net.roads.size).toBe(0);
    expect(net.nodes.size).toBe(0);
  });
});
