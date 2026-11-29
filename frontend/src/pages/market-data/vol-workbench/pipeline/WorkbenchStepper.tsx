// The stepper above both areas of the Vol workbench (swaption and equity):
// the five steps with their status, each a link to its section. A step's
// status is the caller's (done = has a result, ready = can run, waiting =
// needs an earlier step); the reason is shown as the button's title.
import type React from 'react';
import { STEPS, stepAnchor, type StepId, type StepStatus } from './steps';

const STATUS_CLASS: Record<StepStatus, string> = {
  done: 'border-ok-line bg-ok-tint text-ok',
  ready: 'border-accent text-fg',
  waiting: 'border-line text-fg-disabled',
};

const STATUS_TEXT: Record<StepStatus, string> = { done: 'done', ready: 'ready', waiting: 'waiting' };

export default function WorkbenchStepper({
  status,
  notes = {},
  testId,
  onGo,
}: {
  status: Record<StepId, StepStatus>;
  /** Why a step waits, or what it has (shown under the label). */
  notes?: Partial<Record<StepId, string>>;
  testId: string;
  /** Called after scrolling to a step (e.g. to keep `?step=` in the address). */
  onGo?: (id: StepId) => void;
}) {
  const go = (id: StepId) => {
    document.getElementById(stepAnchor(id))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    onGo?.(id);
  };
  return (
    <nav aria-label="Workbench steps" data-testid={testId} className="py-1">
      <ol className="grid grid-cols-5 gap-2">
        {STEPS.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              onClick={() => go(s.id)}
              className={`w-full text-left rounded-lg border px-3 py-1.5 text-xs ${STATUS_CLASS[status[s.id]]}`}
              data-testid={`${testId}-${s.id}`}
              data-status={status[s.id]}
              title={notes[s.id] ?? STATUS_TEXT[status[s.id]]}
            >
              <span className="font-semibold">{s.n} {s.label}</span>
              <span className="block text-[11px] opacity-80 truncate">{notes[s.id] ?? STATUS_TEXT[status[s.id]]}</span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** A step's section: the anchor the stepper scrolls to; the body is the step's card(s). */
export function StepSection({ id, children }: { id: StepId; children: React.ReactNode }) {
  return (
    <div id={stepAnchor(id)} className="scroll-mt-24 space-y-4" data-testid={`step-section-${id}`}>
      {children}
    </div>
  );
}
