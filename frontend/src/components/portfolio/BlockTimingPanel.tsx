// How a run used the stored trade blocks: how many came from the store, were
// built in the run (missing or stale) and were written back, the trades it
// loaded, and the seconds spent reading the blocks, assembling the engine
// requests from them and decoding the engine's answers (seconds summed over
// the run's tasks). Trades the run could not build a block for, blocks whose
// write-back was abandoned and trades priced by the per-trade path instead are
// shown when there are any; a block_build run lists its failures per product.
// Nothing is shown when the run carries no block figures.
import { blockFailures, formatBytes, formatSeconds, hasBlockTiming, type BlockTiming } from '../../lib/api/tradeBlocks';
import { productLabel } from '../../lib/portfolio/products';

export default function BlockTimingPanel({ blocks }: { blocks: BlockTiming | null | undefined }) {
  if (!hasBlockTiming(blocks)) return null;
  const n = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString('en-US'));
  const items: Array<[string, string, string, string?]> = [
    ['From store', n(blocks.from_store), 'run-blocks-from-store', 'Stored blocks used as they were'],
    ['Built', n(blocks.built), 'run-blocks-built', `Missing or stale blocks built in this run${blocks.build_s != null ? ` (${formatSeconds(blocks.build_s)})` : ''}`],
    ['Written', n(blocks.written), 'run-blocks-written', `Blocks stored for the next run${blocks.write_s != null ? ` (${formatSeconds(blocks.write_s)})` : ''}`],
    ['Trades loaded', n(blocks.trades_loaded), 'run-blocks-trades', 'Trades whose saved body was read (no usable stored block)'],
    ['Read', formatSeconds(blocks.read_s), 'run-blocks-read', 'Reading the stored blocks'],
    ['Assembly', formatSeconds(blocks.assembly_s), 'run-blocks-assembly', 'Assembling the engine requests from the blocks'],
  ];
  if (typeof blocks.decode_s === 'number' && blocks.decode_s > 0) items.push(['Decode', formatSeconds(blocks.decode_s), 'run-blocks-decode', "Decoding the engine's answers"]);
  const failed = blocks.build_failed ?? 0;
  if (failed > 0) items.splice(2, 0, ['Not built', n(failed), 'run-blocks-build-failed', 'Trades whose block could not be built on this market']);
  const writeErrors = blocks.write_errors ?? 0;
  if (writeErrors > 0) items.push(['Write errors', n(writeErrors), 'run-blocks-write-errors', 'Blocks whose write-back was abandoned (built again next run)']);
  const fallback = blocks.fallback_trades ?? 0;
  if (fallback > 0) items.push(['Per-trade path', n(fallback), 'run-blocks-fallback', 'Trades priced by the per-trade path instead (a refused trade or a translation error inside an assembled request)']);
  const failures = blockFailures(blocks);
  const cols = Math.min(items.length, 8);
  return (
    <div className="mt-3 text-xs" data-testid="run-blocks">
      <p className="mb-1.5 font-medium text-fg-secondary">
        Trade blocks <span className="font-normal text-fg-muted">· prepared trade data stored between runs{blocks.mode === 'off' ? ' (switched off: every trade built)' : ''}</span>
      </p>
      <dl className={`grid grid-cols-3 gap-2 ${cols >= 8 ? 'md:grid-cols-8' : cols === 7 ? 'md:grid-cols-7' : 'md:grid-cols-6'}`}>
        {items.map(([label, value, id, title]) => (
          <div key={id} className="rounded-lg bg-surface-sunken px-2.5 py-1.5" title={title}>
            <dt className="text-[11px] text-fg-muted">{label}</dt>
            <dd className="font-mono text-fg" data-testid={id}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {blocks.request_bytes_total ? (
        <p className="mt-1.5 text-[11px] text-fg-muted" data-testid="run-blocks-bytes">
          Engine requests {formatBytes(blocks.request_bytes_total)} in total, largest {formatBytes(blocks.request_bytes_max)}.
        </p>
      ) : null}
      {failures.length ? (
        <div className="mt-2 rounded-lg border border-warn-line bg-warn-tint px-3 py-2" data-testid="run-blocks-failures">
          <p className="font-medium text-warn">Trades whose block could not be built</p>
          <ul className="mt-1 space-y-1">
            {failures.map(f => (
              <li key={`${f.product_kind}:${f.code}`} className="text-fg" data-testid="run-blocks-failure">
                <span className="font-medium">{productLabel(f.product_kind) || f.product_kind}</span> · {n(f.count)} · <span className="font-mono">{f.code}</span>
                {f.message ? <span className="block text-fg-muted">{f.message}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
