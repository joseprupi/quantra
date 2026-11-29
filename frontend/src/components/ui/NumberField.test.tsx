import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import NumberField from './NumberField';
import type { DisplayUnit } from '../../lib/units';

/** A parent that stores what the field reports, like a real form. */
function Harness({
  initial,
  unit,
  scale,
  spy,
}: {
  initial: number | null;
  unit?: DisplayUnit;
  scale?: number;
  spy?: (v: number | null) => void;
}) {
  const [value, setValue] = useState<number | null>(initial);
  return (
    <div>
      <NumberField
        aria-label="field"
        value={value}
        unit={unit}
        scale={scale}
        onChange={v => {
          spy?.(v);
          setValue(v);
        }}
      />
      <output data-testid="stored">{value === null ? 'null' : String(value)}</output>
      <button type="button">elsewhere</button>
    </div>
  );
}

function field() {
  return screen.getByLabelText('field') as HTMLInputElement;
}

describe('NumberField typed key by key', () => {
  afterEach(cleanup);

  it('keeps "2.05" while typing in percent and stores 0.0205 (not 25 %)', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" />);
    await user.click(field());
    const seen: string[] = [];
    for (const key of ['2', '.', '0', '5']) {
      await user.keyboard(key);
      seen.push(field().value);
    }
    expect(seen).toEqual(['2', '2.', '2.0', '2.05']);
    expect(screen.getByTestId('stored').textContent).toBe('0.0205');
  });

  it('keeps "0.05" and stores 0.0005', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" />);
    await user.click(field());
    await user.keyboard('0.05');
    expect(field().value).toBe('0.05');
    expect(screen.getByTestId('stored').textContent).toBe('0.0005');
  });

  it('replaces a selected value and keeps focus between keystrokes', async () => {
    const user = userEvent.setup();
    render(<Harness initial={0.03} unit="%" />);
    expect(field().value).toBe('3');
    await user.tripleClick(field());
    await user.keyboard('3');
    expect(document.activeElement).toBe(field());
    await user.keyboard('.');
    expect(document.activeElement).toBe(field());
    await user.keyboard('5');
    expect(field().value).toBe('3.5');
    expect(screen.getByTestId('stored').textContent).toBe('0.035');
  });

  it('takes more than three decimals in percent (3.1234 %)', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" />);
    await user.click(field());
    await user.keyboard('3.1234');
    expect(screen.getByTestId('stored').textContent).toBe('0.031234');
  });

  it('basis points: "12.5" stores 0.00125 without float noise on blur', async () => {
    const user = userEvent.setup();
    render(<Harness initial={0.001} unit="bp" />);
    expect(field().value).toBe('10');
    await user.tripleClick(field());
    await user.keyboard('12.5');
    expect(field().value).toBe('12.5');
    expect(screen.getByTestId('stored').textContent).toBe('0.00125');
    await user.click(screen.getByText('elsewhere'));
    expect(field().value).toBe('12.5');
  });

  it('negative numbers: "-" alone reports nothing, "-0.25" stores -0.0025', async () => {
    const spy = vi.fn();
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" spy={spy} />);
    await user.click(field());
    await user.keyboard('-');
    expect(spy).not.toHaveBeenCalled();
    expect(field().value).toBe('-');
    await user.keyboard('0.25');
    expect(screen.getByTestId('stored').textContent).toBe('-0.0025');
  });

  it('emptying the field reports null', async () => {
    const user = userEvent.setup();
    render(<Harness initial={0.04} unit="%" />);
    await user.tripleClick(field());
    await user.keyboard('{Backspace}');
    expect(field().value).toBe('');
    expect(screen.getByTestId('stored').textContent).toBe('null');
  });

  it('invalid text is flagged, not reported, and reverts on blur', async () => {
    const spy = vi.fn();
    const user = userEvent.setup();
    render(<Harness initial={0.04} unit="%" spy={spy} />);
    await user.tripleClick(field());
    await user.keyboard('4.1.2');
    // "4", "4.", "4.1" are good; "4.1." is invalid and "4.1.2" too.
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/percent/);
    expect(screen.getByTestId('stored').textContent).toBe('0.041');
    await user.click(screen.getByText('elsewhere'));
    expect(field().value).toBe('4.1');
    expect(field().getAttribute('aria-invalid')).toBeNull();
  });

  it('accepts a typed unit suffix ("4.25%")', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" />);
    await user.click(field());
    await user.keyboard('4.25%');
    expect(screen.getByTestId('stored').textContent).toBe('0.0425');
  });

  it('blur rewrites "2.50" to the canonical "2.5"', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" />);
    await user.click(field());
    await user.keyboard('2.50');
    expect(field().value).toBe('2.50');
    await user.click(screen.getByText('elsewhere'));
    expect(field().value).toBe('2.5');
  });

  it('plain numbers (no unit) are stored as typed', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} />);
    await user.click(field());
    await user.keyboard('1000000.05');
    expect(screen.getByTestId('stored').textContent).toBe('1000000.05');
  });

  it('scale={1} keeps a value held in percent as typed', async () => {
    const user = userEvent.setup();
    render(<Harness initial={null} unit="%" scale={1} />);
    await user.click(field());
    await user.keyboard('2.05');
    expect(screen.getByTestId('stored').textContent).toBe('2.05');
  });

  it('an outside change of value replaces the text', () => {
    const { rerender } = render(<NumberField aria-label="field" value={0.01} unit="%" onChange={() => {}} />);
    expect(field().value).toBe('1');
    rerender(<NumberField aria-label="field" value={0.0275} unit="%" onChange={() => {}} />);
    expect(field().value).toBe('2.75');
  });

  it('shows float-noise-free text for stored values', () => {
    render(<NumberField aria-label="field" value={0.1 + 0.2} unit="" onChange={() => {}} />);
    expect(field().value).toBe('0.3');
  });

  it('shows the unit next to the field and a range message', async () => {
    const user = userEvent.setup();
    function Bounded() {
      const [v, setV] = useState<number | null>(null);
      return <NumberField aria-label="field" value={v} unit="%" max={100} onChange={setV} />;
    }
    render(<Bounded />);
    expect(screen.getByText('%')).toBeTruthy();
    await user.click(field());
    await user.keyboard('460');
    expect(screen.getByText(/Above the maximum/)).toBeTruthy();
  });
});

describe('NumberField for required whole numbers', () => {
  afterEach(cleanup);

  it('a parent that keeps its number when the field is emptied gets it back on blur, and typing after clearing is not prefixed', async () => {
    const user = userEvent.setup();
    function Days() {
      const [v, setV] = useState<number>(2);
      return (
        <div>
          <NumberField aria-label="field" integer value={v} onChange={n => n !== null && setV(n)} />
          <output data-testid="stored">{v}</output>
          <button type="button">elsewhere</button>
        </div>
      );
    }
    render(<Days />);
    await user.tripleClick(field());
    await user.keyboard('{Backspace}');
    expect(field().value).toBe('');
    await user.keyboard('5');
    expect(field().value).toBe('5');
    expect(screen.getByTestId('stored').textContent).toBe('5');
    await user.tripleClick(field());
    await user.keyboard('{Backspace}');
    await user.click(screen.getByText('elsewhere'));
    expect(field().value).toBe('5');
    await user.tripleClick(field());
    await user.keyboard('2.5');
    expect(screen.getByRole('alert').textContent).toMatch(/whole number/);
    expect(screen.getByTestId('stored').textContent).toBe('2');
  });
});
