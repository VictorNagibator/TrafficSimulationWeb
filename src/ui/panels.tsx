import type { JSX } from 'preact';
import { MAX_LANES, MAX_SPEED_LIMIT, MIN_SPEED_LIMIT } from '../engine/constants';
import { daylight } from '../render/renderer';
import { IconClose, IconEye, IconSignal, IconSwap, IconTrash, IconWrench } from './icons';
import { Bar, Section, Segmented, Slider, Stat, Toggle, useApp } from './widgets';

const fmtTime = (h: number) => {
  const hh = Math.floor(h);
  const mm = Math.floor((h - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
};
export { fmtTime };

function PanelHeader(props: { title: string; subtitle?: string; onClose: () => void; icon?: JSX.Element }): JSX.Element {
  const app = useApp();
  return (
    <header class="panel-head">
      {props.icon}
      <div>
        <h2>{props.title}</h2>
        {props.subtitle && <p>{props.subtitle}</p>}
      </div>
      <button class="icon-btn small" title={app.t.close} aria-label={app.t.close} onClick={props.onClose}>
        <IconClose size={16} />
      </button>
    </header>
  );
}

export function RoadPanel({ id }: { id: number }): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const road = app.sim.net.roads.get(id);
  if (!road) return null;
  const g = app.sim.geometry.roads.get(id);
  const length = app.sim.net.roadLength(road);
  const vehicles = (g?.forward ?? []).concat(g?.backward ?? []).reduce((n, l) => n + l.vehicles.length, 0);
  const occupancy = Math.max(app.sim.congestion(id, 0), road.oneWay ? 0 : app.sim.congestion(id, 1));
  const repairing = app.sim.repairing.has(id);
  return (
    <aside class="panel inspector">
      <PanelHeader title={road.name || t.roadUnnamed} subtitle={`${t.road} #${id}`} onClose={() => app.select(null)} />
      <label class="field">
        <span class="field-label">{t.name}</span>
        <input class="text" value={road.name} maxLength={40} placeholder={t.roadUnnamed} onInput={(e) => app.updateRoad(id, { name: (e.target as HTMLInputElement).value })} />
      </label>
      <Segmented
        label={t.type}
        value={road.oneWay ? 'one' : 'two'}
        options={[
          { value: 'two', label: t.twoWay },
          { value: 'one', label: t.oneWay },
        ]}
        onChange={(v) => app.updateRoad(id, { oneWay: v === 'one' })}
      />
      {road.oneWay && (
        <button class="btn" onClick={() => app.reverseRoad(id)}>
          <IconSwap size={16} /> {t.reverse}
        </button>
      )}
      <Segmented
        label={t.lanes}
        value={road.lanes}
        options={Array.from({ length: MAX_LANES }, (_, i) => ({ value: i + 1, label: String(i + 1) }))}
        onChange={(v) => app.updateRoad(id, { lanes: v })}
      />
      <Slider label={t.speedLimit} value={road.speedLimit} min={MIN_SPEED_LIMIT} max={MAX_SPEED_LIMIT} step={10} format={(v) => `${v} ${t.kmh}`} onInput={(v) => app.updateRoad(id, { speedLimit: v })} />
      <Slider label={t.quality} value={Math.round(road.quality * 100)} min={5} max={100} format={(v) => `${v}%`} onInput={(v) => app.updateRoad(id, { quality: v / 100 })} />
      <Bar value={road.quality} />
      {repairing ? (
        <p class="note warn">
          <IconWrench size={14} /> {t.repairing}
        </p>
      ) : (
        road.quality < 0.995 && (
          <button class="btn" onClick={() => app.sim.repairRoad(id)}>
            <IconWrench size={16} /> {t.repair}
          </button>
        )
      )}
      <div class="stats-grid">
        <Stat label={t.length} value={`${Math.round(length)} ${t.m}`} />
        <Stat label={t.vehiclesOnRoad} value={String(vehicles)} />
        <Stat label={t.congestion} value={`${Math.round(occupancy * 100)}%`} tone={occupancy > 0.6 ? 'bad' : occupancy > 0.35 ? 'warn' : 'good'} />
      </div>
      <button class="btn danger" onClick={() => app.deleteRoad(id)}>
        <IconTrash size={16} /> {t.deleteRoad}
      </button>
    </aside>
  );
}

export function JunctionPanel({ id }: { id: number }): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const node = app.sim.net.nodes.get(id);
  const j = app.sim.geometry.junctions.get(id);
  if (!node || !j) return null;
  const st = app.sim.signals.state(id);
  const defaultGreen = app.sim.settings.defaultGreenSeconds;
  const remaining = app.sim.signals.remaining(app.sim.net, id, defaultGreen);
  const stageName = st ? (st.stage === 'green' ? t.stageGreen : st.stage === 'yellow' ? t.stageYellow : t.stageAllRed) : '';
  const names = (ap: (typeof j.approaches)[number]) => ap.road.name || `${t.road} #${ap.road.id}`;
  return (
    <aside class="panel inspector">
      <PanelHeader title={j.deadEnd ? t.deadEnd : t.junction} subtitle={`#${id} · ${t.roadsAtJunction}: ${j.degree}`} onClose={() => app.select(null)} />
      {!j.deadEnd && (
        <Segmented
          label={t.control}
          value={node.control}
          options={[
            { value: 'priority', label: t.controlPriority },
            { value: 'signals', label: t.controlSignals },
          ]}
          onChange={(v) => app.setControl(id, v)}
        />
      )}
      {node.control === 'signals' && st && (
        <Section title={t.phases}>
          <p class="note">{t.signalHint}</p>
          {j.phases.map((phase, i) => {
            const current = st.phase === i;
            const color = current ? (st.stage === 'green' ? 'green' : st.stage === 'yellow' ? 'yellow' : 'red') : 'red';
            const green = node.greens[i] ?? defaultGreen;
            return (
              <div class={`phase ${current ? 'current' : ''}`}>
                <div class="phase-head">
                  <span class={`lamp ${color}`} />
                  <b>
                    {t.phase} {i + 1}
                  </b>
                  <span class="phase-roads">{[...new Set(phase.map(names))].join(' · ')}</span>
                  {current && <span class="phase-time">{`${stageName} ${Math.ceil(remaining)} ${t.s}`}</span>}
                </div>
                <Slider label={t.green} value={green} min={5} max={120} format={(v) => `${v} ${t.s}`} onInput={(v) => app.setPhaseGreen(id, i, v)} />
                {!current && (
                  <button class="btn small" onClick={() => app.sim.signals.force(id, i)}>
                    <IconSignal size={14} /> {t.forceGreen}
                  </button>
                )}
              </div>
            );
          })}
        </Section>
      )}
      <button class="btn danger" onClick={() => app.deleteNode(id)}>
        <IconTrash size={16} /> {t.deleteJunction}
      </button>
    </aside>
  );
}

