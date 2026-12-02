import { useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { Popover, Tooltip } from "radix-ui";
import type {
  ProviderContextUsage,
  ProviderControls,
  ProviderRateLimitWindow,
  ProviderSelection,
} from "./shared/provider-controls";

type PickerOption = { id: string; label: string; detail?: string; badge?: string; unavailable?: boolean };

function Picker({ name, value, detail, selected, options, disabled, empty, className, onSelect }: {
  name: string;
  value: string;
  detail: string;
  selected?: string;
  options: PickerOption[];
  disabled?: boolean;
  empty?: ReactNode;
  className?: string;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const rows = () => Array.from(pane.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const options = rows();
    if (!options.length) return;
    event.preventDefault();
    const index = options.findIndex((option) => option === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
      : (index + options.length + (event.key === "ArrowDown" ? 1 : -1)) % options.length;
    options[next]?.focus();
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger type="button" aria-label={name} className={className ? `paper-composer-control ${className}` : "paper-composer-control"} disabled={disabled}
        title={`${name} · ${value}`} onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}>
        <span>{value}</span><ChevronDownIcon aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content ref={pane} className="paper-composer-popover paper-composer-overlay" aria-label={name}
          side="top" align="start" sideOffset={5} collisionPadding={12}
          onKeyDown={onKeyDown} onOpenAutoFocus={(event) => {
            const options = rows();
            const first = options.find((option) => option.getAttribute("aria-selected") === "true") ?? options[0];
            if (first) {
              event.preventDefault();
              first.focus();
            }
          }}>
          <div className="paper-composer-popover-heading"><strong>{name}</strong><small>{detail}</small></div>
          {options.length ? (
            <div className="paper-composer-options" role="listbox" aria-label={`${name} options`}>
              {options.map((option) => (
                <button key={option.id} type="button" role="option" tabIndex={-1}
                  aria-selected={option.id === selected} aria-disabled={option.unavailable || undefined}
                  className="paper-composer-picker-option" onClick={() => {
                    if (option.unavailable) return;
                    onSelect(option.id);
                    setOpen(false);
                  }}>
                  {option.badge && <span className="paper-composer-avatar" data-role={option.id} aria-hidden="true">{option.badge}</span>}
                  <span className="paper-composer-option-label"><strong>{option.label}</strong>{option.detail && <small>{option.detail}</small>}</span>
                  {option.unavailable && <small className="paper-composer-option-badge">Unavailable</small>}
                  {option.id === selected && <CheckIcon className="paper-composer-option-check" aria-hidden="true" />}
                </button>
              ))}
            </div>
          ) : <div className="paper-composer-empty">{empty}</div>}
          <div className="paper-composer-popover-footer" aria-hidden="true">{options.length ? "↑↓ Move · Enter Select · " : ""}Esc Close</div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const capitalize = (label: string) => label.charAt(0).toUpperCase() + label.slice(1);

export function ComposerProviderControls({ controls, selection, locked, disabled, onSelect }: {
  controls?: ProviderControls;
  selection?: ProviderSelection;
  locked: boolean;
  disabled: boolean;
  onSelect: (selection: ProviderSelection) => void;
}) {
  const models = controls?.models ?? [];
  const model = models.find((item) => item.id === selection?.model) ??
    models.find((item) => item.isDefault) ?? models[0];
  const effort = selection?.model === model?.id ? selection?.effort : undefined;
  const shownEffort = effort ?? model?.defaultEffort;

  return (
    <>
      <Picker name="Provider" value="Codex" selected="codex" disabled={disabled} className="paper-composer-provider-trigger"
        detail={locked ? "This chat uses Codex" : "Choose before your first message"} options={[
          { id: "codex", label: "Codex", detail: locked ? "Current chat" : "OpenAI", badge: "C" },
          { id: "claude", label: "Claude", detail: "Claude support is unavailable in this build.", badge: "A", unavailable: true },
        ]} onSelect={() => {}} />
      {model && (
        <div className="paper-composer-model-effort">
          <Picker name="Model" value={model.label} detail="Codex" selected={selection?.model ?? model.id} disabled={disabled}
            options={models.map((item) => ({ id: item.id, label: item.label, detail: item.isDefault ? "Provider default" : undefined }))}
            onSelect={(id) => onSelect({ model: id })} />
          <Picker name="Reasoning" value={shownEffort ? capitalize(shownEffort) : "Default"} detail={model.label}
            className="paper-composer-effort-trigger" selected={effort ?? ""} disabled={disabled} options={model.efforts.length ? [
              { id: "", label: "Default", detail: "Use this model’s default" },
              ...model.efforts.map(({ id, description }) => ({ id, label: capitalize(id), detail: description })),
            ] : []} empty={<><strong>Reasoning level is managed by this model.</strong><small>Choose another model to set it manually.</small></>}
            onSelect={(id) => onSelect({ model: model.id, effort: id || undefined })} />
        </div>
      )}
    </>
  );
}

function percentLeft(usedPercent: number) {
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

export function ComposerUsageIndicator({ controls, context }: { controls?: ProviderControls; context?: ProviderContextUsage }) {
  const windows = [controls?.rateLimits?.primary, controls?.rateLimits?.secondary]
    .filter((window): window is ProviderRateLimitWindow => !!window && (!window.resetsAt || window.resetsAt * 1_000 > Date.now()));
  const contextRemaining = context && context.contextWindow > 0
    ? percentLeft(100 * context.usedTokens / context.contextWindow)
    : undefined;
  const remaining = windows.length
    ? Math.min(...windows.map((window) => percentLeft(window.usedPercent)))
    : contextRemaining;
  if (remaining === undefined) return null;
  const quota = windows.length > 0;
  const label = quota ? "Codex Usage" : "Context window";

  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button type="button" className="paper-composer-usage-button" data-kind={quota ? "usage" : "context"}
            aria-label={`${label}, ${Math.round(remaining)}% left`}>
            <span className="paper-composer-usage-ring" aria-hidden="true"
              style={{ "--composer-remaining": `${remaining}%` } as CSSProperties} />
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="paper-composer-popover paper-composer-overlay paper-composer-usage-overlay"
            side="top" align="end" sideOffset={8} collisionPadding={12}>
            <div className="paper-composer-popover-heading"><strong>{quota ? "Usage left" : "Context window"}</strong>{quota && <small>Codex</small>}</div>
            {windows.map((window, index) => {
              const left = percentLeft(window.usedPercent);
              return (
                <div key={index} className="paper-composer-meter">
                  <div><strong>{window.windowDurationMins === 7 * 24 * 60 ? "Weekly" : index === 0 ? "Current window" : "Secondary window"}</strong><strong>{Math.round(left)}% left</strong></div>
                  <progress aria-label="Usage remaining" max={100} value={left} />
                  {window.resetsAt && <small>Resets {new Date(window.resetsAt * 1_000).toLocaleString()}</small>}
                </div>
              );
            })}
            {context && contextRemaining !== undefined && (
              <div className="paper-composer-meter">
                {quota && <div><strong>Context window</strong><strong>{Math.round(contextRemaining)}% left</strong></div>}
                <small>{context.usedTokens.toLocaleString()} of {context.contextWindow.toLocaleString()} tokens used</small>
                <progress aria-label="Context remaining" max={100} value={contextRemaining} />
              </div>
            )}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
