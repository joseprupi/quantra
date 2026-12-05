import type { ReactNode } from 'react';
import type { MenuItem } from '../ui/Menu';
import type { PageWidth } from '../ui/PageShell';
import EditorFrame, { defaultCopyName, type EditorFrameController, type TradeFrameActions } from './EditorFrame';
import type { EntityEditor } from './useEntityEditor';

export { defaultCopyName };

export interface EntityEditorShellProps<T> {
  editor: EntityEditor<T>;
  /** Back link text, plural: "Yield curves". */
  listLabel: string;
  /** Heading noun, sentence case: "Yield curve". */
  kindLabel: string;
  subtitle?: ReactNode;
  width?: PageWidth;
  /** Show the name input in the header bar (default true). */
  nameInHeader?: boolean;
  namePlaceholder?: string;
  /** Offer "Rename…" (false when the name is an ID other entities refer to). */
  renamable?: boolean;
  /** Label of the name in the Save as dialog ("Name", "Index ID"). */
  nameLabel?: string;
  /** Show the optional "reason for change" input (default true). */
  reasonField?: boolean;
  /** History panel for saved entities. */
  history?: { entityPath: string; restoreKeys?: readonly string[] };
  /** Adds "Export JSON" to the actions menu. */
  onExport?: (entity: T) => void;
  /** Buttons shown before Save (e.g. "Bootstrap"). */
  extraActions?: ReactNode;
  extraMenuItems?: MenuItem[];
  /** Names of what uses this entity, listed in the delete dialog. */
  dependants?: (saved: T) => Promise<string[]> | string[];
  /** Trade variant of the frame (product editors built on `useEntityEditor`); with `history`, adds the Valuations tab. */
  trade?: TradeFrameActions;
  children: (draft: T) => ReactNode;
}

/**
 * Reference-data editors: `useEntityEditor` mapped onto the shared
 * `EditorFrame` (the same frame the product editors use).
 */
export default function EntityEditorShell<T>({
  editor,
  listLabel,
  kindLabel,
  subtitle,
  width = 'standard',
  nameInHeader = true,
  namePlaceholder,
  renamable = true,
  nameLabel = 'Name',
  reasonField = true,
  history,
  onExport,
  extraActions,
  extraMenuItems = [],
  dependants,
  trade,
  children,
}: EntityEditorShellProps<T>) {
  const { adapter, draft, saved } = editor;
  const controller: EditorFrameController = {
    status: editor.status === 'ready' && !draft ? 'error' : editor.status,
    deleted: editor.deleted
      ? { name: editor.deleted.name, deletedAt: editor.deleted.deletedAt, restore: editor.restoreDeleted }
      : null,
    thing: adapter.thing,
    listPath: adapter.listPath,
    isNew: editor.isNew,
    dirty: editor.dirty,
    lastSavedAt: editor.lastSavedAt,
    savedName: saved ? adapter.getName(saved) : '',
    name: draft ? adapter.getName(draft) : '',
    setName: name => editor.setDraft(previous => adapter.setName(previous, name)),
    reason: editor.reason,
    setReason: editor.setReason,
    saving: editor.saving,
    save: () => void editor.save(),
    saveAs: async name => (await editor.saveAs(name)) !== null,
    rename: renamable ? async name => (await editor.rename(name)) !== null : undefined,
    revert: editor.revert,
    remove: adapter.remove ? editor.remove : undefined,
    copyName: adapter.copyName,
    error: editor.error,
    clearError: editor.clearError,
    reload: () => void editor.reload(),
    validation: editor.validation,
    leaveAllowed: editor.leaveAllowed,
  };
  return (
    <EditorFrame
      controller={controller}
      listLabel={listLabel}
      kindLabel={kindLabel}
      subtitle={subtitle}
      width={width}
      nameInHeader={nameInHeader}
      namePlaceholder={namePlaceholder}
      nameLabel={nameLabel}
      reasonField={reasonField}
      history={
        history && saved
          ? {
              entityPath: history.entityPath,
              entityId: adapter.getId(saved) ?? null,
              restoreKeys: history.restoreKeys,
              onRestored: () => void editor.reload(),
            }
          : undefined
      }
      valuations={
        trade && history && saved
          ? {
              entityPath: history.entityPath,
              entityId: adapter.getId(saved) ?? null,
              refreshKey: trade.pricedAt?.getTime() ?? 0,
              fileStem: `${adapter.getName(saved) || adapter.thing}-valuations`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            }
          : undefined
      }
      onExport={onExport && draft ? () => onExport(draft) : undefined}
      extraActions={extraActions}
      extraMenuItems={extraMenuItems}
      dependants={dependants && saved ? () => dependants(saved) : undefined}
      trade={trade}
    >
      {draft ? children(draft) : null}
    </EditorFrame>
  );
}

