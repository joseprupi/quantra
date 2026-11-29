// Curve set editor: a named pricing environment of saved curves.
import { useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor } from '../../components/entity';
import type { CurveSet } from '../../lib/types';
import { downloadJson, slugFileName } from '../../lib/download';
import CurveSetReferenceEditor from './CurveSetReferenceEditor';
import { curveSetAdapter } from './curveSetAdapter';

export default function CurveSetEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(curveSetAdapter, id);
  return (
    <EntityEditorShell<CurveSet>
      editor={editor}
      listLabel="Curve sets"
      kindLabel="Curve set"
      subtitle="Pricing environment composed of saved curves"
      width="full"
      history={{ entityPath: '/v1/curve-sets', restoreKeys: ['name', 'currency', 'body'] }}
      onExport={cs => downloadJson(slugFileName(cs.name), cs)}
      namePlaceholder="Name of the curve set"
    >
      {draft => <CurveSetReferenceEditor curveSet={draft} onChange={next => editor.setDraft(next)} />}
    </EntityEditorShell>
  );
}
