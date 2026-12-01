import { ALL_RED_SECONDS, MAX_PHASE_SECONDS, YELLOW_SECONDS } from './constants';
import type { Approach, Geometry, Junction } from './geometry';
import type { Network, NodeData } from './network';

export type LightColor = 'green' | 'yellow' | 'red';
export type SignalStage = 'green' | 'yellow' | 'allRed';

export interface SignalState {
  phase: number;
  stage: SignalStage;
  /** Seconds spent in the current stage. */
  elapsed: number;
  /** Adaptive signals: seconds since a vehicle last approached on green. */
  idle: number;
}

/** Shortest green an adaptive signal gives a phase, seconds. */
export const ADAPTIVE_MIN_GREEN = 7;
/** An adaptive green ends after this long without vehicles approaching it, seconds. */
const GAP_OUT = 2.5;
/** Distance before the stop line where vehicles count as approaching the signal, metres. */
const DETECTOR = 45;

/**
 * Coordinated traffic signals. Unlike the original, where every (road, junction) pair had its own
 * independent light and a junction could show conflicting greens, a signalised junction runs one
 * plan: its approaches are grouped into phases and exactly one phase is green at a time, separated
 * by yellow and all-red clearance intervals.
 *
 * A plan is one of three kinds:
 * - fixed time: every phase gets its configured green in turn;
 * - coordinated: a fixed-time plan locked to the city clock with an offset, so that neighbouring
 *   signals open one after another as a platoon drives along (a green wave);
 * - adaptive: detectors before the stop lines extend a green while traffic keeps arriving, end it
 *   early when the approach empties and skip phases nobody is waiting for.
 */
export class SignalController {
  private readonly states = new Map<number, SignalState>();

  /** Creates or drops signal state to match the junctions that currently have signals. */
  sync(net: Network, geometry: Geometry): void {
    for (const id of [...this.states.keys()]) {
      const node = net.nodes.get(id);
      if (!node || node.control !== 'signals') this.states.delete(id);
    }
    for (const j of geometry.junctions.values()) {
      if (j.node.control !== 'signals') continue;
      const existing = this.states.get(j.node.id);
      const phases = Math.max(1, j.phases.length);
      if (existing) {
        if (existing.phase >= phases) {
          existing.phase = 0;
          existing.stage = 'green';
          existing.elapsed = 0;
        }
      } else {
        // Stagger the start of new signals a little so a fresh grid does not switch in lockstep.
        this.states.set(j.node.id, { phase: j.node.id % phases, stage: 'green', elapsed: (j.node.id * 3.7) % 8, idle: 0 });
      }
    }
  }

  state(nodeId: number): SignalState | undefined {
    return this.states.get(nodeId);
  }

  greenFor(net: Network, nodeId: number, phase: number, fallback: number): number {
    const g = net.nodes.get(nodeId)?.greens[phase];
    return typeof g === 'number' && g > 0 ? g : fallback;
  }

  /**
   * Advances every signal. `calls` are junctions where pedestrians are waiting to cross: an
   * adaptive signal resting in green ends the green for them too.
   */
  step(dt: number, net: Network, geometry: Geometry, defaultGreen: number, time = 0, calls?: Set<number>): void {
    for (const [nodeId, st] of this.states) {
      const j = geometry.junctions.get(nodeId);
      if (!j) continue;
      const node = j.node;
      const phases = Math.max(1, j.phases.length);
      if (node.offset !== undefined && node.signalMode !== 'adaptive') {
        this.followClock(st, node, phases, defaultGreen, time);
        continue;
      }
      st.elapsed += dt;
      const adaptive = node.signalMode === 'adaptive';
      if (st.stage === 'green') {
        const green = this.greenFor(net, nodeId, st.phase, defaultGreen);
        if (!adaptive) {
          if (st.elapsed >= green) this.toStage(st, 'yellow');
          continue;
        }
        st.idle = arriving(j, st.phase) ? 0 : st.idle + dt;
        if (st.elapsed < ADAPTIVE_MIN_GREEN) continue;
        const others = j.phases.some((_, k) => k !== st.phase && waiting(j, k)) || (calls?.has(nodeId) ?? false);
        // Nobody else is waiting: rest in green. Otherwise give way when the approach has emptied,
        // when the planned green is over, unless this queue is clearly the longest, and in any case
        // once the green has run well past its plan.
        if (!others) continue;
        if (st.idle >= GAP_OUT || st.elapsed >= Math.min(MAX_PHASE_SECONDS, green * 1.6)) this.toStage(st, 'yellow');
        else if (st.elapsed >= green) {
          const mine = queued(j, st.phase);
          const theirs = Math.max(...j.phases.map((_, k) => (k === st.phase ? 0 : queued(j, k))));
          if (mine < theirs * 1.5 + 1) this.toStage(st, 'yellow');
        }
      } else if (st.stage === 'yellow' && st.elapsed >= YELLOW_SECONDS) {
        this.toStage(st, 'allRed');
      } else if (st.stage === 'allRed' && st.elapsed >= ALL_RED_SECONDS) {
        let next = (st.phase + 1) % phases;
        if (adaptive) {
          // Skip phases nobody is waiting for.
          for (let k = 1; k <= phases; k++) {
            const p = (st.phase + k) % phases;
            if (waiting(j, p)) {
              next = p;
              break;
            }
          }
        }
        st.phase = next;
        st.idle = 0;
        this.toStage(st, 'green');
      }
    }
  }

