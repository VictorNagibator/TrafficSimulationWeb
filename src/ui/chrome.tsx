import type { JSX } from 'preact';
import { useRef } from 'preact/hooks';
import { MAX_LANES, MAX_SPEED_LIMIT, MIN_SPEED_LIMIT } from '../engine/constants';
import type { PresetId } from '../engine/presets';
import {
  IconAlert,
  IconBus,
  IconCamera,
  IconCompare,
  IconGlobe,
  IconLayers,
  IconLink,
  IconRecord,
  IconStop,
  IconTrophy,
  IconBulldoze,
  IconCarPlus,
  IconCarX,
  IconClose,
  IconCursor,
  IconDownload,
  IconFit,
  IconHelp,
  IconLabel,
  IconMap,
  IconMinus,
  IconMoon,
  IconPause,
  IconPlay,
  IconPlus,
  IconQuality,
  IconRain,
  IconRedo,
  IconRoad,
  IconSettings,
  IconSun,
  IconTow,
  IconTraffic,
  IconTrash,
  IconUndo,
  IconUpload,
} from './icons';
import { ZONE_COLORS } from '../render/renderer';
import { fmtTime, isNight } from './panels';
import { IconButton, Segmented, Slider, Toggle, useApp } from './widgets';

const SPEEDS = [0.5, 1, 2, 4, 8];

export function TopBar(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const s = app.state;
  const night = isNight(app.sim.timeOfDay);
  const raining = app.sim.weather.raining;
  return (
    <div class="topbar">
      <div class="panel brand-group">
        <IconButton title={t.city} active={s.menu} onClick={() => app.setState({ menu: !s.menu })}>
          <IconMap />
        </IconButton>
        <div class="brand">
          <b>{t.appName}</b>
          <span>2.0</span>
        </div>
      </div>

      <div class="panel playback">
        <button class="play" title={`${s.running ? t.pause : t.play} (Space)`} aria-label={s.running ? t.pause : t.play} onClick={() => app.toggleRunning()}>
          {s.running ? <IconPause size={18} /> : <IconPlay size={18} />}
        </button>
        <div class="speeds" role="radiogroup" aria-label={t.speed}>
          {SPEEDS.map((v) => (
            <button role="radio" aria-checked={s.speed === v} class={s.speed === v ? 'on' : ''} onClick={() => app.setState({ speed: v, running: true })}>
              {v}×
            </button>
          ))}
        </div>
        <div class="clock" title={`${t.timeOfDay} · ${raining ? t.raining : t.clear}`}>
          {night ? <IconMoon size={16} /> : <IconSun size={16} />}
          <b>{fmtTime(app.sim.timeOfDay)}</b>
          {raining && <IconRain size={16} />}
        </div>
      </div>

      <div class="panel right-group">
        <IconButton title={t.overlayTraffic} kbd="T" active={s.overlay === 'traffic'} onClick={() => app.setOverlay('traffic')}>
          <IconTraffic />
        </IconButton>
        <IconButton title={t.overlayQuality} kbd="Q" active={s.overlay === 'quality'} onClick={() => app.setOverlay('quality')}>
          <IconQuality />
        </IconButton>
        <IconButton title={t.overlayZones} kbd="Z" active={s.overlay === 'zones'} onClick={() => app.setOverlay('zones')}>
          <IconLayers />
        </IconButton>
        <IconButton title={t.labels} kbd="N" active={s.labels} onClick={() => app.toggleLabels()}>
          <IconLabel />
        </IconButton>
        <span class="divider" />
        <IconButton title={t.bottlenecks} active={s.panel === 'bottlenecks'} onClick={() => app.setState({ panel: s.panel === 'bottlenecks' ? null : 'bottlenecks', selection: null })}>
          <IconAlert />
        </IconButton>
        <IconButton title={t.compare} active={s.panel === 'compare'} onClick={() => app.setState({ panel: s.panel === 'compare' ? null : 'compare', selection: null })}>
          <IconCompare />
        </IconButton>
        <IconButton title={t.challenges} active={s.panel === 'challenges'} onClick={() => app.setState({ panel: s.panel === 'challenges' ? null : 'challenges', selection: null })}>
          <IconTrophy />
        </IconButton>
        <span class="divider" />
        <IconButton title={s.recordingSince !== null ? t.stopRecording : t.record} active={s.recordingSince !== null} danger={s.recordingSince !== null} onClick={() => app.toggleRecording()}>
          {s.recordingSince !== null ? <IconStop /> : <IconRecord />}
        </IconButton>
        <IconButton title={t.screenshot} onClick={() => app.screenshot()}>
          <IconCamera />
        </IconButton>
        <span class="divider" />
        <button class="lang" title={t.language} onClick={() => app.setLang(s.lang === 'ru' ? 'en' : 'ru')}>
          {s.lang === 'ru' ? 'RU' : 'EN'}
        </button>
        <IconButton title={t.settings} active={s.panel === 'settings'} onClick={() => app.setState({ panel: s.panel === 'settings' ? null : 'settings', selection: null })}>
          <IconSettings />
        </IconButton>
        <IconButton title={t.help} kbd="?" active={s.help} onClick={() => app.setState({ help: !s.help })}>
          <IconHelp />
        </IconButton>
      </div>
    </div>
  );
}

