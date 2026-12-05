// Home: what Quantra is, what data this install has, and where to start.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import PageShell from '../components/ui/PageShell';
import { buttonClass } from '../components/ui/Button';
import { DataOverviewStats, loadDataOverviewStats } from '../lib/storage/dataOverview';
import { fetchDefaultAsOfInfo, fetchLoadedPublicFeeds, type DefaultAsOfInfo } from '../lib/latestRealDate';
import { marketDataStatus } from '../lib/marketDataStatus';

const STARTERS = [
  {
    title: 'Price a swap',
    text: 'Open the swaps list and price a saved example, or start a new swap on one of the saved curves.',
    to: '/products/ir-swap',
    action: 'Open swaps',
  },
  {
    title: 'Build a curve',
    text: 'Bootstrap a yield curve from deposits, swaps and OIS quotes, or interpolate one from zero rates you paste.',
    to: '/yield-curves/new',
    action: 'New yield curve',
  },
  {
    title: 'Fit a vol surface',
    text: 'Take an option sheet, fit forwards, calibrate an SVI or SSVI surface and check it for arbitrage.',
    to: '/vol-workbench?area=equity',
    action: 'Open the equity workbench',
  },
];

const AREAS: Array<{ label: string; to: string; text: string }> = [
  { label: 'Quote Book', to: '/quote-book', text: 'Market-data series and their history' },
  { label: 'Indices', to: '/indices', text: 'Rate and inflation index definitions' },
  { label: 'Yield curves', to: '/yield-curves', text: 'Discount and forward curves' },
  { label: 'Curve sets', to: '/curve-sets', text: 'Curves grouped into pricing environments' },
  { label: 'Credit curves', to: '/credit-curves', text: 'Hazard and spread curves for CDS' },
  { label: 'Commodity curves', to: '/commodity-curves', text: 'Futures month prices built from quotes' },
  { label: 'Vol surfaces', to: '/vol-surfaces', text: 'Saved swaption and equity volatility' },
  { label: 'Vol workbench', to: '/vol-workbench', text: 'Build, sample and fit surfaces from option quotes' },
  { label: 'Option sheets', to: '/market-data/option-sheets', text: 'Option quotes for surface fitting' },
  { label: 'Spot prices', to: '/commodity-spot-prices', text: 'Spot assessments with forward points' },
  { label: 'Commodity swaps', to: '/products/commodity-swaps', text: 'Fixed, futures and spot average swaps' },
  { label: 'Models', to: '/models/swaption', text: 'Hull-White models for Bermudans' },
  { label: 'Calendar', to: '/calendar', text: 'Business days and holidays' },
];

/** "1 credit curve", "2 credit curves". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

export default function Home() {
  const [stats, setStats] = useState<DataOverviewStats | null>(null);
  const [dataInfo, setDataInfo] = useState<DefaultAsOfInfo | null | undefined>(undefined);
  const [feeds, setFeeds] = useState<string[]>([]);

  useEffect(() => {
    void loadDataOverviewStats().then(setStats).catch(() => setStats(null));
    void fetchDefaultAsOfInfo().then(setDataInfo);
    void fetchLoadedPublicFeeds().then(setFeeds);
  }, []);

  const products = stats ? stats.swaps + stats.swaptions + stats.inflationSwaps + stats.cds + stats.equityOptions + stats.fixedBonds + stats.floatingBonds + stats.commoditySwaps : 0;

  return (
    <PageShell title="Home">
      <section className="mb-8">
        <h1 className="text-2xl font-semibold text-fg">Quantra</h1>
        <p className="mt-2 max-w-3xl text-sm text-fg-secondary">
          A derivatives pricing platform built on QuantLib. Save curves, volatility surfaces and trades, price them on the pricing engine, and see
          every input that went into a number. This install runs as a single user, with no sign-in.
        </p>
        <p className="mt-2 text-sm text-fg-muted" data-testid="home-data-status">
          {dataInfo === undefined ? 'Checking the market data…' : marketDataStatus(dataInfo, feeds).home}{' '}
          <Link to="/quote-book" className="text-accent hover:underline">
            See the series
          </Link>
        </p>
      </section>

      <section className="mb-8 grid gap-4 md:grid-cols-3" aria-label="Start here">
        {STARTERS.map(s => (
          <div key={s.title} className="flex flex-col rounded-xl border border-line bg-surface-raised p-5">
            <h2 className="text-base font-semibold text-fg">{s.title}</h2>
            <p className="mt-1 flex-1 text-sm text-fg-muted">{s.text}</p>
            <Link to={s.to} className={buttonClass('primary', 'md', 'mt-4 self-start')}>
              {s.action}
            </Link>
          </div>
        ))}
      </section>

      <section className="mb-8" aria-label="Everything">
        <h2 className="mb-3 text-sm font-semibold text-fg">Everything else</h2>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {AREAS.map(a => (
            <Link key={a.to} to={a.to} className="rounded-lg border border-line bg-surface-raised px-4 py-3 hover:border-line-strong hover:bg-surface-hover">
              <span className="block text-sm font-medium text-fg">{a.label}</span>
              <span className="block text-xs text-fg-muted">{a.text}</span>
            </Link>
          ))}
        </div>
      </section>

      <section className="rounded-xl border border-line bg-surface-raised p-5" aria-label="Saved">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-fg">Saved on this server</h2>
          <Link to="/settings" className="text-xs text-accent hover:underline">
            Data and backup
          </Link>
        </div>
        {!stats ? (
          <p className="text-sm text-fg-muted">Counting…</p>
        ) : (
          <p className="text-sm text-fg-secondary" data-testid="home-counts">
            {[
              count(stats.curves, 'curve'),
              count(stats.curveSets, 'curve set'),
              count(stats.indices, 'index', 'indices'),
              count(stats.creditCurves, 'credit curve'),
              count(stats.volSurfaces, 'vol surface'),
              count(stats.optionSheets, 'option sheet'),
              count(stats.commodityCurves, 'commodity curve'),
              count(stats.spotPrices, 'spot price'),
              count(stats.swaptionModels, 'model'),
              count(products, 'trade'),
            ].join(' · ')}
          </p>
        )}
        {stats && products === 0 ? (
          <p className="mt-2 text-xs text-fg-muted">
            No trades yet. Installs started with example data show one saved trade per product; otherwise create one from the Products menu.
          </p>
        ) : null}
      </section>
    </PageShell>
  );
}
