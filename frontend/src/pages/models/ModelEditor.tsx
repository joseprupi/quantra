// Swaption model editor: calibrate a Hull-White model and keep it.
import { useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor } from '../../components/entity';
import { downloadJson, slugFileName } from '../../lib/download';
import SwaptionModels from './SwaptionModels';
import { modelAdapter, type ModelForm } from './modelAdapter';

export default function ModelEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(modelAdapter, id);
  const onChange = useMemo(() => (update: (p: ModelForm) => ModelForm) => editor.setDraft(update), [editor.setDraft]);
  return (
    <EntityEditorShell<ModelForm>
      editor={editor}
      listLabel="Models"
      kindLabel="Hull-White model"
      subtitle="Hull-White one-factor model calibrated to a swaption volatility surface, for Bermudan swaptions"
      nameInHeader={false}
      renamable={false}
      nameLabel="Model ID"
      history={{ entityPath: '/v1/swaption-models', restoreKeys: ['name', 'kind', 'payload'] }}
      onExport={m => downloadJson(slugFileName(m.id), m)}
    >
      {draft => <SwaptionModels key={editor.revision} model={draft} isNew={editor.isNew} onChange={onChange} />}
    </EntityEditorShell>
  );
}
