// The trade page frame: price bar, pricing context (As-Of follow / own date /
// snapshot lock), dated pickers, flows card and the title bar's trade variant.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useRef } from 'react';
import '@testing-library/jest-dom/vitest';

const { snapshotListMock } = vi.hoisted(() => ({ snapshotListMock: vi.fn() }));
vi.mock('../../../lib/api/portfolio', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/api/portfolio')>();
  return { ...actual, marketSnapshots: { ...actual.marketSnapshots, list: snapshotListMock } };
});
vi.mock('../HistoryPanel', () => ({ default: () => <div data-testid="history-stub" /> }));
vi.mock('../ValuationsPanel', () => ({ default: (p: { entityId: string; refreshKey?: unknown }) => <div data-testid="valuations-stub" data-id={p.entityId} data-refresh={String(p.refreshKey)} /> }));

import PriceBar from './PriceBar';
import PricingContextCard from './PricingContextCard';
import { useTradeAsOf } from './useTradeAsOf';
import DatedSelect from './DatedSelect';
import FlowsCard from './FlowsCard';
import { FieldGrid, TradeLayout } from './layout';
import { ScheduleFields } from './ScheduleFields';
import EditorFrame, { type EditorFrameController } from '../../entity/EditorFrame';
import { __resetSnapshotCacheForTests } from '../MarketSnapshotSelect';
import { setAsOfDate } from '../../../lib/asOfDate';

beforeEach(() => {
  __resetSnapshotCacheForTests();
  snapshotListMock.mockResolvedValue({
    ok: true,
    data: { items: [{ id: 'snap-1', name: 'EOD', as_of: '2026-11-13', status: 'frozen' }], page: { has_more: false } },
    duration_ms: 1,
  });
  setAsOfDate('2026-11-19');
});
afterEach(cleanup);

