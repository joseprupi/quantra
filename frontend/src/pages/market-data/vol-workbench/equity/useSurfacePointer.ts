// Hover on a plotly 3D surface, coalesced to one call per animation frame (the
// latest point wins), and click passed straight through. The callbacks are
// read from a ref, so the returned handlers are stable (the chart is not
// redrawn when the caller re-renders). Shared by the Calibrate slices and the
// Sheet lab.
import { useCallback, useEffect, useRef } from 'react';
import { eventPoint } from './surfaceSlices';

export type SurfacePoint = { strike: number | null; time: number };

export function useSurfacePointer(onHover: (p: SurfacePoint) => void, onClick: (p: SurfacePoint) => void) {
  const cbs = useRef({ onHover, onClick });
  cbs.current = { onHover, onClick };
  const pending = useRef<SurfacePoint | null>(null);
  const frame = useRef<number | null>(null);
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
  }, []);
  const onHoverPoint = useCallback((event: unknown) => {
    const p = eventPoint(event);
    if (!p) return;
    pending.current = p;
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const q = pending.current;
      if (q) cbs.current.onHover(q);
    });
  }, []);
  const onClickPoint = useCallback((event: unknown) => {
    const p = eventPoint(event);
    if (p) cbs.current.onClick(p);
  }, []);
  return { onHoverPoint, onClickPoint };
}
