import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { type Issue, MIN_OBSERVATION, findBottlenecks } from '../engine/advisor';
import type { BenchmarkResult } from '../engine/benchmark';
import { CHALLENGES, type ChallengeId, challengeById, higherIsBetter } from '../engine/challenges';
import { LINE_COLORS } from '../engine/network';
import { lineRoute } from '../render/transit';
import type { Place } from './controller';
import { fmt } from './i18n';
import { IconBus, IconClose, IconEye, IconGlobe, IconStar, IconTrash, IconTrophy } from './icons';
import { Bar, Section, Slider, Stat, useApp } from './widgets';

function Head(props: { title: string; subtitle?: string; icon?: JSX.Element; onClose: () => void }): JSX.Element {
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

function Stars({ n, size = 16 }: { n: number; size?: number }): JSX.Element {
  return (
    <span class="stars" aria-label={`${n}/3`}>
      {[0, 1, 2].map((i) => (
        <IconStar size={size} filled={i < n} />
      ))}
    </span>
  );
}

// ================================================================== public transport

export function TransitPanel(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const draft = app.state.transitDraft;
  const stopName = (id: number, i: number) => app.sim.net.stops.get(id)?.name || `${t.stopUnnamed} ${i + 1}`;
  return (
    <aside class="panel inspector">
      <Head title={t.transitTitle} icon={<span class="head-icon"><IconBus /></span>} onClose={() => app.setTool('select')} />
      <Section title={t.lineDraft}>
        {draft.length ? (
          <ol class="stop-list">
            {draft.map((id, i) => (
              <li>{stopName(id, i)}</li>
            ))}
          </ol>
        ) : (
          <p class="note">{t.draftEmpty}</p>
        )}
        <div class="btn-row">
          <button class="btn primary" disabled={draft.length < 2} onClick={() => app.createLine()}>
            {t.createLine}
          </button>
          {draft.length > 0 && (
            <button class="btn" onClick={() => app.cancelDraft()}>
              {t.cancel}
            </button>
          )}
        </div>
      </Section>
      <Section title={t.lines}>
        {app.sim.net.lines.size ? (
          <div class="chip-list">
            {[...app.sim.net.lines.values()].map((l) => (
              <button class="chip" onClick={() => app.select({ kind: 'line', id: l.id })}>
                <i style={{ background: l.color }} /> {l.name} · {l.stops.length} · {l.buses} <IconBus size={13} />
              </button>
            ))}
          </div>
        ) : (
          <p class="note">{t.noLines}</p>
        )}
      </Section>
    </aside>
  );
}

export function StopPanel({ id }: { id: number }): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const stop = app.sim.net.stops.get(id);
  if (!stop) return null;
  const lines = [...app.sim.net.lines.values()].filter((l) => l.stops.includes(id));
  const usable = app.sim.stopPlaces.get(id);
  return (
    <aside class="panel inspector">
      <Head title={stop.name || t.busStop} subtitle={`${t.busStop} #${id}`} icon={<span class="head-icon"><IconBus /></span>} onClose={() => app.select(null)} />
      <label class="field">
        <span class="field-label">{t.name}</span>
        <input class="text" value={stop.name} maxLength={40} placeholder={t.busStop} onInput={(e) => app.renameStop(id, (e.target as HTMLInputElement).value)} />
      </label>
      {usable === null && <p class="note warn">{t.stopUnreachable}</p>}
      <Section title={t.linesHere}>
        {lines.length ? (
          <div class="chip-list">
            {lines.map((l) => (
              <button class="chip" onClick={() => app.select({ kind: 'line', id: l.id })}>
                <i style={{ background: l.color }} /> {l.name}
              </button>
            ))}
          </div>
        ) : (
          <p class="note">{t.noLines}</p>
        )}
      </Section>
      <button
        class="btn"
        onClick={() => {
          app.setTool('transit');
          app.setState({ transitDraft: [...app.state.transitDraft, id] });
        }}
      >
        <IconBus size={16} /> {t.addToLine}
      </button>
      <button class="btn danger" onClick={() => app.deleteStop(id)}>
        <IconTrash size={16} /> {t.deleteStop}
      </button>
    </aside>
  );
}

