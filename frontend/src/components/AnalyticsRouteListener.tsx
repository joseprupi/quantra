import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { initAnalytics, trackPageView } from '../lib/analytics';

/**
 * Sends a GA4 page_view on every SPA route change. Renders nothing; does
 * nothing at all unless `gaMeasurementId` is set in the runtime config.
 */
export default function AnalyticsRouteListener(): null {
  const { pathname } = useLocation();
  useEffect(() => {
    if (initAnalytics()) trackPageView(pathname);
  }, [pathname]);
  return null;
}
