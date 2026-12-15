import { useEffect, useState } from "react";

import { useI18n } from "../i18n";
/** A switch for an on/off setting. It only edits a draft: the setting
 * reaches the device with an Apply button (its section's, or OnOffApply's),
 * never on the flip itself. */
export function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`toggle${checked ? " on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-track" aria-hidden="true">
        <span className="toggle-thumb" />
      </span>
      <span className="toggle-text">{checked ? t("onOffOn") : t("onOffOff")}</span>
    </button>
  );
}

/** An on/off setting with its label, as a switch (Toggle): a draft until its
 * section's Apply button. */
export function SwitchRow({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className={`field onoff-row${disabled ? " disabled" : ""}`}>
      <span>{label}</span>
      <Toggle checked={checked} disabled={disabled} label={label} onChange={onChange} />
    </div>
  );
}

/** On/off with its own Apply button, for a setting with no section button
 * (an app on a device): nothing is sent until Apply. */
export function OnOffApply({
  checked,
  disabled,
  pending,
  label,
  stopPropagation,
  onApply,
}: {
  checked: boolean;
  disabled?: boolean;
  pending?: boolean;
  label: string;
  /** Inside a clickable card: keep the click from opening it. */
  stopPropagation?: boolean;
  onApply: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(checked);
  useEffect(() => setDraft(checked), [checked]);
  const stop = (event: { stopPropagation: () => void }) => {
    if (stopPropagation) event.stopPropagation();
  };
  return (
    <span className={`onoff-apply${pending ? " pending" : ""}`} onClick={stop}>
      <Toggle checked={draft} disabled={disabled || pending} label={label} onChange={setDraft} />
      <button
        type="button"
        className="button compact"
        disabled={disabled || pending || draft === checked}
        title={label}
        onClick={(event) => {
          stop(event);
          onApply(draft);
        }}
      >
        {t("onOffApply")}
      </button>
    </span>
  );
}