export function LinePanel({ id }: { id: number }): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const line = app.sim.net.lines.get(id);
  if (!line) return null;
  const broken = lineRoute(app.sim, line).some((leg) => leg.length < 2);
  const running = app.sim.vehicles.filter((v) => v.service?.line === id);
  const passengers = running.reduce((a, v) => a + (v.service?.passengers ?? 0), 0);
  return (
    <aside class="panel inspector">
      <Head title={`${t.busLine} ${line.name}`} subtitle={`${line.stops.length} · ${t.buses}: ${line.buses}`} icon={<span class="swatch" style={{ background: line.color }} />} onClose={() => app.select(null)} />
      <label class="field">
        <span class="field-label">{t.name}</span>
        <input class="text" value={line.name} maxLength={20} onInput={(e) => app.updateLine(id, { name: (e.target as HTMLInputElement).value })} />
      </label>
      <div class="field">
        <div class="swatches" role="radiogroup">
          {LINE_COLORS.map((c) => (
            <button role="radio" aria-checked={c === line.color} class={c === line.color ? 'on' : ''} style={{ background: c }} aria-label={c} onClick={() => app.updateLine(id, { color: c })} />
          ))}
        </div>
      </div>
      <Slider label={t.buses} value={line.buses} min={0} max={12} onInput={(v) => app.updateLine(id, { buses: v })} />
      {broken && <p class="note warn">{t.stopUnreachable}</p>}
      <div class="stats-grid">
        <Stat label={t.buses} value={String(running.length)} />
        <Stat label={t.passengers} value={String(passengers)} />
      </div>
      <ol class="stop-list">
        {line.stops.map((s, i) => (
          <li>
            <button class="link" onClick={() => app.select({ kind: 'stop', id: s })}>
              {app.sim.net.stops.get(s)?.name || `${t.stopUnnamed} ${i + 1}`}
            </button>
          </li>
        ))}
      </ol>
      <button class="btn danger" onClick={() => app.deleteLine(id)}>
        <IconTrash size={16} /> {t.deleteLine}
      </button>
    </aside>
  );
}

// ================================================================== bottlenecks

function issueText(app: ReturnType<typeof useApp>, i: Issue): { title: string; desc: string } {
  const t = app.t;
  const title = t[`issue_${i.kind}` as const];
  if (i.kind === 'busyJunction') {
    const c = i.detail.control;
    return { title, desc: c === 'roundabout' ? t.issue_busyJunction_roundabout : c === 'signals' ? t.issue_busyJunction_signals : t.issue_busyJunction_other };
  }
  return { title, desc: fmt(t[`issue_${i.kind}_desc` as const], i.detail) };
}

