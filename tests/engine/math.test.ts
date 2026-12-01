import { describe, expect, it } from 'vitest';
import { Polyline, angleDiff, normalizeAngle, projectOnSegment, rightNormal, segmentIntersection, shareAxis } from '../../src/engine/math';

describe('angles (Y axis points down)', () => {
  it('treats a clockwise rotation as a right turn', () => {
    // Heading east, then south: on screen that is a right turn.
    expect(angleDiff(0, Math.PI / 2)).toBeCloseTo(Math.PI / 2);
    expect(angleDiff(0, -Math.PI / 2)).toBeCloseTo(-Math.PI / 2);
  });

  it('wraps into (-PI, PI]', () => {
    expect(normalizeAngle(3 * Math.PI)).toBeCloseTo(Math.PI);
    expect(normalizeAngle(-3 * Math.PI)).toBeCloseTo(Math.PI);
    expect(angleDiff(Math.PI * 0.9, -Math.PI * 0.9)).toBeCloseTo(Math.PI * 0.2);
  });

  it('points the right normal to the driver\'s right', () => {
    const n = rightNormal(0); // heading east
    expect(n.x).toBeCloseTo(0);
    expect(n.y).toBeCloseTo(1); // south
  });

  it('recognises parallel and anti-parallel directions as one axis', () => {
    expect(shareAxis(0, Math.PI, 0.1)).toBe(true);
    expect(shareAxis(0, 0.05, 0.1)).toBe(true);
    expect(shareAxis(0, Math.PI / 2, 0.1)).toBe(false);
  });
});

describe('segments', () => {
  it('finds proper intersections and rejects parallel segments', () => {
    const hit = segmentIntersection({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: -5 }, { x: 5, y: 5 });
    expect(hit?.point.x).toBeCloseTo(5);
    expect(hit?.t).toBeCloseTo(0.5);
    expect(segmentIntersection({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 1 }, { x: 10, y: 1 })).toBeNull();
  });

  it('projects a point onto a segment and clamps to its ends', () => {
    expect(projectOnSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }).distance).toBeCloseTo(3);
    expect(projectOnSegment({ x: -4, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }).t).toBe(0);
  });
});

describe('Polyline', () => {
  it('looks points and headings up by arc length', () => {
    const p = new Polyline([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ]);
    expect(p.length).toBeCloseTo(20);
    expect(p.pointAt(15)).toEqual({ x: 10, y: 5 });
    expect(p.headingAt(15)).toBeCloseTo(Math.PI / 2);
    expect(p.pointAt(-5)).toEqual({ x: 0, y: 0 });
    expect(p.pointAt(50)).toEqual({ x: 10, y: 10 });
  });
});