export function CityMenu(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const file = useRef<HTMLInputElement>(null);
  if (!app.state.menu) return null;
  return (
    <div class="panel menu">
      <h3>{t.presets}</h3>
      <PresetList />
      <div class="menu-actions">
        <button class="btn" onClick={() => void app.shareLink()}>
          <IconLink size={16} /> {t.shareLink}
        </button>
        <button class="btn" onClick={() => app.setState({ panel: 'osm', menu: false, selection: null })}>
          <IconGlobe size={16} /> {t.osmTitle}
        </button>
        <button class="btn" onClick={() => app.exportFile()}>
          <IconDownload size={16} /> {t.exportFile}
        </button>
        <button class="btn" onClick={() => file.current?.click()}>
          <IconUpload size={16} /> {t.importFile}
        </button>
        <button
          class="btn danger"
          onClick={() => {
            if (confirm(t.confirmClear)) app.clearMap();
          }}
        >
          <IconTrash size={16} /> {t.clearMap}
        </button>
      </div>
      <input
        ref={file}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          if (f) void app.importFile(f);
          (e.target as HTMLInputElement).value = '';
        }}
      />
    </div>
  );
}

function PresetList(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const items: { id: PresetId; title: string; desc: string }[] = [
    { id: 'grid', title: t.presetGrid, desc: t.presetGridDesc },
    { id: 'ring', title: t.presetRing, desc: t.presetRingDesc },
    { id: 'village', title: t.presetVillage, desc: t.presetVillageDesc },
    { id: 'empty', title: t.presetEmpty, desc: t.presetEmptyDesc },
  ];
  return (
    <div class="presets">
      {items.map((p) => (
        <button class="preset" onClick={() => app.loadPreset(p.id)}>
          <PresetThumb id={p.id} />
          <span>
            <b>{p.title}</b>
            <small>{p.desc}</small>
          </span>
        </button>
      ))}
    </div>
  );
}

function PresetThumb({ id }: { id: PresetId }): JSX.Element {
  const stroke = { stroke: 'currentColor', 'stroke-width': 3, 'stroke-linecap': 'round', fill: 'none' } as const;
  return (
    <svg class="thumb" viewBox="0 0 48 48" aria-hidden="true">
      {id === 'grid' && (
        <g {...stroke}>
          <path d="M6 14h36M6 24h36M6 34h36M14 6v36M24 6v36M34 6v36" />
        </g>
      )}
      {id === 'ring' && (
        <g {...stroke}>
          <circle cx="24" cy="24" r="14" />
          <path d="M24 4v40M4 24h40" />
        </g>
      )}
      {id === 'village' && (
        <g {...stroke}>
          <path d="M4 26L44 20M20 4l4 40M8 12l14 32M34 6l6 28" />
        </g>
      )}
      {id === 'empty' && (
        <g {...stroke}>
          <path d="M24 14v20M14 24h20" />
        </g>
      )}
    </svg>
  );
}