export function BottleneckPanel(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const issues = findBottlenecks(app.sim, 6);
  app.markers = issues.map((i, k) => ({ x: i.at.x, y: i.at.y, label: String(k + 1) }));
  useEffect(
    () => () => {
      app.markers = [];
    },
    [app],
  );
  const observed = app.sim.monitor.observed;
  return (
    <aside class="panel inspector settings">
      <Head title={t.bottlenecks} subtitle={t.bottlenecksHint} onClose={() => app.setState({ panel: null })} />
      {observed < MIN_OBSERVATION ? (
        <>
          <p class="note">{t.bottlenecksWait}</p>
          <Bar value={observed / MIN_OBSERVATION} hue={200} />
        </>
      ) : issues.length === 0 ? (
        <p class="note good">{t.bottlenecksNone}</p>
      ) : (
        <ol class="issues">
          {issues.map((i, k) => {
            const { title, desc } = issueText(app, i);
            return (
              <li class="issue">
                <span class="issue-num">{k + 1}</span>
                <div>
                  <b>{title}</b>
                  <p>{desc}</p>
                  <small>
                    {fmt(t.queueOf, { n: Math.round(i.queue) })}
                    {i.wait >= 1 ? ` · ${fmt(t.waitOf, { s: Math.round(i.wait) })}` : ''}
                  </small>
                  <div class="btn-row">
                    <button class="btn small" onClick={() => app.lookAt(i.at)}>
                      <IconEye size={14} /> {t.show}
                    </button>
                    {i.fix && (
                      <button class="btn small primary" onClick={() => app.applyFix(i.fix!)}>
                        {t[`fix_${i.fix.kind}` as const]}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}

// ================================================================== compare

type Row = { label: string; pick: (r: BenchmarkResult) => number; format: (v: number) => string; higher: boolean };

export function ComparePanel(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const c = app.state.compare;
  const rows: Row[] = [
    { label: t.resultSpeed, pick: (r) => r.averageSpeed, format: (v) => `${v.toFixed(1)} ${t.kmh}`, higher: true },
    { label: t.resultThroughput, pick: (r) => r.throughput, format: (v) => v.toFixed(0), higher: true },
    { label: t.resultStopped, pick: (r) => r.stopped, format: (v) => `${Math.round(v * 100)}%`, higher: false },
    { label: t.resultWait, pick: (r) => r.maxWait, format: (v) => `${Math.round(v)} ${t.s}`, higher: false },
  ];
  if (app.sim.settings.trafficMode === 'trips') rows.splice(2, 0, { label: t.resultTrips, pick: (r) => r.tripsDone, format: (v) => v.toFixed(0), higher: true });
  const [a, b] = c.results ?? [];
  return (
    <aside class="panel inspector settings">
      <Head title={t.compare} subtitle={t.compareHint} onClose={() => app.setState({ panel: null })} />
      <div class="variant">
        <div>
          <b>{t.variantA}</b>
          <small>{c.variant ? new Date(c.variant.at).toLocaleString(app.state.lang) : t.noVariant}</small>
        </div>
        <button class="btn small" onClick={() => app.saveVariant()}>
          {t.saveVariant}
        </button>
      </div>
      {c.variant && (
        <button class="btn" onClick={() => app.restoreVariant()}>
          {t.restoreA}
        </button>
      )}
      <div class="field">
        <span class="field-label">{t.measureFor}</span>
        <div class="segmented" role="radiogroup">
          {[1, 3, 5].map((m) => (
            <button role="radio" aria-checked={c.minutes === m} class={c.minutes === m ? 'on' : ''} onClick={() => app.setState({ compare: { ...c, minutes: m } })}>
              {m} {t.min}
            </button>
          ))}
        </div>
      </div>
      <button class="btn primary" disabled={!c.variant || c.running} onClick={() => void app.runCompare()}>
        {c.running ? fmt(t.measuring, { p: Math.round(c.progress * 100) }) : t.runCompare}
      </button>
      {c.running && <Bar value={c.progress} hue={200} />}
      {a && b && (
        <table class="compare-table">
          <thead>
            <tr>
              <th />
              <th>{t.variantA}</th>
              <th>{t.currentCity}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const va = row.pick(a);
              const vb = row.pick(b);
              const change = va === 0 ? 0 : (vb - va) / Math.abs(va);
              const good = Math.abs(change) < 0.02 ? '' : (change > 0) === row.higher ? 'good' : 'bad';
              return (
                <tr>
                  <td>{row.label}</td>
                  <td>{row.format(va)}</td>
                  <td class={good}>
                    {row.format(vb)}
                    {Math.abs(change) >= 0.02 && <small> {`${change > 0 ? '+' : ''}${Math.round(change * 100)}%`}</small>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </aside>
  );
}

// ================================================================== challenges

const metricFormat = (metric: string, v: number) => (metric === 'stopped' ? `${Math.round(v * 100)}%` : v.toFixed(1));

export function ChallengePanel(): JSX.Element {
  const app = useApp();
  const t = app.t;
  const c = app.state.challenge;
  const ch = c && challengeById(c.id);
  return (
    <aside class="panel inspector settings">
      <Head title={t.challenges} subtitle={ch ? undefined : t.challengesHint} icon={<span class="head-icon"><IconTrophy /></span>} onClose={() => app.setState({ panel: null })} />
      {c && ch ? <ActiveChallenge /> : null}
      <div class="challenge-list">
        {CHALLENGES.map((x) => (
          <div class={`challenge ${c?.id === x.id ? 'current' : ''}`}>
            <div>
              <b>{t[`ch_${x.id}` as const]}</b>
              <p>{t[`ch_${x.id}_desc` as const]}</p>
              <small>
                {t.goal}: {t[`metric_${x.metric}` as const]} · {t.budget} {x.budget}
              </small>
            </div>
            <div class="challenge-side">
              <Stars n={app.state.stars[x.id] ?? 0} />
              <button class="btn small" onClick={() => void app.startChallenge(x.id as ChallengeId)}>
                {t.start}
              </button>
            </div>
          </div>
        ))}
      </div>
      <p class="note">{t.costs}</p>
    </aside>
  );
}

function ActiveChallenge(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const c = app.state.challenge!;
  const ch = challengeById(c.id);
  if (!ch) return null;
  const spent = app.challengeSpent();
  const over = spent > ch.budget;
  const better = higherIsBetter(ch.metric);
  return (
    <Section title={t[`ch_${c.id}` as const]}>
      <div class="stats-grid">
        <Stat label={t.budget} value={String(ch.budget)} />
        <Stat label={t.spent} value={String(spent)} tone={over ? 'bad' : spent > ch.budget * 0.8 ? 'warn' : 'good'} />
      </div>
      <Bar value={spent / ch.budget} hue={over ? 0 : 200} />
      <p class="note">
        {t.goal}: {t[`metric_${ch.metric}` as const]} {better ? '↑' : '↓'}
      </p>
      {c.baseline === null ? (
        <p class="note">{c.running ? `${t.measuringBaseline} ${Math.round(c.progress * 100)}%` : t.workerFailed}</p>
      ) : (
        <>
          <div class="stats-grid">
            <Stat label={t.baseline} value={metricFormat(ch.metric, c.baseline)} />
            {c.result !== null && <Stat label={t.yourCity} value={metricFormat(ch.metric, c.result)} tone={c.resultStars ? 'good' : 'warn'} />}
          </div>
          {c.targets && (
            <p class="note targets">
              {t.starsNeeded}:{' '}
              {c.targets.map((v, i) => (
                <span>
                  {'★'.repeat(i + 1)} {better ? '≥' : '≤'} {metricFormat(ch.metric, v)}
                  {i < 2 ? ' · ' : ''}
                </span>
              ))}
            </p>
          )}
          {c.resultStars !== null && (
            <div class="result-stars">
              <Stars n={c.resultStars} size={28} />
            </div>
          )}
          <button class="btn primary" disabled={c.running || over} onClick={() => void app.runChallengeTest()}>
            {c.running ? fmt(t.testing, { p: Math.round(c.progress * 100) }) : over ? t.overBudget : t.runTest}
          </button>
          {c.running && <Bar value={c.progress} hue={200} />}
        </>
      )}
      <button class="btn" onClick={() => app.leaveChallenge()}>
        {t.leaveChallenge}
      </button>
    </Section>
  );
}

/** A small card with the budget while a challenge is on and its panel is closed. */
export function ChallengeHud(): JSX.Element | null {
  const app = useApp();
  const c = app.state.challenge;
  const ch = c && challengeById(c.id);
  if (!c || !ch || app.state.panel === 'challenges') return null;
  const spent = app.challengeSpent();
  return (
    <button class="panel challenge-hud" onClick={() => app.setState({ panel: 'challenges', selection: null })}>
      <IconTrophy size={16} />
      <b>{app.t[`ch_${c.id}` as const]}</b>
      <span class={spent > ch.budget ? 'bad' : ''}>
        {spent} / {ch.budget}
      </span>
      {c.resultStars !== null && <Stars n={c.resultStars} size={14} />}
    </button>
  );
}

// ================================================================== OpenStreetMap

export function OsmDialog(): JSX.Element | null {
  const app = useApp();
  const t = app.t;
  const o = app.state.osm;
  const [query, setQuery] = useState(o.query);
  if (app.state.panel !== 'osm') return null;
  const sizes = [
    { half: 300, label: '600 m' },
    { half: 450, label: '900 m' },
    { half: 650, label: '1.3 km' },
  ];
  return (
    <div class="modal-backdrop" onClick={() => !o.busy && app.setState({ panel: null })}>
      <div class="panel modal osm" role="dialog" aria-modal="true" aria-label={t.osmTitle} onClick={(e) => e.stopPropagation()}>
        <Head title={t.osmTitle} icon={<span class="head-icon"><IconGlobe /></span>} onClose={() => app.setState({ panel: null })} />
        <p class="note">{t.osmHint}</p>
        <form
          class="search"
          onSubmit={(e) => {
            e.preventDefault();
            void app.searchPlaces(query);
          }}
        >
          <input class="text" value={query} placeholder={t.osmPlaceholder} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} disabled={o.busy !== null} />
          <button class="btn primary" type="submit" disabled={o.busy !== null || !query.trim()}>
            {t.osmSearch}
          </button>
        </form>
        <div class="field">
          <span class="field-label">{t.osmSize}</span>
          <div class="segmented" role="radiogroup">
            {sizes.map((z) => (
              <button role="radio" type="button" aria-checked={o.half === z.half} class={o.half === z.half ? 'on' : ''} onClick={() => app.setState({ osm: { ...o, half: z.half } })}>
                {z.label}
              </button>
            ))}
          </div>
        </div>
        {o.busy === 'import' && <p class="note">{t.osmLoading}</p>}
        {o.results && !o.results.length && o.busy === null && <p class="note">{t.osmNoResults}</p>}
        {o.results && o.results.length > 0 && (
          <ul class="places">
            {o.results.map((p: Place) => (
              <li>
                <span>{p.name}</span>
                <button class="btn small" disabled={o.busy !== null} onClick={() => void app.importPlace(p)}>
                  {t.osmImport}
                </button>
              </li>
            ))}
          </ul>
        )}
        <p class="note small">
          {t.osmAttribution}. {t.osmPrivacy}
        </p>
      </div>
    </div>
  );
}
