// The "Illustrated" interface's big choice buttons: one card per option, the
// chosen one filled with the accent colour (no check mark). Same behaviour as what it replaces: picking only
// changes the draft or runs the same handler, Apply stays where it was. In the
// classic interface it renders `classic` unchanged. Copy of NH Studio's
// components/callout/ChoiceSegment.tsx.
import { useRef, type ReactNode } from 'react';

import { useUiStyle } from '../../lib/uiStyle';
import './callout.css';

export type ChoiceOption<V extends string | number> = { value: V; label: ReactNode; detail?: ReactNode; disabled?: boolean };

export function ChoiceSegment<V extends string | number>({
  value,
  options,
  onChange,
  label,
  disabled,
  classic,
}: {
  value: V | null;
  options: readonly ChoiceOption<V>[];
  onChange: (value: V) => void;
  label: string;
  disabled?: boolean;
  /** What the classic interface shows instead (the old select / segmented control). */
  classic: ReactNode;
}) {
  const { uiStyle } = useUiStyle();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  if (uiStyle !== 'modern') return <>{classic}</>;
  const move = (from: number, delta: number) => {
    const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
    const next = enabled[(enabled.indexOf(from) + delta + enabled.length) % enabled.length];
    const option = next === undefined ? undefined : options[next];
    if (!option || next === undefined) return;
    onChange(option.value);
    refs.current[next]?.focus();
  };
  return (
    <div className="choice-segment" role="radiogroup" aria-label={label} style={{ gridTemplateColumns: options.length > 4 ? 'repeat(auto-fill, minmax(150px, 1fr))' : `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active || (value === null && index === 0) ? 0 : -1}
            className={`choice-option${active ? ' is-active' : ''}`}
            disabled={disabled || option.disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                event.preventDefault();
                move(index, 1);
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                event.preventDefault();
                move(index, -1);
              }
            }}
          >
            <span className="choice-text">
              <strong>{option.label}</strong>
              {option.detail ? <small>{option.detail}</small> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
