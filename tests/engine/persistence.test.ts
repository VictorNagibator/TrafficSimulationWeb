import { describe, expect, it } from 'vitest';
import { applySave, parseSave, serialize } from '../../src/engine/persistence';
import { PRESETS } from '../../src/engine/presets';
import { Simulation } from '../../src/engine/simulation';

describe('saving and loading', () => {
  it('restores the city, settings and number of vehicles', () => {
    const sim = new Simulation(1);
    PRESETS.ring.build(sim.net);
    sim.syncGeometry();
    sim.addVehicles(40);
    sim.settings.rainSeconds = 123;
    const text = JSON.stringify(serialize(sim));

    const copy = new Simulation(2);
    applySave(copy, parseSave(text));
    expect(copy.net.toJSON()).toEqual(sim.net.toJSON());
    expect(copy.settings.rainSeconds).toBe(123);
    expect(copy.vehicles).toHaveLength(40);
  });

  it('rejects files that are not cities', () => {
    expect(() => parseSave('{"hello":1}')).toThrow();
    expect(() => parseSave('not json')).toThrow();
  });

  it('sanitises settings from a file', () => {
    const save = parseSave(JSON.stringify({ format: 'traffic-simulation', version: 2, network: { nodes: [], roads: [] }, settings: { rainPercentPerMinute: 1e9, defaultLanes: -4, weatherMode: 'hail' } }));
    expect(save.settings.rainPercentPerMinute).toBe(100);
    expect(save.settings.defaultLanes).toBe(1);
    expect(save.settings.weatherMode).toBe('auto');
  });
});
