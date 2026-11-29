/**
 * The one pipeline of the Vol workbench, for swaption and equity surfaces:
 * 1 Input → 2 Fit / edit → 3 Surface → 4 Validate → 5 Save. Each step has a
 * section anchor (`#step-<id>`) and a deep-link value (`&step=<id>`).
 */
export type StepId = 'input' | 'fit' | 'surface' | 'validate' | 'save';

export interface StepDef {
  id: StepId;
  n: number;
  label: string;
}

export const STEPS: readonly StepDef[] = [
  { id: 'input', n: 1, label: 'Input' },
  { id: 'fit', n: 2, label: 'Fit / edit' },
  { id: 'surface', n: 3, label: 'Surface' },
  { id: 'validate', n: 4, label: 'Validate' },
  { id: 'save', n: 5, label: 'Save' },
];

/** `?step=` value → step id (unknown / absent: null). */
export function stepFromParam(v: string | null | undefined): StepId | null {
  return STEPS.find((s) => s.id === v)?.id ?? null;
}

export type StepStatus = 'done' | 'ready' | 'waiting';

export const stepAnchor = (id: StepId) => `step-${id}`;
