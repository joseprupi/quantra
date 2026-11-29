import { useRef, useState } from 'react';
import Button from '../ui/Button';

interface ImportButtonProps {
  label?: string;
  accept?: string;
  /** Called with the chosen file; errors are the caller's to show. */
  onFile: (file: File) => Promise<void> | void;
  testId?: string;
}

/** "Import" toolbar button: picks a JSON file and hands it over. */
export default function ImportButton({ label = 'Import', accept = '.json,application/json', onFile, testId }: ImportButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={accept}
        className="hidden"
        data-testid={testId ? `${testId}-input` : undefined}
        onChange={async event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          setBusy(true);
          try {
            await onFile(file);
          } finally {
            setBusy(false);
          }
        }}
      />
      <Button onClick={() => input.current?.click()} disabled={busy} data-testid={testId}>
        {busy ? 'Importing…' : label}
      </Button>
    </>
  );
}
