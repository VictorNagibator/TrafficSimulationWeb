import { ALL_RED_SECONDS, YELLOW_SECONDS } from './constants';
import type { Approach, Geometry } from './geometry';
import type { Network } from './network';

export type LightColor = 'green' | 'yellow' | 'red';
export type SignalStage = 'green' | 'yellow' | 'allRed';

export interface SignalState {
  phase: number;
  stage: SignalStage;
  /** Seconds spent in the current stage. */
  elapsed: number;
}

/**
 * Coordinated traffic signals. Unlike the original, where every (road, junction) pair had its own
 * independent light and a junction could show conflicting greens, a signalised junction runs one
 * plan: its approaches are grouped into phases and exactly one phase is green at a time, separated
 * by yellow and all-red clearance intervals.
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
        this.states.set(j.node.id, { phase: j.node.id % phases, stage: 'green', elapsed: (j.node.id * 3.7) % 8 });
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

  step(dt: number, net: Network, geometry: Geometry, defaultGreen: number): void {
    for (const [nodeId, st] of this.states) {
      const j = geometry.junctions.get(nodeId);
      if (!j) continue;
      const phases = Math.max(1, j.phases.length);
      st.elapsed += dt;
      if (st.stage === 'green' && st.elapsed >= this.greenFor(net, nodeId, st.phase, defaultGreen)) {
        st.stage = 'yellow';
        st.elapsed = 0;
      } else if (st.stage === 'yellow' && st.elapsed >= YELLOW_SECONDS) {
        st.stage = 'allRed';
        st.elapsed = 0;
      } else if (st.stage === 'allRed' && st.elapsed >= ALL_RED_SECONDS) {
        st.stage = 'green';
        st.elapsed = 0;
        st.phase = (st.phase + 1) % phases;
      }
    }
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
