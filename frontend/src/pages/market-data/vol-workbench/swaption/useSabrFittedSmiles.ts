import { useRef, useState } from 'react';
import { orchestratorPost } from '../../../../lib/api/orchestrator';
import { describeVolToolError } from '../../../../lib/api/volToolErrors';
import type { SampleVolSurfacesResponse, SwaptionVolDiagnostics } from '../../../../lib/quantra-types';
import type { FittedSmileNode } from '../../../../lib/sabr';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { buildFittedSmileNodes } from '../helpers';
import type { FittedSmileSource } from './SabrFittedSmiles';
import { buildFittedSmileQueries, buildSabrPricingBlock, fittedNodesFromSample, type SabrPricingInputs } from './sabrCalibration';

export interface SabrFittedSmilesState {
  fittedSmiles: FittedSmileNode[] | null;
  fittedSource: FittedSmileSource;
  fittedLoading: boolean;
  fittedNote: string | null;
  /** Why the engine-sampled fit could not be used (null when it was, or while loading). */
  fittedFallbackReason: string | null;
}

/**
 * Per-node fitted smiles rendered under the SABR calibration diagnostics.
 * Primary source is the existing /v1/vol-surfaces/sample endpoint evaluated
 * on the calibrated surface (one SmileSlice query per node, per-node
 * absolute strikes = forward + dense spread grid); when the sample route
 * cannot serve per-strike smiles the curves fall back to a client-side Hagan
 * evaluation of the calibrated per-node parameters (same formula QuantLib
 * fits with).
 */
export function useSabrFittedSmiles(
  inputs: SabrPricingInputs & { discountingCurveId: string; forwardingCurveId: string },
) {
  const [fittedSmiles, setFittedSmiles] = useState<FittedSmileNode[] | null>(null);
  const [fittedSource, setFittedSource] = useState<FittedSmileSource>('hagan');
  const [fittedLoading, setFittedLoading] = useState(false);
  const [fittedNote, setFittedNote] = useState<string | null>(null);
  const [fittedFallbackReason, setFittedFallbackReason] = useState<string | null>(null);

  // Guards double-loading the same calibration result (e.g. when the cached
  // diagnostics effect re-fires right after a fresh calibrate promoted a
  // draft to a saved surface).
  const fittedLoadedKeyRef = useRef<string | null>(null);

  /** Forget the fitted smiles (a surface with no cached calibration was opened). */
  const resetFittedSmiles = () => {
    setFittedSmiles(null);
    setFittedNote(null);
    setFittedFallbackReason(null);
  };

  /**
   * Compute the per-node fitted smiles for `diag`. Renders the client-side
   * Hagan evaluation immediately, then tries to replace the curves with the
   * engine's own fit sampled through the EXISTING /v1/vol-surfaces/sample
   * endpoint (one SmileSlice query per node with per-node absolute strikes =
   * ATM forward + dense spread grid). Any sample failure keeps the
   * Hagan curves and the failure reason is shown with the source chip.
   */
  const loadFittedSmiles = async (diag: SwaptionVolDiagnostics, subject: VolSurfaceSpec, loadKey: string) => {
    if (fittedLoadedKeyRef.current === loadKey) return;
    fittedLoadedKeyRef.current = loadKey;
    // Market dots are drawn for inline vols only: quote-linked cells are
    // resolved by the orchestrator, never from client-side storage.
    const { nodes, missing } = buildFittedSmileNodes(diag, subject, () => null);
    if (missing || nodes.length === 0) {
      setFittedSmiles(null);
      setFittedNote(missing);
      return;
    }
    setFittedSmiles(nodes);
    setFittedSource('hagan');
    setFittedNote(null);
    setFittedFallbackReason(null);
    setFittedLoading(true);
    try {
      const { pricing } = await buildSabrPricingBlock(subject, inputs);
      const queries = buildFittedSmileQueries(nodes, subject, inputs);
      const resp = await orchestratorPost<SampleVolSurfacesResponse>('/v1/vol-surfaces/sample', { pricing, queries });
      if (!resp.ok || !resp.data) throw new Error(resp.ok ? 'sample failed' : describeVolToolError(resp.envelope, [subject]));
      setFittedSmiles(fittedNodesFromSample(nodes, resp.data.results || []));
      setFittedSource('sample');
    } catch (err) {
      // Keep the client-side Hagan curves, but say why the engine fit is not
      // shown: the reason goes on the source chip and under the chart.
      setFittedFallbackReason(err instanceof Error ? err.message : String(err));
    } finally {
      setFittedLoading(false);
    }
  };

  const state: SabrFittedSmilesState = { fittedSmiles, fittedSource, fittedLoading, fittedNote, fittedFallbackReason };
  return { ...state, loadFittedSmiles, resetFittedSmiles };
}