describe('PriceBar', () => {
  it('one Price button; disabled with the listed reasons while inputs are missing', () => {
    const onPrice = vi.fn();
    render(<MemoryRouter><PriceBar onPrice={onPrice} loading={false} blockers={['Choose a discount curve.']} /></MemoryRouter>);
    const button = screen.getByRole('button', { name: 'Price' });
    expect(button).toBeDisabled();
    expect(screen.getByTestId('price-blockers')).toHaveTextContent('Choose a discount curve.');
    expect(screen.getByTestId('price-bar-reason')).toHaveTextContent('Fix the inputs listed below');
  });

  it('disabled with the pre-flight reason while a date check holds', () => {
    render(<MemoryRouter><PriceBar onPrice={() => undefined} loading={false} heldReason="An input is dated after the As-Of." /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Price' })).toBeDisabled();
    expect(screen.getByTestId('price-bar-reason')).toHaveTextContent('An input is dated after the As-Of.');
  });

  it('shows the last run: timing, request id, Copy, View trace, Request JSON', () => {
    const onPrice = vi.fn();
    render(
      <MemoryRouter>
        <PriceBar onPrice={onPrice} loading={false} durationMs={42.4} requestId="rid/1" pricedAt={new Date()} lastRequest={{ a: 1 }} unsavedEdits />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Price' }));
    expect(onPrice).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('price-bar-timing')).toHaveTextContent('42 ms');
    expect(screen.getByTestId('pricing-request-id')).toHaveTextContent('rid/1');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View trace' })).toHaveAttribute('href', '/investigate?request_id=rid%2F1');
    expect(screen.getByTestId('price-bar-request-json')).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-edits-note')).toBeInTheDocument();
  });

  it('says Pricing… while a run is in flight', () => {
    render(<MemoryRouter><PriceBar onPrice={() => undefined} loading /></MemoryRouter>);
    expect(screen.getByTestId('price-button')).toHaveTextContent('Pricing…');
    expect(screen.getByTestId('price-button')).toBeDisabled();
  });
});

function ContextHarness({ ownDate }: { ownDate?: string }) {
  const asOf = useTradeAsOf(ownDate);
  return (
    <MemoryRouter>
      <PricingContextCard asOf={asOf} preflight={<p>preflight here</p>} />
      <output data-testid="priced-as-of">{asOf.asOf}</output>
    </MemoryRouter>
  );
}

describe('Pricing context: As-Of', () => {
  it('follows the workspace date by default: locked, mirrors the header', async () => {
    render(<ContextHarness />);
    await act(async () => {});
    const field = screen.getByLabelText('As-Of date');
    expect(field).toBeDisabled();
    expect(field).toHaveValue('2026-11-19');
    act(() => setAsOfDate('2026-11-18'));
    expect(screen.getByLabelText('As-Of date')).toHaveValue('2026-11-18');
    expect(screen.getByTestId('pricing-context-preflight')).toHaveTextContent('preflight here');
  });

  it('untick "Follow workspace date": the trade keeps its own date, the header does not change it', async () => {
    render(<ContextHarness />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('trade-asof-follow'));
    const field = screen.getByLabelText('As-Of date');
    expect(field).toBeEnabled();
    fireEvent.change(field, { target: { value: '2026-10-01' } });
    expect(screen.getByTestId('priced-as-of')).toHaveTextContent('2026-10-01');
    act(() => setAsOfDate('2026-11-17'));
    expect(screen.getByTestId('priced-as-of')).toHaveTextContent('2026-10-01');
  });

  it('a deep link with its own date starts unfollowed on that date', async () => {
    render(<ContextHarness ownDate="2026-10-22" />);
    await act(async () => {});
    expect(screen.getByTestId('trade-asof-follow')).not.toBeChecked();
    expect(screen.getByLabelText('As-Of date')).toHaveValue('2026-10-22');
  });

  it('a market snapshot locks the As-Of to its date', async () => {
    render(<ContextHarness />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('trade-asof-follow'));
    fireEvent.change(screen.getByTestId('pricing-snapshot'), { target: { value: 'snap-1' } });
    expect(screen.getByLabelText('As-Of date')).toBeDisabled();
    expect(screen.getByTestId('priced-as-of')).toHaveTextContent('2026-11-13');
  });
});

describe('DatedSelect', () => {
  const options = [
    { id: 'late', label: 'Late surface', date: '2026-12-01' },
    { id: 'ok', label: 'Good surface', date: '2026-11-01' },
    { id: 'undated', label: 'No date' },
  ];
  it('lists entries dated on or before the As-Of first; later ones last, greyed, with the reason', () => {
    render(<DatedSelect id="d" value="" onChange={() => undefined} options={options} asOf="2026-11-19" />);
    const texts = Array.from(document.querySelectorAll('#d option')).map(o => o.textContent);
    expect(texts).toEqual(['Select…', 'Good surface · 2026-11-01', 'No date', 'Late surface · 2026-12-01 (dated 2026-12-01, after the As-Of 2026-11-19)']);
    expect(document.querySelector('#d option[value="late"]')).toHaveClass('text-fg-disabled');
  });
  it('exact-date entries (commodity prices) grey every other date', () => {
    render(<DatedSelect id="e" value="" onChange={() => undefined} options={options.slice(0, 2)} asOf="2026-11-01" exactDate />);
    expect(document.querySelector('#e option[value="late"]')?.textContent).toContain('prices only on 2026-12-01');
    expect(document.querySelector('#e option[value="ok"]')).not.toHaveClass('text-fg-disabled');
  });
});

describe('FlowsCard', () => {
  it('Leg tabs switch the table; one leg has no tabs', () => {
    const legs = [
      { key: 'fixed', label: 'Fixed leg', flows: [{ payment_date: '2027-01-01', amount: 10 }] },
      { key: 'floating', label: 'Floating leg', flows: [{ payment_date: '2027-07-01', amount: 20 }] },
    ];
    const { rerender } = render(<FlowsCard legs={legs} fileName="f" />);
    expect(screen.getByText('2027-01-01')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Floating leg' }));
    expect(screen.getByText('2027-07-01')).toBeInTheDocument();
    rerender(<FlowsCard legs={legs.slice(0, 1)} fileName="f" />);
    expect(screen.queryByRole('tab')).toBeNull();
  });
});

describe('ScheduleFields and TradeLayout', () => {
  it('the tenor picker keeps the tenor when the start moves', () => {
    const onChange = vi.fn();
    render(
      <FieldGrid>
        <ScheduleFields idPrefix="s" tenor value={{ start: '2026-01-15', end: '2031-01-15', calendar: 'TARGET' }} onChange={onChange} />
      </FieldGrid>,
    );
    expect(screen.getByLabelText('Tenor')).toHaveValue('5');
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-02-16' } });
    expect(onChange).toHaveBeenCalledWith({ start: '2026-02-16', end: '2031-02-16' });
    expect(screen.getByLabelText('Calendar')).toHaveValue('TARGET');
    expect(screen.queryByLabelText('Frequency')).toBeNull();
  });

  it('lays out inputs, results and the detail row', () => {
    render(<TradeLayout inputs={<p>in</p>} results={<p>out</p>} detail={<p>flows</p>} />);
    expect(within(screen.getByTestId('trade-inputs')).getByText('in')).toBeInTheDocument();
    expect(within(screen.getByTestId('trade-results')).getByText('out')).toBeInTheDocument();
    expect(within(screen.getByTestId('trade-detail')).getByText('flows')).toBeInTheDocument();
  });
});

function FrameHarness({ isNew = false, dirty = false, savedId = null }: { isNew?: boolean; dirty?: boolean; savedId?: string | null }) {
  const leaveAllowed = useRef(false);
  const c: EditorFrameController = {
    status: 'ready',
    thing: 'IR swap',
    listPath: '/products/ir-swap',
    isNew,
    dirty,
    lastSavedAt: null,
    savedName: isNew ? '' : 'My swap',
    name: 'My swap',
    setName: () => undefined,
    reason: '',
    setReason: () => undefined,
    saving: false,
    save: () => undefined,
    saveAs: async () => true,
    rename: async () => true,
    revert: () => undefined,
    remove: async () => true,
    error: null,
    clearError: () => undefined,
    reload: () => undefined,
    leaveAllowed,
  };
  return (
    <MemoryRouter>
      <EditorFrame
        controller={c}
        listLabel="IR swaps"
        kindLabel="IR swap"
        trade={{ onDuplicate: () => undefined, onDownload: () => undefined, requestId: 'rid-9', pricedAt: new Date() }}
        history={{ entityPath: '/v1/swaps/ir', entityId: savedId }}
        valuations={{ entityPath: '/v1/swaps/ir', entityId: savedId, refreshKey: 7 }}
      >
        <p>body</p>
      </EditorFrame>
    </MemoryRouter>
  );
}

describe('Title bar (trade variant)', () => {
  it('status New / Edited since save / Saved, the Priced chip, Save and Save as… buttons', () => {
    const { rerender } = render(<FrameHarness isNew />);
    expect(screen.getByTestId('entity-status')).toHaveTextContent('New');
    expect(screen.getByTestId('trade-priced-at')).toHaveTextContent(/^Priced /);
    expect(screen.getByTestId('entity-save')).toHaveTextContent('Save');
    expect(screen.getByTestId('entity-save-as')).toHaveTextContent('Save as…');
    expect(screen.getByText('Back to IR swaps')).toBeInTheDocument();
    rerender(<FrameHarness dirty />);
    expect(screen.getByTestId('entity-status')).toHaveTextContent('Edited since save');
    rerender(<FrameHarness />);
    expect(screen.getByTestId('entity-status')).toHaveTextContent(/^Saved/);
  });

  it('the ⋯ menu lists the trade actions in a fixed order', () => {
    render(<FrameHarness dirty />);
    fireEvent.click(screen.getByTestId('entity-menu'));
    const items = screen.getAllByRole('menuitem').map(i => i.textContent);
    expect(items).toEqual(['Duplicate', 'Rename…', 'Download JSON', 'Copy request id', 'View trace', 'History', 'Valuations', 'Discard changes', 'Delete…']);
    expect(screen.getByTestId('entity-history')).toBeDisabled();
    expect(screen.getByTestId('entity-valuations')).toBeDisabled();
    expect(screen.queryByTestId('trade-tab-valuations')).toBeNull();
    expect(screen.getByTestId('entity-view-trace')).toBeEnabled();
  });

  it('a saved trade has History and Valuations tabs below the page', async () => {
    window.HTMLElement.prototype.scrollIntoView = () => undefined;
    render(<FrameHarness savedId="rec-1" />);
    expect(screen.getByTestId('trade-tab-history')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('history-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('valuations-stub')).toBeNull();
    fireEvent.click(screen.getByTestId('trade-tab-valuations'));
    expect(await screen.findByTestId('valuations-stub')).toHaveAttribute('data-id', 'rec-1');
    expect(screen.getByTestId('valuations-stub')).toHaveAttribute('data-refresh', '7');
    expect(screen.queryByTestId('history-stub')).toBeNull();
    fireEvent.click(screen.getByTestId('entity-menu'));
    act(() => {
      fireEvent.click(screen.getByTestId('entity-history'));
    });
    expect(screen.getByTestId('history-stub')).toBeInTheDocument();
  });
});
