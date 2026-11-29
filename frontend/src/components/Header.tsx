// The app header: one navigation definition, shown as a menu bar on wide
// screens and as a disclosure menu below 1280 px.
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import AsOfDatePicker from './AsOfDatePicker';
import AboutPanel from './AboutPanel';
import TradeSearch from './TradeSearch';

interface NavLink {
  label: string;
  to: string;
  /** Shown greyed out with this note instead of a link (a later phase). */
  disabled?: string;
}
interface NavGroup {
  label: string;
  items: Array<NavLink | 'divider'>;
}
type NavEntry = NavLink | NavGroup;

const NAV: NavEntry[] = [
  {
    label: 'Market data',
    items: [
      { label: 'Quote Book', to: '/quote-book' },
      { label: 'Indices', to: '/indices' },
      { label: 'Option sheets', to: '/market-data/option-sheets' },
      { label: 'Time Series Lab', to: '/market-data/timeseries' },
      { label: 'Spot prices', to: '/commodity-spot-prices' },
      { label: 'Snapshots', to: '/market-data/snapshots' },
      'divider',
      { label: 'Import market data', to: '/market-data/import' },
    ],
  },
  {
    label: 'Curves',
    items: [
      { label: 'Yield curves', to: '/yield-curves' },
      { label: 'Inflation curves', to: '/inflation-curves' },
      { label: 'Credit curves', to: '/credit-curves' },
      { label: 'Commodity curves', to: '/commodity-curves' },
      'divider',
      { label: 'Curve sets', to: '/curve-sets' },
    ],
  },
  {
    label: 'Volatility',
    items: [
      { label: 'Vol surfaces', to: '/vol-surfaces' },
      { label: 'Vol workbench', to: '/vol-workbench' },
      { label: 'Swaption models', to: '/models/swaption' },
    ],
  },
  {
    label: 'Products',
    items: [
      { label: 'IR swaps', to: '/products/ir-swap' },
      { label: 'Swaptions', to: '/products/swaption' },
      { label: 'Inflation swaps', to: '/products/inflation-swaps' },
      { label: 'CDS', to: '/products/cds' },
      { label: 'Equity options', to: '/products/equity-options' },
      { label: 'Fixed-rate bonds', to: '/products/fixed-rate-bond' },
      { label: 'Floating-rate bonds', to: '/products/floating-rate-bond' },
      { label: 'FX forwards', to: '/products/fx-forwards' },
      { label: 'Commodity swaps', to: '/products/commodity-swaps' },
    ],
  },
  {
    label: 'Portfolio',
    items: [
      { label: 'Books', to: '/portfolio/books' },
      { label: 'Runs', to: '/portfolio/runs' },
      { label: 'P&L', to: '/portfolio/pnl' },
      { label: 'Risk', to: '/portfolio/risk', disabled: 'next phase' },
    ],
  },
  { label: 'Calendar', to: '/calendar' },
];

function DisabledItem({ item, className }: { item: NavLink; className: string }) {
  return (
    <span aria-disabled="true" title={`${item.label}: ${item.disabled}`} className={`${className} cursor-not-allowed text-fg-disabled`} data-testid="nav-disabled">
      {item.label} <span className="text-xs">({item.disabled})</span>
    </span>
  );
}

const EXTERNAL = [
  { label: 'Docs', href: 'https://quantra.io/docs' },
  { label: 'GitHub', href: 'https://github.com/joseprupi/quantra' },
];

const isGroup = (e: NavEntry): e is NavGroup => 'items' in e;

function pathOf(to: string) {
  return to.split('?')[0];
}

function useIsActive() {
  const location = useLocation();
  return (to: string) => {
    const path = pathOf(to);
    if (path === '/') return location.pathname === '/';
    const [, query] = to.split('?');
    if (query) return location.pathname.startsWith(path) && location.search.includes(query);
    return location.pathname === path || location.pathname.startsWith(`${path}/`);
  };
}

