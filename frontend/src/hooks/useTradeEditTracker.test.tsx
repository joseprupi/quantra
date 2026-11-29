import { describe, it, expect, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, cleanup, renderHook, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useTradeEditTracker, useLoadedTradeGuard, shouldPriceByReference } from './useTradeEditTracker';

function Harness() {
  const { edited, markEdited, markClean, editCaptureProps } = useTradeEditTracker();
  // The product pages' field pattern: a functional updater reading e.target.
  const [leg, setLeg] = useState({ notional: 5 });
  const [freq, setFreq] = useState('A');
  const [rows, setRows] = useState(0);
  return (
    <main {...editCaptureProps}>
      <div data-trade-edit-ignore>
        <input aria-label="name" defaultValue="" />
      </div>
      <input
        aria-label="notional"
        type="number"
        value={leg.notional}
        onChange={(e) => setLeg((p) => ({ ...p, notional: parseFloat(e.target.value) || 0 }))}
      />
      <select aria-label="freq" value={freq} onChange={(e) => setFreq(e.target.value)}><option>A</option><option>Q</option></select>
      <button type="button" onClick={() => { setRows((n) => n + 1); markEdited(); }}>add row {rows}</button>
      <button type="button" onClick={markClean}>save</button>
      <span data-testid="state">{edited ? 'edited' : 'clean'}</span>
    </main>
  );
}

const flush = () => act(async () => {});

describe('useTradeEditTracker', () => {
  afterEach(() => cleanup());

  it('starts clean; input and select edits mark it edited; save cleans it', async () => {
    render(<Harness />);
    expect(screen.getByTestId('state')).toHaveTextContent('clean');
    fireEvent.change(screen.getByLabelText('notional'), { target: { value: '6' } });
    await flush();
    expect(screen.getByTestId('state')).toHaveTextContent('edited');
    fireEvent.click(screen.getByText('save'));
    await flush();
    expect(screen.getByTestId('state')).toHaveTextContent('clean');
    fireEvent.change(screen.getByLabelText('freq'), { target: { value: 'Q' } });
    await flush();
    expect(screen.getByTestId('state')).toHaveTextContent('edited');
  });

  it('the FIRST edit after load / save is kept (functional updater reading e.target)', async () => {
    // Native input event outside act(), like a browser (Playwright fill): the
    // field's updater must still see the new value. NOTE: jsdom does not
    // reproduce the browser race this guards (it passes with a synchronous
    // setEdited too); the discriminating check is e2e/full/70-audit (amend
    // right after save).
    const typeNative = async (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    };
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      render(<Harness />);
      const input = screen.getByLabelText('notional') as HTMLInputElement;
      await typeNative(input, '6');
      expect(input).toHaveValue(6);
      fireEvent.click(screen.getByText('save'));
      await new Promise((r) => setTimeout(r, 0));
      await typeNative(input, '7');
      expect(input).toHaveValue(7);
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  it('ignores edits inside [data-trade-edit-ignore] (name / reason / As-Of)', async () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'renamed' } });
    await flush();
    expect(screen.getByTestId('state')).toHaveTextContent('clean');
  });

  it('button-driven edits mark it through markEdited', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByText(/add row/));
    await flush();
    expect(screen.getByTestId('state')).toHaveTextContent('edited');
  });

  it('shouldPriceByReference: saved and unedited only', () => {
    expect(shouldPriceByReference('id-1', false)).toBe(true);
    expect(shouldPriceByReference('id-1', true)).toBe(false);
    expect(shouldPriceByReference(undefined, false)).toBe(false);
    expect(shouldPriceByReference('', false)).toBe(false);
  });
});

describe('useLoadedTradeGuard', () => {
  it('hydrates a trade once; a save marks it held so the post-save navigation does not re-hydrate', () => {
    const { result } = renderHook(() => useLoadedTradeGuard());
    expect(result.current.shouldHydrate('a')).toBe(true);
    expect(result.current.shouldHydrate('a')).toBe(false); // e.g. As-Of change re-ran the effect
    result.current.markHeld('new-id');                       // just saved under a new id
    expect(result.current.shouldHydrate('new-id')).toBe(false);
    expect(result.current.shouldHydrate('b')).toBe(true);    // a different trade loads
    expect(result.current.shouldHydrate('a')).toBe(true);    // and back again
    result.current.release('a');                             // cancelled before applying
    expect(result.current.shouldHydrate('a')).toBe(true);
  });
});
