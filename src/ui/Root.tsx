import type { JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { CityMenu, HelpDialog, Hint, RecordingBadge, RoadToolOptions, StatsCard, Toasts, Toolbar, TopBar, Welcome, ZoneLegend, ZoomControls } from './chrome';
import type { App } from './controller';
import { JunctionPanel, RoadPanel, SettingsPanel, VehiclePanel } from './panels';
import { BottleneckPanel, ChallengeHud, ChallengePanel, ComparePanel, LinePanel, OsmDialog, StopPanel, TransitPanel } from './tools';
import { AppContext, useApp } from './widgets';

function Inspector(): JSX.Element | null {
  const app = useApp();
  const sel = app.state.selection;
  const panel = app.state.panel;
  if (panel === 'settings') return <SettingsPanel />;
  if (panel === 'bottlenecks') return <BottleneckPanel />;
  if (panel === 'compare') return <ComparePanel />;
  if (panel === 'challenges') return <ChallengePanel />;
  if (!sel) return app.state.tool === 'transit' ? <TransitPanel /> : null;
  if (sel.kind === 'road') return <RoadPanel id={sel.id} />;
  if (sel.kind === 'node') return <JunctionPanel id={sel.id} />;
  if (sel.kind === 'stop') return <StopPanel id={sel.id} />;
  if (sel.kind === 'line') return <LinePanel id={sel.id} />;
  return <VehiclePanel id={sel.id} />;
}

function Shell(): JSX.Element {
  const app = useApp();
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (canvas.current) app.mount(canvas.current);
    document.documentElement.lang = app.state.lang;
  }, [app]);
  return (
    <div class={`shell tool-${app.state.tool}`}>
      <canvas ref={canvas} class="map" aria-label={app.t.appName} />
      <TopBar />
      <CityMenu />
      <div class="left-stack">
        <Toolbar />
        <RoadToolOptions />
        <ChallengeHud />
      </div>
      <div class="right-stack">
        <Inspector />
      </div>
      <div class="bottom-left">
        <StatsCard />
      </div>
      <ZoomControls />
      <Hint />
      <Toasts />
      <RecordingBadge />
      <ZoneLegend />
      <HelpDialog />
      <OsmDialog />
      <Welcome />
    </div>
  );
}

export function Root({ app }: { app: App }): JSX.Element {
  return (
    <AppContext.Provider value={app}>
      <Shell />
    </AppContext.Provider>
  );
}
