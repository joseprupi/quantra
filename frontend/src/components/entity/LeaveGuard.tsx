import { useContext, useEffect, type MutableRefObject } from 'react';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import { ConfirmDialog } from '../ui/ConfirmDialog';

interface LeaveGuardProps {
  /** True while there are unsaved changes. */
  when: boolean;
  /** Set to true just before a deliberate navigation (after Save, Delete). */
  allowed?: MutableRefObject<boolean>;
  message?: string;
  /** Also ask when only the query string changes (pages that keep the open entity in it). */
  includeSearch?: boolean;
}

const DEFAULT_MESSAGE = 'You have unsaved changes. Leave this page and discard them?';

/**
 * Asks before leaving a page with unsaved changes: the browser's own prompt
 * for reload/close, and the portal's dialog for in-app navigation (when the
 * app runs on a data router; under a plain router only the browser prompt).
 */
export default function LeaveGuard(props: LeaveGuardProps) {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  useEffect(() => {
    if (!props.when) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (props.allowed?.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [props.when, props.allowed]);
  return dataRouter ? <RouterLeaveGuard {...props} /> : null;
}

function RouterLeaveGuard({ when, allowed, message = DEFAULT_MESSAGE, includeSearch }: LeaveGuardProps) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      when &&
      !allowed?.current &&
      (currentLocation.pathname !== nextLocation.pathname || (!!includeSearch && currentLocation.search !== nextLocation.search)),
  );
  if (blocker.state !== 'blocked') return null;
  return (
    <ConfirmDialog
      title="Discard unsaved changes?"
      message={message}
      confirmLabel="Leave without saving"
      cancelLabel="Stay"
      danger
      onConfirm={() => blocker.proceed()}
      onCancel={() => blocker.reset()}
    />
  );
}