export function VehiclePanel({ id }: { id: number }): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const v = app.sim.vehicles.find((x) => x.id === id);
  if (!v) return null;
  let status: string;
  if (v.disabled) status = v.disabled.kind === 'accident' ? t.st_accident : t.st_breakdown;
  else if (v.connector) status = t.st_junction;
  else if (v.v > 0.5) status = t.st_driving;
  else if (v.hold && v.lane.vehicles[v.lane.vehicles.length - 1] === v) status = t[`st_${v.hold}` as const];
  else status = t.st_queue;
  const turn = v.connector?.turn ?? v.next?.turn;
  const following = app.state.following === id;
  const road = v.connector ? v.connector.to.road : v.lane.road;
  return (
    <aside class="panel inspector">
      <PanelHeader
        title={t[`kind_${v.kind}` as const]}
        subtitle={`${t.vehicle} #${id} · ${road.name || `${t.road} #${road.id}`}`}
        onClose={() => app.select(null)}
        icon={<span class="swatch" style={{ background: v.color }} />}
      />
      <div class="speedo">
        <b>{Math.round(v.v * 3.6)}</b>
        <span>{t.kmh}</span>
        <Bar value={(v.v * 3.6) / road.speedLimit} hue={200} />
      </div>
      <div class="stats-grid">
        <Stat label={t.status} value={status} tone={v.disabled ? 'bad' : v.v > 0.5 ? 'good' : 'warn'} />
        <Stat label={t.turnNext} value={turn ? t[`turn_${turn}` as const] : '—'} />
        <Stat label={t.distance} value={v.odometer > 1000 ? `${(v.odometer / 1000).toFixed(2)} km` : `${Math.round(v.odometer)} ${t.m}`} />
        <Stat label={t.speedLimit} value={`${road.speedLimit} ${t.kmh}`} />
      </div>
      {v.disabled && (
        <>
          <Bar value={v.disabled.remaining / v.disabled.total} hue={0} />
          <button class="btn" onClick={() => app.fixVehicle(id)}>
            <IconWrench size={16} /> {t.fix}
          </button>
        </>
      )}
      <button class={`btn ${following ? 'on' : ''}`} onClick={() => app.setState({ following: following ? null : id })}>
        <IconEye size={16} /> {following ? t.unfollow : t.follow}
      </button>
      <button class="btn danger" onClick={() => app.removeVehicle(id)}>
        <IconTrash size={16} /> {t.removeVehicle}
      </button>
    </aside>
  );
}