export function Toolbar(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const s = app.state;
  return (
    <div class="panel toolbar">
      <IconButton title={t.toolSelect} kbd="V" active={s.tool === 'select'} onClick={() => app.setTool('select')}>
        <IconCursor />
      </IconButton>
      <IconButton title={t.toolRoad} kbd="R" active={s.tool === 'road'} onClick={() => app.setTool('road')}>
        <IconRoad />
      </IconButton>
      <IconButton title={t.toolTransit} kbd="B" active={s.tool === 'transit'} onClick={() => app.setTool('transit')}>
        <IconBus />
      </IconButton>
      <IconButton title={t.toolBulldoze} kbd="X" active={s.tool === 'bulldoze'} danger onClick={() => app.setTool('bulldoze')}>
        <IconBulldoze />
      </IconButton>
      <span class="divider" />
      <IconButton title={t.addCars} onClick={() => app.addVehicles(10)}>
        <IconCarPlus />
      </IconButton>
      <IconButton title={t.removeCars} onClick={() => app.removeVehicles()}>
        <IconCarX />
      </IconButton>
      <IconButton title={t.clearIncidents} onClick={() => app.sim.clearIncidents()}>
        <IconTow />
      </IconButton>
      <span class="divider" />
      <IconButton title={t.undo} kbd="Ctrl+Z" disabled={!s.canUndo} onClick={() => app.undo()}>
        <IconUndo />
      </IconButton>
      <IconButton title={t.redo} kbd="Ctrl+Y" disabled={!s.canRedo} onClick={() => app.redo()}>
        <IconRedo />
      </IconButton>
    </div>
  );
}

export function RoadToolOptions(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const s = app.state;
  if (s.tool !== 'road') return null;
  return (
    <div class="panel tool-options">
      <Segmented
        label={t.type}
        value={s.roadOneWay ? 'one' : 'two'}
        options={[
          { value: 'two', label: t.twoWay },
          { value: 'one', label: t.oneWay },
        ]}
        onChange={(v) => app.setState({ roadOneWay: v === 'one' })}
      />
      <Segmented label={t.lanes} value={s.roadLanes} options={Array.from({ length: MAX_LANES }, (_, i) => ({ value: i + 1, label: String(i + 1) }))} onChange={(v) => app.setState({ roadLanes: v })} />
      <Slider label={t.speedLimit} value={s.roadSpeed} min={MIN_SPEED_LIMIT} max={MAX_SPEED_LIMIT} step={10} format={(v) => `${v} ${t.kmh}`} onInput={(v) => app.setState({ roadSpeed: v })} />
      <Toggle label={t.gridSnap} checked={s.gridSnap} onChange={(v) => app.setGridSnap(v)} />
    </div>
  );
}