function NavDropdown({ group }: { group: NavGroup }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const isActive = useIsActive();
  const active = group.items.some(i => i !== 'divider' && !i.disabled && isActive(i.to));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className={`flex items-center gap-1 whitespace-nowrap text-sm font-medium transition-colors ${active ? 'text-accent' : 'text-fg-secondary hover:text-fg'}`}
      >
        {group.label}
        <svg className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-50 mt-2 w-60 rounded-lg border border-line bg-surface-raised py-1 shadow-xl">
          {group.items.map((item, i) =>
            item === 'divider' ? (
              <div key={`d${i}`} className="my-1 border-t border-line" />
            ) : item.disabled ? (
              <DisabledItem key={item.to} item={item} className="block px-4 py-2 text-sm" />
            ) : (
              <Link
                key={item.to}
                to={item.to}
                onClick={() => setOpen(false)}
                aria-current={isActive(item.to) ? 'page' : undefined}
                className={`block px-4 py-2 text-sm ${isActive(item.to) ? 'bg-surface-sunken text-accent' : 'text-fg-secondary hover:bg-surface-hover hover:text-fg'}`}
              >
                {item.label}
              </Link>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

function Logo() {
  return (
    <Link to="/" className="flex shrink-0 items-center" aria-label="Quantra home">
      <svg width="110" height="28" viewBox="0 0 220 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <text x="0" y="35" fontSize="34" fontFamily="Outfit, system-ui, sans-serif" fontWeight="700" fill="#f4f7fc">q</text>
        <text x="21" y="35" fontSize="34" fontFamily="Outfit, system-ui, sans-serif" fontWeight="600" fill="#b89352" letterSpacing="-0.5">uantra</text>
      </svg>
    </Link>
  );
}

function IconButton({ label, onClick, to, children }: { label: string; onClick?: () => void; to?: string; children: React.ReactNode }) {
  const cls = 'rounded-lg p-2 text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg';
  return to ? (
    <Link to={to} className={cls} title={label} aria-label={label}>
      {children}
    </Link>
  ) : (
    <button type="button" onClick={onClick} className={cls} title={label} aria-label={label}>
      {children}
    </button>
  );
}

const InfoIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
  </svg>
);
const DataIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 5.625c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" />
  </svg>
);

export default function Header() {
  const isActive = useIsActive();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();

  useEffect(() => setMenuOpen(false), [location.pathname, location.search]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  return (
    <header className="fixed left-0 right-0 top-0 z-50 border-b border-line bg-surface/90 backdrop-blur-xl">
      <div className="flex items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-6">
          <Logo />
          <nav aria-label="Main" className="hidden items-center gap-5 xl:flex">
            <Link to="/" aria-current={isActive('/') ? 'page' : undefined} className={`text-sm font-medium ${isActive('/') ? 'text-accent' : 'text-fg-secondary hover:text-fg'}`}>
              Home
            </Link>
            {NAV.map(entry =>
              isGroup(entry) ? (
                <NavDropdown key={entry.label} group={entry} />
              ) : (
                <Link key={entry.to} to={entry.to} aria-current={isActive(entry.to) ? 'page' : undefined} className={`whitespace-nowrap text-sm font-medium ${isActive(entry.to) ? 'text-accent' : 'text-fg-secondary hover:text-fg'}`}>
                  {entry.label}
                </Link>
              ),
            )}
          </nav>
        </div>
        <div className="flex items-center gap-2">
          <div className="hidden lg:block">
            <TradeSearch />
          </div>
          <div className="hidden md:block">
            <AsOfDatePicker />
          </div>
          <div className="hidden items-center gap-3 border-l border-line pl-3 xl:flex">
            {EXTERNAL.map(l => (
              <a key={l.label} href={l.href} target="_blank" rel="noopener noreferrer" className="text-sm text-fg-secondary hover:text-fg">
                {l.label}
              </a>
            ))}
          </div>
          <IconButton label="About Quantra" onClick={() => setAboutOpen(true)}>
            <InfoIcon />
          </IconButton>
          <IconButton label="Data and backup" to="/settings">
            <DataIcon />
          </IconButton>
          <button
            type="button"
            className="rounded-lg border border-line-strong p-2 text-fg-secondary hover:text-fg xl:hidden"
            aria-label="Menu"
            aria-expanded={menuOpen}
            aria-controls="mobile-nav"
            onClick={() => setMenuOpen(o => !o)}
            data-testid="nav-menu-button"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              {menuOpen ? <path strokeLinecap="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /> : <path strokeLinecap="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />}
            </svg>
          </button>
        </div>
      </div>
      {menuOpen ? (
        <nav id="mobile-nav" aria-label="Main" className="max-h-[calc(100vh-60px)] overflow-y-auto border-t border-line bg-surface-raised px-4 pb-4 pt-2 xl:hidden">
          <div className="mb-3 md:hidden">
            <AsOfDatePicker />
          </div>
          <Link to="/" className="block py-2 text-sm font-medium text-fg">
            Home
          </Link>
          {NAV.map(entry =>
            isGroup(entry) ? (
              <div key={entry.label} className="py-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{entry.label}</p>
                <div className="mt-1 grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                  {entry.items
                    .filter((i): i is NavLink => i !== 'divider')
                    .map(i => i.disabled ? (
                      <DisabledItem key={i.to} item={i} className="block py-1.5 text-sm" />
                    ) : (
                      <Link key={i.to} to={i.to} aria-current={isActive(i.to) ? 'page' : undefined} className={`block py-1.5 text-sm ${isActive(i.to) ? 'text-accent' : 'text-fg-secondary hover:text-fg'}`}>
                        {i.label}
                      </Link>
                    ))}
                </div>
              </div>
            ) : (
              <Link key={entry.to} to={entry.to} className="block py-2 text-sm font-medium text-fg-secondary hover:text-fg">
                {entry.label}
              </Link>
            ),
          )}
          <div className="mt-2 flex gap-4 border-t border-line pt-3">
            {EXTERNAL.map(l => (
              <a key={l.label} href={l.href} target="_blank" rel="noopener noreferrer" className="text-sm text-fg-secondary hover:text-fg">
                {l.label}
              </a>
            ))}
          </div>
        </nav>
      ) : null}
      {aboutOpen ? <AboutPanel onClose={() => setAboutOpen(false)} /> : null}
    </header>
  );
}
