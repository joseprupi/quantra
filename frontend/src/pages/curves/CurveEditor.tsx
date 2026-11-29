// Yield and inflation curve editor.
import { useEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor } from '../../components/entity';
import type { Curve } from '../../lib/types';
import { exportCurve } from '../../lib/storage/curves';
import CurveBuilder from './CurveBuilder';
import { curveAdapter, curveUsers, type CurvePageMode } from './curveAdapter';

const RESTORE_KEYS = ['name', 'currency', 'day_counter', 'helper_kind', 'reference_date', 'points', 'body'];

export default function CurveEditor() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const mode: CurvePageMode = location.pathname.startsWith('/inflation-curves') ? 'inflation' : 'yield';
  const adapter = useMemo(() => curveAdapter(mode), [mode]);
  const editor = useEntityEditor(adapter, id);
  const firstReport = useRef(true);

  // A yield curve opened under the inflation address (or the reverse) moves to its own page.
  const loadedRole = editor.saved?.role;
  useEffect(() => {
    if (!loadedRole || !editor.saved) return;
    if (mode === 'inflation' && loadedRole !== 'inflation') navigate(`/yield-curves/${editor.saved.id}`, { replace: true });
    if (mode === 'yield' && loadedRole === 'inflation') navigate(`/inflation-curves/${editor.saved.id}`, { replace: true });
  }, [loadedRole, mode, navigate, editor.saved]);

  useEffect(() => {
    firstReport.current = true;
  }, [editor.revision]);

  const onChange = useMemo(
    () => (update: (previous: Curve) => Curve) => {
      // The body's first report is the loaded curve in its own shape: it is
      // the reference for unsaved changes, not an edit.
      editor.setDraft(update, { asBaseline: firstReport.current });
      firstReport.current = false;
    },
    [editor.setDraft],
  );

  return (
    <EntityEditorShell<Curve>
      editor={editor}
      listLabel={mode === 'inflation' ? 'Inflation curves' : 'Yield curves'}
      kindLabel={mode === 'inflation' ? 'Inflation curve' : 'Yield curve'}
      subtitle={mode === 'inflation' ? 'Zero or year-on-year inflation curve bootstrapped from swap quotes' : 'Discount, forward or basis curve, bootstrapped from instruments or interpolated from values'}
      history={{ entityPath: '/v1/curves', restoreKeys: RESTORE_KEYS }}
      onExport={c => exportCurve(c)}
      dependants={curveUsers}
      namePlaceholder={mode === 'inflation' ? 'Name, e.g. EUR HICP zero' : 'Name, e.g. EUR discount'}
    >
      {draft => <CurveBuilder key={editor.revision} curve={draft} pageMode={mode} onChange={onChange} />}
    </EntityEditorShell>
  );
}
