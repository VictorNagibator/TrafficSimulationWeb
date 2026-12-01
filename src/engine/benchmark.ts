import { TICK } from './constants';
import { type SaveFile, applySave } from './persistence';
import type { CitySettings } from './settings';
import { Simulation } from './simulation';

export interface BenchmarkInput {
  label: string;
  save: SaveFile;
  /** Simulated minutes to measure, after the warm-up. */
  minutes: number;
  seed: number;
  /** Settings that override the city's own (challenges fix the conditions). */
  settings?: Partial<CitySettings>;
  /** Vehicles to start with in wander mode (defaults to the count in the save). */
  vehicles?: number;
  timeOfDay?: number;
}

export interface BenchmarkSample {
  t: number;
  speed: number;
  vehicles: number;
}

export interface BenchmarkResult {
  label: string;
  samples: BenchmarkSample[];
  /** Mean of the average vehicle speed, km/h. */
  averageSpeed: number;
  /** Vehicles crossing junctions per minute. */
  throughput: number;
  /** Share of vehicles standing still, 0..1. */
  stopped: number;
  tripsDone: number;
  tripMinutes: number;
  incidents: number;
  /** Longest time any vehicle waited at a junction, seconds. */
  maxWait: number;
  vehicles: number;
}

export const WARM_UP_SECONDS = 60;

/**
 * Runs a city without drawing it and measures how well traffic flows. The same seed and settings
 * give the same run, so two variants of a city can be compared fairly. Used by the comparison
 * panel and by challenges, in a worker so the page stays responsive.
 */
export function runBenchmark(input: BenchmarkInput, progress?: (share: number) => void): BenchmarkResult {
  const sim = new Simulation(input.seed);
  applySave(sim, input.save, false);
  sim.settings = { ...sim.settings, ...(input.settings ?? {}) };
  if (input.timeOfDay !== undefined) sim.timeOfDay = input.timeOfDay;
  sim.syncGeometry();
  if (sim.settings.trafficMode === 'wander') sim.addVehicles(input.vehicles ?? input.save.vehicles ?? 0);
  else if (input.vehicles !== undefined) sim.settings.tripVehicles = input.vehicles;

  const warm = Math.round(WARM_UP_SECONDS / TICK);
  const steps = Math.round((input.minutes * 60) / TICK);
  const samples: BenchmarkSample[] = [];
  let speedSum = 0;
  let stoppedSum = 0;
  let n = 0;
  let passes = 0;
  let tripsAtStart = 0;
  let incidentsAtStart = 0;
  let maxWait = 0;
  let lastThroughputCount = 0;
  for (let i = 0; i < warm + steps; i++) {
    sim.step();
    if (i === warm) {
      tripsAtStart = sim.stats.tripsDone;
      incidentsAtStart = sim.stats.accidents + sim.stats.breakdowns;
    }
    if (i >= warm && i % 10 === 0) {
      let speed = 0;
      let stopped = 0;
      for (const v of sim.vehicles) {
        speed += v.v;
        if (v.v < 0.5 && !v.disabled) stopped++;
        if (v.waiting > maxWait) maxWait = v.waiting;
      }
      const count = sim.vehicles.length;
      speedSum += count ? (speed / count) * 3.6 : 0;
      stoppedSum += count ? stopped / count : 0;
      n++;
      if (i % 100 === 0) samples.push({ t: (i - warm) * TICK, speed: count ? (speed / count) * 3.6 : 0, vehicles: count });
    }
    if (i >= warm && i % 20 === 0) {
      // Throughput is averaged by the simulation over the last minute; sample it once a second.
      passes += sim.stats.throughput;
      lastThroughputCount++;
    }
    if (progress && i % 400 === 0) progress(i / (warm + steps));
  }
  return {
    label: input.label,
    samples,
    averageSpeed: n ? speedSum / n : 0,
    throughput: lastThroughputCount ? passes / lastThroughputCount : 0,
    stopped: n ? stoppedSum / n : 0,
    tripsDone: sim.stats.tripsDone - tripsAtStart,
    tripMinutes: sim.stats.tripMinutes,
    incidents: sim.stats.accidents + sim.stats.breakdowns - incidentsAtStart,
    maxWait,
    vehicles: sim.vehicles.length,
  };
}
