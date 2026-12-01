import { describe, expect, it } from 'vitest';
import { ALL_RED_SECONDS, YELLOW_SECONDS } from '../../src/engine/constants';
import { crossing, quietSim, run } from '../helpers';

describe('traffic signals', () => {
  it('shows green to exactly one phase at a time, never to crossing approaches', () => {
    // Regression: the original lights were independent per road and could show conflicting greens.
    const sim = quietSim();
    const id = crossing(sim);
    sim.net.setControl(id, 'signals');
    sim.syncGeometry();
    const j = sim.geometry.junctions.get(id)!;
    for (let i = 0; i < 20 * 120; i++) {
      sim.step();
      const green = j.approaches.filter((ap) => sim.signals.colorFor(ap) !== 'red');
      const phases = new Set(green.map((ap) => ap.phase));
      expect(phases.size).toBeLessThanOrEqual(1);
    }
  });

  it('cycles green, yellow, all red, then the next phase', () => {
    const sim = quietSim();
    const id = crossing(sim);
    sim.net.setControl(id, 'signals');
    sim.net.setPhaseGreen(id, 0, 10);
    sim.net.setPhaseGreen(id, 1, 10);
    sim.syncGeometry();
    sim.signals.force(id, 0);
    run(sim, 9.9);
    expect(sim.signals.state(id)).toMatchObject({ phase: 0, stage: 'green' });
    run(sim, 0.2);
    expect(sim.signals.state(id)?.stage).toBe('yellow');
    run(sim, YELLOW_SECONDS);
    expect(sim.signals.state(id)?.stage).toBe('allRed');
    run(sim, ALL_RED_SECONDS);
    expect(sim.signals.state(id)).toMatchObject({ phase: 1, stage: 'green' });
  });

  it('can be forced to a phase', () => {
    const sim = quietSim();
    const id = crossing(sim);
    sim.net.setControl(id, 'signals');
    sim.syncGeometry();
    sim.signals.force(id, 1);
    expect(sim.signals.state(id)).toMatchObject({ phase: 1, stage: 'green', elapsed: 0 });
  });

  it('drops the signal state when the lights are removed', () => {
    const sim = quietSim();
    const id = crossing(sim);
    sim.net.setControl(id, 'signals');
    sim.syncGeometry();
    expect(sim.signals.state(id)).toBeDefined();
    sim.net.setControl(id, 'priority');
    sim.syncGeometry();
    expect(sim.signals.state(id)).toBeUndefined();
  });
});
