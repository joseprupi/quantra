import { Suspense, useEffect, useState } from 'react';
import {
  createBrowserRouter,
  createRoutesFromElements,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
} from 'react-router-dom';
import { bootstrapEntityStores } from './lib/storage/bootstrap';
import SelfHostedBanner from './components/SelfHostedBanner';
import AnalyticsRouteListener from './components/AnalyticsRouteListener';
import NotFoundPage from './pages/NotFoundPage';
import RouteErrorBoundary from './components/RouteErrorBoundary';
import { lazyWithRetry as lazy } from './lib/staleChunk';
import { applyRealDataAsOfDefault } from './lib/asOfDate';

// Pages load on demand, so the charting libraries only download on the pages
// that draw charts.
const Home = lazy(() => import('./pages/Home'));
const Settings = lazy(() => import('./pages/Settings'));
const CurveEditor = lazy(() => import('./pages/curves/CurveEditor'));
const CurvesList = lazy(() => import('./pages/curves/CurvesList'));
const IndicesPage = lazy(() => import('./pages/market-data/IndicesPage'));
const IndexEditor = lazy(() => import('./pages/market-data/IndexEditor'));
const QuoteBook = lazy(() => import('./pages/market-data/QuoteBook'));
const VolWorkbench = lazy(() => import('./pages/market-data/VolWorkbench'));
const VolSurfacesList = lazy(() => import('./pages/market-data/vol-surfaces/VolSurfacesList'));
const VolSurfaceEditor = lazy(() => import('./pages/market-data/vol-surfaces/VolSurfaceEditor'));
const CreditCurves = lazy(() => import('./pages/market-data/CreditCurves'));
const CreditCurveEditor = lazy(() => import('./pages/market-data/CreditCurveEditor'));
const TimeSeriesLab = lazy(() => import('./pages/market-data/TimeSeriesLab'));
const MarketDataImport = lazy(() => import('./pages/market-data/MarketDataImport'));
const OptionSheetsPage = lazy(() => import('./pages/market-data/option-sheets/OptionSheetsPage'));
const CommodityCurvesList = lazy(() => import('./pages/market-data/commodities/CommodityCurvesList'));
const CommodityCurveEditor = lazy(() => import('./pages/market-data/commodities/CommodityCurveEditor'));
const SpotPricesList = lazy(() => import('./pages/market-data/commodities/SpotPricesList'));
const SpotPriceEditor = lazy(() => import('./pages/market-data/commodities/SpotPriceEditor'));
const CommoditySwapList = lazy(() => import('./pages/products/commodity-swaps/CommoditySwapList'));
const CommoditySwapEditor = lazy(() => import('./pages/products/commodity-swaps/CommoditySwapEditor'));
const FxForwardList = lazy(() => import('./pages/products/fx-forwards/FxForwardList'));
const FxForwardEditor = lazy(() => import('./pages/products/fx-forwards/FxForwardEditor'));
const CalendarApp = lazy(() => import('./pages/calendar/CalendarApp'));
const ModelsList = lazy(() => import('./pages/models/ModelsList'));
const ModelEditor = lazy(() => import('./pages/models/ModelEditor'));
const CurveSetList = lazy(() => import('./pages/curve-sets/CurveSetList'));
const CurveSetEditor = lazy(() => import('./pages/curve-sets/CurveSetEditor'));
const FixedRateBondList = lazy(() => import('./pages/products/FixedRateBondList'));
const FixedRateBondPricer = lazy(() => import('./pages/products/FixedRateBond'));
const FloatingRateBondList = lazy(() => import('./pages/products/FloatingRateBondList'));
const FloatingRateBondPricer = lazy(() => import('./pages/products/FloatingRateBond'));
const IrSwap = lazy(() => import('./pages/products/IrSwap'));
const IrSwapList = lazy(() => import('./pages/products/IrSwapList'));
const InflationSwap = lazy(() => import('./pages/products/InflationSwap'));
const InflationSwapList = lazy(() => import('./pages/products/InflationSwapList'));
const Swaption = lazy(() => import('./pages/products/Swaption'));
const SwaptionList = lazy(() => import('./pages/products/SwaptionList'));
const Cds = lazy(() => import('./pages/products/Cds'));
const CdsList = lazy(() => import('./pages/products/CdsList'));
const EquityOptions = lazy(() => import('./pages/products/EquityOptions'));
const EquityOptionsList = lazy(() => import('./pages/products/EquityOptionsList'));
const SnapshotsList = lazy(() => import('./pages/market-data/snapshots/SnapshotsList'));
const NewSnapshot = lazy(() => import('./pages/market-data/snapshots/NewSnapshot'));
const SnapshotDetail = lazy(() => import('./pages/market-data/snapshots/SnapshotDetail'));
const BooksPage = lazy(() => import('./pages/portfolio/BooksPage'));
const BookEditor = lazy(() => import('./pages/portfolio/BookEditor'));
const RunsPage = lazy(() => import('./pages/portfolio/runs/RunsPage'));
const RunDetail = lazy(() => import('./pages/portfolio/runs/RunDetail'));
const PnlReportsPage = lazy(() => import('./pages/portfolio/pnl/PnlReportsPage'));
const PnlReportDetail = lazy(() => import('./pages/portfolio/pnl/PnlReportDetail'));
const Investigate = lazy(() => import('./pages/Investigate'));

