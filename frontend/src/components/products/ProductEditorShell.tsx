import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import EditorFrame, { type EditorFrameController } from '../entity/EditorFrame';
import { downloadJson } from '../../lib/storage/wrappedStore';
import { exportTrades } from '../../lib/storage/wrappedStoreTrades';
import type { ProductEditor } from './useProductEditor';

/** Sentence case inside a sentence; acronyms (CDS, IR, FX) stay as they are. */
export function lowerWord(label: string): string {
  return label
    .split(' ')
    .map(w => (w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(' ');
}

interface ProductEditorShellProps<R> {
  editor: ProductEditor<R>;
  /** Singular label, e.g. "Swap" (title of an unnamed trade). */
  singular: string;
  /** Plural label for the back link, e.g. "Swaps". */
  plural: string;
  subtitle: string;
  /** List route. */
  basePath: string;
  /** API path of the product table, e.g. `/v1/swaps/ir` (History). */
  entityPath: string;
  namePlaceholder: string;
  /** Used in the download file name and format, e.g. `ir-swaps` (adds "Download JSON"). */
  productSlug?: string;
  /** The last price run (Copy request id, View trace, "Priced HH:MM"). */
  lastRun?: { requestId?: string; pricedAt?: Date | null };
  children: ReactNode;
}

/**
 * Product editors on the shared `EditorFrame`, trade variant: title bar
 * (status, name, reason, Save, Save as…, ⋯ with Duplicate, Rename, Download
 * JSON, Copy request id, View trace, History, Valuations, Discard changes,
 * Delete), leave guard, error and conflict handling, loading / not-found states,
 * and the History and Valuations tabs below the page.
 * History restore loads the version into the form and saves it, so the screen
 * and the price agree. The page body is a `TradeLayout`.
 */
export default function ProductEditorShell<R>({
  editor,
  singular,
  plural,
  subtitle,
  basePath,
  entityPath,
  namePlaceholder,
  productSlug,
  lastRun,
  children,
}: ProductEditorShellProps<R>) {
  const navigate = useNavigate();
  const thing = lowerWord(singular);
  const controller: EditorFrameController = {
    status: editor.status,
    deleted: editor.deletedInfo
      ? { name: editor.deletedInfo.name, deletedAt: editor.deletedInfo.deletedAt, restore: editor.restoreDeleted }
      : null,
    thing,
    listPath: basePath,
    isNew: editor.isNew && !editor.isSaved,
    dirty: editor.dirty && (editor.edited || editor.isSaved),
    lastSavedAt: editor.lastSavedAt,
    savedName: editor.isSaved ? (editor.entry?.name ?? editor.name) : '',
    name: editor.name,
    setName: editor.setName,
    reason: editor.reason,
    setReason: editor.setReason,
    saving: editor.saving,
    save: () => void editor.save(),
    saveAs: name => editor.saveAs(name),
    rename: editor.rename,
    revert: editor.revert,
    remove: editor.remove,
    error: editor.error,
    clearError: editor.clearError,
    reload: () => void editor.reload(),
    leaveAllowed: editor.leaveAllowed,
  };
  const exportOne =
    productSlug && editor.isSaved
      ? () => {
          void exportTrades(editor.store, productSlug, [editor.recordId]).then(file =>
            downloadJson(`${productSlug}-${editor.recordId}.json`, file),
          );
        }
      : undefined;
  return (
    <EditorFrame
      controller={controller}
      listLabel={plural}
      kindLabel={singular}
      subtitle={subtitle}
      namePlaceholder={namePlaceholder}
      history={{
        entityPath,
        entityId: editor.recordUuid,
        onRestore: editor.restoreVersion,
        refreshKey: editor.historyTick,
      }}
      valuations={{
        entityPath,
        entityId: editor.recordUuid,
        refreshKey: lastRun?.pricedAt?.getTime() ?? 0,
        fileStem: `${productSlug ?? 'trade'}-${editor.recordId}-valuations`,
      }}
      width="full"
      trade={{
        onDuplicate: editor.isSaved ? () => navigate(`${basePath}/new?from=${encodeURIComponent(editor.recordId)}`) : undefined,
        onDownload: exportOne,
        requestId: lastRun?.requestId,
        pricedAt: lastRun?.pricedAt ?? null,
      }}
    >
      <div {...editor.editCaptureProps}>{children}</div>
    </EditorFrame>
  );
}
