import type { JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { CityMenu, HelpDialog, Hint, RoadToolOptions, StatsCard, Toasts, Toolbar, TopBar, Welcome, ZoomControls } from './chrome';
import type { App } from './controller';
import { JunctionPanel, RoadPanel, SettingsPanel, VehiclePanel } from './panels';
import { AppContext, useApp } from './widgets';

function Inspector(): JSX.Element | null {
  const app = useApp();
  const sel = app.state.selection;
  if (app.state.panel === 'settings') return <SettingsPanel />;
  if (!sel) return null;
  if (sel.kind === 'road') return <RoadPanel id={sel.id} />;
  if (sel.kind === 'node') return <JunctionPanel id={sel.id} />;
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
      <HelpDialog />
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
