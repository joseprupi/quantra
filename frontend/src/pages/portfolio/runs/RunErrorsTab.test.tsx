import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BucketReason } from './RunErrorsTab';
import SnapshotWarnings from './SnapshotWarnings';
import type { ErrorBucket } from '../../../lib/api/runs';

afterEach(cleanup);

const missing = (name: string, count: number) => ({ type: 'market_object_missing' as const, object_kind: 'index', object_name: name, where: 'snapshot' as const, count });

describe('reasons of trades not valued', () => {
  it('one sentence per cause with its count; the code only with technical details', () => {
    const bucket = {
      status: 'refused',
      code: 'snapshot_missing_item',
      count: 400,
      sample_message: 'Market snapshot … does not hold …',
      cause: missing('Euribor 6M', 300),
      causes: [missing('Euribor 6M', 300), missing('ESTR', 100)],
      causes_more: 0,
    } as unknown as ErrorBucket;
    render(<BucketReason bucket={bucket} technical={false} />);
    const items = screen.getAllByTestId('error-cause');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('The snapshot does not hold the index “Euribor 6M” this trade uses');
    expect(items[0]).toHaveTextContent('(300 trades)');
    expect(items[1]).toHaveTextContent('“ESTR”');
    expect(screen.queryByTestId('error-code')).toBeNull();
    cleanup();
    render(<BucketReason bucket={bucket} technical />);
    expect(screen.getByTestId('error-code')).toHaveTextContent('snapshot_missing_item');
  });

  it('a single cause reads as one sentence; no cause falls back to the code', () => {
    render(
      <BucketReason
        bucket={{ status: 'refused', code: 'engine_pricing_failed', count: 3, causes: [{ type: 'engine_refused', engine_message: 'past max curve time', count: 3 }] } as unknown as ErrorBucket}
        technical={false}
      />,
    );
    expect(screen.getByText(/The pricing engine refused this trade: “past max curve time”/)).toBeTruthy();
    cleanup();
    render(<BucketReason bucket={{ status: 'refused', code: 'missing_required_fixing', count: 1 } as unknown as ErrorBucket} technical={false} />);
    expect(screen.getByText(/A past fixing the trade needs is missing/)).toBeTruthy();
  });

  it('snapshot warnings in plain words', () => {
    render(
      <SnapshotWarnings
        technical={false}
        warnings={[{ code: 'snapshot_item_after_as_of', kind: 'curve', id: 'c1', name: 'EUR ESTR', field: 'reference_date', date: '2026-12-04', as_of: '2026-11-12' }]}
      />,
    );
    expect(screen.getByTestId('run-snapshot-warnings')).toHaveTextContent('The snapshot holds one market object dated after its own date');
    expect(screen.getByTestId('run-snapshot-warning')).toHaveTextContent('The curve “EUR ESTR” is dated 2026-12-04 (reference date), after the snapshot\'s date 2026-11-12');
    expect(screen.queryByText('snapshot_item_after_as_of')).toBeNull();
  });
});