function LoadingScreen() {
  return (
    <div className="min-h-screen bg-surface flex items-center justify-center" role="status">
      <div className="text-center">
        <div className="w-10 h-10 border-2 border-line border-t-accent rounded-full animate-spin mx-auto mb-4" aria-hidden="true" />
        <p className="text-fg-muted">Loading…</p>
      </div>
    </div>
  );
}

// Shared frame of every route: analytics page views (inert unless configured)
// and the data-source banner.
function RootLayout() {
  return (
    <>
      <AnalyticsRouteListener />
      <SelfHostedBanner />
      <Outlet />
    </>
  );
}

// The app itself. Runs the one-time entity-store bootstrap (provision the
// user's row, preload the reference-data caches) before any page renders.
function AppLayout() {
  const [entitiesReady, setEntitiesReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    bootstrapEntityStores().then(() => {
      if (!cancelled) setEntitiesReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!entitiesReady) return <LoadingScreen />;
  return (
    <Suspense fallback={<LoadingScreen />}>
      <Outlet />
    </Suspense>
  );
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<RootLayout />} errorElement={<RouteErrorBoundary />}>
      <Route element={<AppLayout />}>
          <Route path="/" element={<Home />} />
          <Route path="/indices" element={<IndicesPage />} />
          <Route path="/indices/new" element={<IndexEditor />} />
          <Route path="/indices/:id" element={<IndexEditor />} />
          <Route path="/quote-book" element={<QuoteBook />} />
          <Route path="/vol-workbench" element={<VolWorkbench />} />
          <Route path="/vol-surfaces" element={<VolSurfacesList />} />
          <Route path="/vol-surfaces/:id" element={<VolSurfaceEditor />} />
          <Route path="/market-data/timeseries" element={<TimeSeriesLab />} />
          <Route path="/market-data/option-sheets" element={<OptionSheetsPage />} />
          <Route path="/market-data/import" element={<MarketDataImport />} />
          <Route path="/credit-curves" element={<CreditCurves />} />
          <Route path="/credit-curves/new" element={<CreditCurveEditor />} />
          <Route path="/credit-curves/:id" element={<CreditCurveEditor />} />
          <Route path="/commodity-curves" element={<CommodityCurvesList />} />
          <Route path="/commodity-curves/new" element={<CommodityCurveEditor />} />
          <Route path="/commodity-curves/:id" element={<CommodityCurveEditor />} />
          <Route path="/commodity-spot-prices" element={<SpotPricesList />} />
          <Route path="/commodity-spot-prices/new" element={<SpotPriceEditor />} />
          <Route path="/commodity-spot-prices/:id" element={<SpotPriceEditor />} />
          <Route path="/market-data/snapshots" element={<SnapshotsList />} />
          <Route path="/market-data/snapshots/new" element={<NewSnapshot />} />
          <Route path="/market-data/snapshots/:id" element={<SnapshotDetail />} />
          <Route path="/portfolio" element={<Navigate to="/portfolio/books" replace />} />
          <Route path="/portfolio/books" element={<BooksPage />} />
          <Route path="/portfolio/books/new" element={<BookEditor />} />
          <Route path="/portfolio/books/:id" element={<BookEditor />} />
          <Route path="/portfolio/runs" element={<RunsPage />} />
          <Route path="/portfolio/runs/:id" element={<RunDetail />} />
          <Route path="/portfolio/pnl" element={<PnlReportsPage />} />
          <Route path="/portfolio/pnl/:id" element={<PnlReportDetail />} />
          <Route path="/calendar" element={<CalendarApp />} />
          <Route path="/models/swaption" element={<ModelsList />} />
          <Route path="/models/swaption/new" element={<ModelEditor />} />
          <Route path="/models/swaption/:id" element={<ModelEditor />} />
          <Route path="/yield-curves" element={<CurvesList />} />
          <Route path="/yield-curves/new" element={<CurveEditor />} />
          <Route path="/yield-curves/:id" element={<CurveEditor />} />
          <Route path="/inflation-curves" element={<CurvesList />} />
          <Route path="/inflation-curves/new" element={<CurveEditor />} />
          <Route path="/inflation-curves/:id" element={<CurveEditor />} />
          <Route path="/curves/:id" element={<CurveEditor />} />
          <Route path="/curve-sets" element={<CurveSetList />} />
          <Route path="/curve-sets/:id" element={<CurveSetEditor />} />
          <Route path="/products/fixed-rate-bond" element={<FixedRateBondList />} />
          <Route path="/products/fixed-rate-bond/new" element={<FixedRateBondPricer />} />
          <Route path="/products/fixed-rate-bond/:id" element={<FixedRateBondPricer />} />
          <Route path="/products/floating-rate-bond" element={<FloatingRateBondList />} />
          <Route path="/products/floating-rate-bond/new" element={<FloatingRateBondPricer />} />
          <Route path="/products/floating-rate-bond/:id" element={<FloatingRateBondPricer />} />
          <Route path="/products/ir-swap" element={<IrSwapList />} />
          <Route path="/products/ir-swap/new" element={<IrSwap />} />
          <Route path="/products/ir-swap/:id" element={<IrSwap />} />
          <Route path="/products/inflation-swaps" element={<InflationSwapList />} />
          <Route path="/products/inflation-swaps/new" element={<InflationSwap />} />
          <Route path="/products/inflation-swaps/:id" element={<InflationSwap />} />
          <Route path="/products/swaption" element={<SwaptionList />} />
          <Route path="/products/swaption/new" element={<Swaption />} />
          <Route path="/products/swaption/:id" element={<Swaption />} />
          <Route path="/products/cds" element={<CdsList />} />
          <Route path="/products/cds/new" element={<Cds />} />
          <Route path="/products/cds/:id" element={<Cds />} />
          <Route path="/products/equity-options" element={<EquityOptionsList />} />
          <Route path="/products/equity-options/new" element={<EquityOptions />} />
          <Route path="/products/equity-options/:id" element={<EquityOptions />} />
          <Route path="/products/commodity-swaps" element={<CommoditySwapList />} />
          <Route path="/products/commodity-swaps/new" element={<CommoditySwapEditor />} />
          <Route path="/products/commodity-swaps/:id" element={<CommoditySwapEditor />} />
          <Route path="/products/fx-forwards" element={<FxForwardList />} />
          <Route path="/products/fx-forwards/new" element={<FxForwardEditor />} />
          <Route path="/products/fx-forwards/:id" element={<FxForwardEditor />} />
          <Route path="/settings" element={<Settings />} />
          {/* Old addresses kept working. */}
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/market-data" element={<Navigate to="/quote-book" replace />} />
          <Route path="/curves" element={<Navigate to="/yield-curves" replace />} />
          <Route path="/curves/new" element={<Navigate to="/yield-curves/new" replace />} />
          <Route path="/investigate" element={<Investigate />} />
          <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Route>,
  ),
);

export default function App() {
  // Default the pricing As-Of to the latest date with real market data, so a
  // fresh install prices on the data it has. A date the user picked is never
  // overridden.
  useEffect(() => {
    void applyRealDataAsOfDefault();
  }, []);

  return <RouterProvider router={router} />;
}
