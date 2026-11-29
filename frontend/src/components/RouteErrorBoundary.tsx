import { useEffect, useState } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router-dom';
import Button from './ui/Button';
import { chunkErrorKey, hasReloadedForChunk, isChunkLoadError, reloadOnceForChunk } from '../lib/staleChunk';

/**
 * Route error element. A failed chunk load (the tab runs a build that was
 * replaced by a redeploy) reloads the page once on the same path; if it fails
 * again the user gets a plain message and a Reload button. Other errors show
 * their message instead of the router's developer screen.
 */
export default function RouteErrorBoundary() {
  const error = useRouteError();
  const chunk = isChunkLoadError(error);
  const key = chunk ? chunkErrorKey(error) : '';
  // Decided once per mount, without side effects; the reload (which writes the
  // guard) happens in the effect.
  const [reloading] = useState(() => chunk && !hasReloadedForChunk(key));
  useEffect(() => {
    if (reloading) reloadOnceForChunk(key);
  }, [reloading, key]);

  if (reloading) {
    return (
      <Frame title="Updating…">
        <p className="text-fg-muted">Loading the latest version of the app.</p>
      </Frame>
    );
  }

  if (chunk) {
    return (
      <Frame title="A new version of the app was deployed">
        <p className="text-fg-muted mb-4">A new version of the app was deployed. Reload the page.</p>
        <Button variant="primary" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </Frame>
    );
  }

  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : String(error);
  return (
    <Frame title="Something went wrong">
      <p className="text-fg-muted mb-4 break-words">{message}</p>
      <Button variant="primary" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </Frame>
  );
}

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-surface flex items-center justify-center p-6" role="alert">
      <div className="max-w-md text-center">
        <h1 className="text-lg font-semibold text-fg mb-2">{title}</h1>
        {children}
      </div>
    </div>
  );
}
