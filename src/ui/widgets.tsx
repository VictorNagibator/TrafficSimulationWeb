import type { ComponentChildren, JSX } from 'preact';
import { createContext } from 'preact';
import { useContext, useEffect, useReducer } from 'preact/hooks';
import type { App } from './controller';

export const AppContext = createContext<App>(null as unknown as App);

/** Subscribes the component to the app store and returns the app. */
export function useApp(): App {
  const app = useContext(AppContext);
  const [, force] = useReducer((x: number, _: number) => x + 1, 0);
  useEffect(() => app.subscribe(() => force(0)), [app]);
  return app;
}

export function IconButton(props: {
  title: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ComponentChildren;
  kbd?: string;
}): JSX.Element {
  return (
    <button
      class={`icon-btn${props.active ? ' active' : ''}${props.danger ? ' danger' : ''}`}
      title={props.kbd ? `${props.title} (${props.kbd})` : props.title}
      aria-label={props.title}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format?: (v: number) => string;
  onInput: (v: number) => void;
}): JSX.Element {
  const pct = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <label class="field slider">
      <span class="field-label">
        {props.label}
        <b>{props.format ? props.format(props.value) : props.value}</b>
      </span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={props.value}
        style={{ '--pct': `${pct}%` }}
        onInput={(e) => props.onInput(Number((e.target as HTMLInputElement).value))}
      />
    </label>
  );
}

export function Toggle(props: { label: string; checked: boolean; onChange: (v: boolean) => void }): JSX.Element {
  return (
    <label class="field toggle">
      <span>{props.label}</span>
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange((e.target as HTMLInputElement).checked)} />
      <i />
    </label>
  );
}

export function Segmented<T extends string | number>(props: {
  label?: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}): JSX.Element {
  return (
    <div class="field">
      {props.label && <span class="field-label">{props.label}</span>}
      <div class="segmented" role="radiogroup">
        {props.options.map((o) => (
          <button role="radio" aria-checked={o.value === props.value} class={o.value === props.value ? 'on' : ''} onClick={() => props.onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Stat(props: { label: string; value: string; tone?: 'good' | 'warn' | 'bad' }): JSX.Element {
  return (
    <div class={`stat ${props.tone ?? ''}`}>
      <span>{props.label}</span>
      <b>{props.value}</b>
    </div>
  );
}

export function Bar(props: { value: number; hue?: number }): JSX.Element {
  const v = Math.max(0, Math.min(1, props.value));
  const hue = props.hue ?? 130 * v;
  return (
    <div class="bar">
      <i style={{ width: `${v * 100}%`, background: `hsl(${hue} 70% 50%)` }} />
    </div>
  );
}

export function Section(props: { title: string; children: ComponentChildren }): JSX.Element {
  return (
    <section class="section">
      <h3>{props.title}</h3>
      {props.children}
    </section>
  );
}