export function StatsCard(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const st = app.sim.stats;
  const history = st.history;
  const w = 180;
  const h = 38;
  const maxSpeed = Math.max(30, ...history.map((p) => p.speed));
  const points = history.length > 1 ? history : [{ speed: 0 }, { speed: 0 }];
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${((i / (points.length - 1)) * w).toFixed(1)},${(h - (p.speed / maxSpeed) * (h - 4) - 2).toFixed(1)}`).join('');
  return (
    <div class="panel stats-card">
      <div class="stats-row">
        <div>
          <span>{t.vehicles}</span>
          <b>{st.vehicles}</b>
        </div>
        <div>
          <span>{t.avgSpeed}</span>
          <b>
            {st.averageSpeed.toFixed(0)} <small>{t.kmh}</small>
          </b>
        </div>
        {app.sim.settings.trafficMode === 'trips' ? (
          <div title={`${t.tripsDone}: ${st.tripsDone}`}>
            <span>{t.avgTrip}</span>
            <b>
              {st.tripMinutes ? st.tripMinutes.toFixed(1) : '—'} <small>{t.min}</small>
            </b>
          </div>
        ) : (
          <div>
            <span>{t.throughput}</span>
            <b>{st.throughput.toFixed(0)}</b>
          </div>
        )}
      </div>
      <svg class="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
        <path d={`${path}L${w},${h}L0,${h}Z`} class="area" />
        <path d={path} class="line" />
      </svg>
      <div class="legend">
        <span>
          <i class="dot good" /> {t.moving} {st.moving}
        </span>
        <span>
          <i class="dot warn" /> {t.stopped} {st.stopped}
        </span>
        <span>
          <i class="dot bad" /> {t.incidents} {st.disabled}
        </span>
        {st.pedestrians > 0 && (
          <span>
            {t.pedestriansNow} {st.pedestrians}
          </span>
        )}
        {app.sim.settings.trafficMode === 'trips' && (
          <span title={t.peakVehicles}>
            {t.tripsDone} {st.tripsDone}
          </span>
        )}
      </div>
    </div>
  );
}

export function ZoomControls(): JSX.Element {
  const app = useApp();
  const t = app.t;
  // Scale bar: a round number of metres about 90 px long.
  const metres = 90 / app.camera.zoom;
  const nice = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find((n) => n >= metres * 0.6) ?? 1000;
  const px = nice * app.camera.zoom;
  return (
    <div class="zoom-group">
      <div class="scale" aria-hidden="true">
        <i style={{ width: `${px}px` }} />
        <span>{nice >= 1000 ? `${nice / 1000} km` : `${nice} ${t.m}`}</span>
      </div>
      <div class="panel zoom">
        <IconButton title={t.zoomIn} kbd="+" onClick={() => app.zoom(1.3)}>
          <IconPlus />
        </IconButton>
        <IconButton title={t.zoomOut} kbd="−" onClick={() => app.zoom(1 / 1.3)}>
          <IconMinus />
        </IconButton>
        <IconButton title={t.fitView} kbd="F" onClick={() => app.fit()}>
          <IconFit />
        </IconButton>
      </div>
    </div>
  );
}

export function Hint(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const s = app.state;
  const text =
    s.tool === 'road' ? (s.roadChainActive ? t.hintRoadEnd : t.hintRoadStart) : s.tool === 'bulldoze' ? t.hintBulldoze : s.tool === 'transit' ? t.hintTransit : s.selection ? null : t.hintSelect;
  if (!text || s.welcome || s.panel || s.selection) return null;
  return <div class="hint">{text}</div>;
}

export function Toasts(): JSX.Element {
  const app = useApp();
  return (
    <div class="toasts" role="status" aria-live="polite">
      {app.state.toasts.map((toast) => (
        <div class={`toast ${toast.kind}`} key={toast.id}>
          {toast.text}
        </div>
      ))}
    </div>
  );
}

export function HelpDialog(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  if (!app.state.help) return null;
  return (
    <div class="modal-backdrop" onClick={() => app.setState({ help: false })}>
      <div class="panel modal" role="dialog" aria-modal="true" aria-label={t.helpTitle} onClick={(e) => e.stopPropagation()}>
        <header class="panel-head">
          <div>
            <h2>{t.helpTitle}</h2>
          </div>
          <button class="icon-btn small" aria-label={t.close} onClick={() => app.setState({ help: false })}>
            <IconClose size={16} />
          </button>
        </header>
        <ul class="help-list">
          {t.helpBody.map((line) => (
            <li>{line}</li>
          ))}
        </ul>
        <h3>{t.shortcuts}</h3>
        <dl class="keys">
          {t.shortcutList.map(([k, v]) => (
            <>
              <dt>
                <kbd>{k}</kbd>
              </dt>
              <dd>{v}</dd>
            </>
          ))}
        </dl>
      </div>
    </div>
  );
}

export function Welcome(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  if (!app.state.welcome) return null;
  return (
    <div class="modal-backdrop soft">
      <div class="panel modal welcome" role="dialog" aria-modal="true" aria-label={t.welcomeTitle}>
        <div class="welcome-head">
          <h1>{t.welcomeTitle}</h1>
          <button class="lang" onClick={() => app.setLang(app.state.lang === 'ru' ? 'en' : 'ru')}>
            {app.state.lang === 'ru' ? 'EN' : 'RU'}
          </button>
        </div>
        <p>{t.welcomeText}</p>
        <PresetList />
      </div>
    </div>
  );
}

export function RecordingBadge(): JSX.Element | null {
  const app = useApp();
  const since = app.state.recordingSince;
  if (since === null) return null;
  const secs = Math.floor((performance.now() - since) / 1000);
  return (
    <button class="rec-badge" onClick={() => app.toggleRecording()} title={app.t.stopRecording}>
      <i /> REC {String(Math.floor(secs / 60)).padStart(2, '0')}:{String(secs % 60).padStart(2, '0')}
    </button>
  );
}

export function ZoneLegend(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  if (app.state.overlay !== 'zones') return null;
  return (
    <div class="panel zone-legend">
      <span>
        <i style={{ background: ZONE_COLORS.homes }} /> {t.zoneHomes}
      </span>
      <span>
        <i style={{ background: ZONE_COLORS.work }} /> {t.zoneWork}
      </span>
      <span>
        <i style={{ background: ZONE_COLORS.shops }} /> {t.zoneShops}
      </span>
    </div>
  );
}
