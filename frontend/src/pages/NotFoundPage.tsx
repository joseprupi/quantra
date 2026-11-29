import PageShell from '../components/ui/PageShell';
import NotFoundState from '../components/entity/NotFoundState';

/** Any address the portal does not know. */
export default function NotFoundPage() {
  return (
    <PageShell title="Page not found">
      <NotFoundState
        title="Page not found"
        message="There is no page at this address. Check the link, or start again from Home."
        backTo="/"
        backLabel="Go to Home"
      />
    </PageShell>
  );
}