  private toStage(st: SignalState, stage: SignalStage): void {
    st.stage = stage;
    st.elapsed = 0;
  }

  /** Coordinated plans: the stage follows from the city clock and the offset alone. */
  private followClock(st: SignalState, node: NodeData, phases: number, defaultGreen: number, time: number): void {
    const plan = planOf(node, phases, defaultGreen);
    let pos = mod(time - (node.offset ?? 0), plan.cycle);
    for (let k = 0; k < phases; k++) {
      const g = plan.greens[k];
      st.phase = k;
      if (pos < g) return this.setStage(st, 'green', pos);
      pos -= g;
      if (pos < YELLOW_SECONDS) return this.setStage(st, 'yellow', pos);
      pos -= YELLOW_SECONDS;
      if (pos < ALL_RED_SECONDS || k === phases - 1) return this.setStage(st, 'allRed', Math.min(pos, ALL_RED_SECONDS));
      pos -= ALL_RED_SECONDS;
    }
  }

  private setStage(st: SignalState, stage: SignalStage, elapsed: number): void {
    st.stage = stage;
    st.elapsed = elapsed;
  }

  /** Seconds left in the current stage. */
  remaining(net: Network, nodeId: number, defaultGreen: number): number {
    const st = this.states.get(nodeId);
    if (!st) return 0;
    const total = st.stage === 'green' ? this.greenFor(net, nodeId, st.phase, defaultGreen) : st.stage === 'yellow' ? YELLOW_SECONDS : ALL_RED_SECONDS;
    return Math.max(0, total - st.elapsed);
  }

  /** Switches a junction straight to the green of the given phase. */
  force(nodeId: number, phase: number): void {
    const st = this.states.get(nodeId);
    if (!st) return;
    st.phase = phase;
    st.stage = 'green';
    st.elapsed = 0;
    st.idle = 0;
  }

  /** The colour shown to an approach, or null when the junction has no signals. */
  colorFor(approach: Approach): LightColor | null {
    const st = this.states.get(approach.node);
    if (!st) return null;
    if (approach.phase !== st.phase) return 'red';
    if (st.stage === 'green') return 'green';
    if (st.stage === 'yellow') return 'yellow';
    return 'red';
  }

  clear(): void {
    this.states.clear();
  }
}

const mod = (a: number, m: number) => ((a % m) + m) % m;

/** Greens and cycle length of a fixed-time plan. */
export function planOf(node: NodeData, phases: number, defaultGreen: number): { greens: number[]; cycle: number; starts: number[] } {
  const greens: number[] = [];
  const starts: number[] = [];
  let cycle = 0;
  for (let k = 0; k < phases; k++) {
    const g = node.greens[k];
    const green = typeof g === 'number' && g > 0 ? g : defaultGreen;
    greens.push(green);
    starts.push(cycle);
    cycle += green + YELLOW_SECONDS + ALL_RED_SECONDS;
  }
  return { greens, cycle: Math.max(cycle, 1), starts };
}

/** A vehicle is moving towards the stop line of a phase (detector occupied). */
function arriving(j: Junction, phase: number): boolean {
  for (const ap of j.phases[phase] ?? []) {
    for (const lane of ap.lanes) {
      for (let i = lane.vehicles.length - 1; i >= 0; i--) {
        const v = lane.vehicles[i];
        if (lane.length - v.s > DETECTOR) break;
        if (v.v > 0.5 && !v.disabled) return true;
      }
    }
  }
  return false;
}

/** Vehicles within the detector zone of a phase. */
function queued(j: Junction, phase: number): number {
  let n = 0;
  for (const ap of j.phases[phase] ?? []) {
    for (const lane of ap.lanes) {
      for (let i = lane.vehicles.length - 1; i >= 0; i--) {
        if (lane.length - lane.vehicles[i].s > DETECTOR) break;
        n++;
      }
    }
  }
  return n;
}

/** Someone is waiting at (or about to reach) the stop line of a phase. */
function waiting(j: Junction, phase: number): boolean {
  for (const ap of j.phases[phase] ?? []) {
    for (const lane of ap.lanes) {
      const v = lane.vehicles[lane.vehicles.length - 1];
      if (v && !v.disabled && lane.length - v.s < DETECTOR) return true;
    }
  }
  return false;
}
