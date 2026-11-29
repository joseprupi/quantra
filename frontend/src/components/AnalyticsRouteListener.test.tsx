import { afterEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { useEffect } from 'react';
import AnalyticsRouteListener from './AnalyticsRouteListener';
import { __resetAnalyticsForTests } from '../lib/analytics';

type W = { __QUANTRA_CONFIG__?: Record<string, unknown>; dataLayer?: unknown[] };

function pageViews(): string[] {
  return ((window as unknown as W).dataLayer ?? [])
    .map((a) => Array.from(a as ArrayLike<unknown>))
    .filter((c) => c[0] === 'event' && c[1] === 'page_view')
    .map((c) => (c[2] as { page_path: string }).page_path);
}

function GoTo({ to }: { to: string }) {
  const nav = useNavigate();
  useEffect(() => nav(to), [nav, to]);
  return null;
}

describe('AnalyticsRouteListener', () => {
  afterEach(() => {
    __resetAnalyticsForTests();
    delete (globalThis as unknown as W).__QUANTRA_CONFIG__;
  });

  it('sends a page_view per route change when configured', () => {
    (globalThis as unknown as W).__QUANTRA_CONFIG__ = { gaMeasurementId: 'G-TEST000000' };
    render(
      <MemoryRouter initialEntries={['/']}>
        <AnalyticsRouteListener />
        <Routes>
          <Route path="/" element={<GoTo to="/vol-workbench?area=equity" />} />
          <Route path="/vol-workbench" element={<div />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(pageViews()).toEqual(['/', '/vol-workbench']);
  });

  it('does nothing when not configured', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <AnalyticsRouteListener />
      </MemoryRouter>,
    );
    expect(pageViews()).toEqual([]);
    expect(document.querySelector('script[src*="googletagmanager"]')).toBeNull();
  });
});