export function SettingsPanel(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const s = app.sim.settings;
  const set = app.updateSettings.bind(app);
  return (
    <aside class="panel inspector settings">
      <PanelHeader title={t.settings} onClose={() => app.setState({ panel: null })} />
      <Section title={t.settingsWorld}>
        <Slider label={t.timeOfDay} value={Math.round(app.sim.timeOfDay * 4) / 4} min={0} max={23.75} step={0.25} format={fmtTime} onInput={(v) => (app.sim.timeOfDay = v)} />
        <Toggle label={t.dayNight} checked={s.dayNightCycle} onChange={(v) => set({ dayNightCycle: v })} />
        {s.dayNightCycle && <Slider label={t.dayLength} value={s.dayLengthMinutes} min={2} max={60} onInput={(v) => set({ dayLengthMinutes: v })} />}
        <Toggle label={t.roadWear} checked={s.roadWear} onChange={(v) => set({ roadWear: v })} />
        <Toggle label={t.autoRepair} checked={s.autoRepair} onChange={(v) => set({ autoRepair: v })} />
        <button class="btn" onClick={() => app.repairAll()}>
          <IconWrench size={16} /> {t.repairAll}
        </button>
        <Slider label={t.overtaking} value={Math.round(s.laneChangeEagerness * 100)} min={0} max={100} step={5} format={(v) => `${v}%`} onInput={(v) => set({ laneChangeEagerness: v / 100 })} />
      </Section>
      <Section title={t.settingsWeather}>
        <Segmented
          value={s.weatherMode}
          options={[
            { value: 'auto', label: t.weatherAuto },
            { value: 'clear', label: t.weatherClear },
            { value: 'rain', label: t.weatherRain },
          ]}
          onChange={(v) => set({ weatherMode: v })}
        />
        {s.weatherMode === 'auto' && (
          <>
            <Slider label={t.rainChance} value={s.rainPercentPerMinute} min={0} max={50} onInput={(v) => set({ rainPercentPerMinute: v })} />
            <Slider label={t.rainDuration} value={s.rainSeconds} min={10} max={600} step={10} onInput={(v) => set({ rainSeconds: v })} />
          </>
        )}
      </Section>
      <Section title={t.settingsIncidents}>
        <Slider label={t.accidentRate} value={s.accidentPercentPerMinute} min={0} max={5} step={0.05} format={(v) => v.toFixed(2)} onInput={(v) => set({ accidentPercentPerMinute: v })} />
        <Slider label={t.breakdownRate} value={s.breakdownPercentPerMinute} min={0} max={5} step={0.05} format={(v) => v.toFixed(2)} onInput={(v) => set({ breakdownPercentPerMinute: v })} />
        <Slider label={t.accidentDuration} value={s.accidentSeconds} min={5} max={300} step={5} onInput={(v) => set({ accidentSeconds: v })} />
        <Slider label={t.breakdownDuration} value={s.breakdownSeconds} min={5} max={300} step={5} onInput={(v) => set({ breakdownSeconds: v })} />
      </Section>
      <Section title={t.settingsRoads}>
        <Slider label={t.signalGreen} value={s.defaultGreenSeconds} min={5} max={120} onInput={(v) => set({ defaultGreenSeconds: v })} />
        <Slider label={t.speedLimit} value={s.defaultSpeedLimit} min={MIN_SPEED_LIMIT} max={MAX_SPEED_LIMIT} step={10} format={(v) => `${v} ${t.kmh}`} onInput={(v) => set({ defaultSpeedLimit: v })} />
        <button class="btn" onClick={() => app.applyToAllRoads({ speedLimit: s.defaultSpeedLimit })}>
          {t.applyToAll}
        </button>
      </Section>
    </aside>
  );
}

export function isNight(hour: number): boolean {
  return daylight(hour) < 0.5;
}
