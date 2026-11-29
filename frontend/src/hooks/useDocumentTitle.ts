import { useEffect } from 'react';

/** Set the browser tab title to "<title> · Quantra" while the page is shown. */
export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    if (!title) return;
    const previous = document.title;
    document.title = `${title} · Quantra`;
    return () => {
      document.title = previous;
    };
  }, [title]);
}
