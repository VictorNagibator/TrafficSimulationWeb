import type { NetworkJSON } from './network';
import { type CitySettings, sanitizeSettings } from './settings';
import type { Simulation } from './simulation';

export const SAVE_FORMAT = 'traffic-simulation';
export const SAVE_VERSION = 2;

export interface SaveFile {
  format: typeof SAVE_FORMAT;
  version: number;
  network: NetworkJSON;
  settings: CitySettings;
  timeOfDay?: number;
  vehicles?: number;
}

export function serialize(sim: Simulation): SaveFile {
  return {
    format: SAVE_FORMAT,
    version: SAVE_VERSION,
    network: sim.net.toJSON(),
    settings: { ...sim.settings },
    timeOfDay: sim.timeOfDay,
    vehicles: sim.vehicles.length,
  };
}

export function parseSave(text: string): SaveFile {
  const data = JSON.parse(text) as Partial<SaveFile>;
  if (!data || data.format !== SAVE_FORMAT || !data.network) throw new Error('Not a traffic simulation file');
  return {
    format: SAVE_FORMAT,
    version: Number(data.version) || SAVE_VERSION,
    network: data.network,
    settings: sanitizeSettings(data.settings),
    timeOfDay: typeof data.timeOfDay === 'number' ? data.timeOfDay % 24 : undefined,
    vehicles: typeof data.vehicles === 'number' ? Math.max(0, Math.min(2000, data.vehicles)) : undefined,
  };
}

/** Replaces the simulation's city with the saved one. Vehicles are re-created at random spots. */
export function applySave(sim: Simulation, save: SaveFile, respawnVehicles = true): void {
  sim.net.load(save.network);
  sim.settings = sanitizeSettings(save.settings);
  if (save.timeOfDay !== undefined) sim.timeOfDay = save.timeOfDay;
  sim.resetRuntime();
  if (respawnVehicles && save.vehicles) sim.addVehicles(save.vehicles);
}
