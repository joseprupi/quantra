import type { ReactNode } from 'react';
import Header from '../Header';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';

export type PageWidth = 'standard' | 'full';

const WIDTH: Record<PageWidth, string> = {
  standard: 'max-w-6xl',
  full: 'max-w-[1600px]',
};

interface PageShellProps {
  /** Tab title ("Yield curves"); "· Quantra" is appended. */
  title?: string;
  /** standard (lists, forms) or full (workbenches). */
  width?: PageWidth;
  /** Extra classes on the page root. */
  className?: string;
  children: ReactNode;
}

/** The frame of every page: the header and one content column. */
export default function PageShell({ title, width = 'standard', className = '', children }: PageShellProps) {
  useDocumentTitle(title);
  return (
    <div className={`min-h-screen bg-surface ${className}`.trim()}>
      <Header />
      <main className={`${WIDTH[width]} mx-auto px-4 sm:px-6 pt-24 pb-16`}>{children}</main>
    </div>
  );
}
