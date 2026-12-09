import { useEffect, useRef } from 'react';

function codeToAsciiChar(code: string, shiftKey: boolean): string | null {
  if (code.startsWith('Digit')) return code.replace('Digit', '');
  if (code.startsWith('Numpad')) {
    const sub = code.replace('Numpad', '');
    if (/^\d$/.test(sub)) return sub;
  }
  if (code.startsWith('Key')) {
    const ch = code.replace('Key', '');
    return shiftKey ? ch.toUpperCase() : ch.toUpperCase();
  }
  if (code === 'Minus' || code === 'NumpadSubtract') return '-';
  return null;
}

export function useBarcodeScanner(onScan: (barcode: string) => void, enabled = true) {
  const bufferRef = useRef<string>('');
  const lastTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) &&
        target.getAttribute('data-allow-barcode') !== 'true';
      if (isInput) return;

      const now = performance.now();
      if (now - lastTimeRef.current > 90) {
        bufferRef.current = '';
      }
      lastTimeRef.current = now;

      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        if (bufferRef.current.length >= 4) {
          e.preventDefault();
          const scanned = bufferRef.current;
          bufferRef.current = '';
          onScan(scanned);
        }
        return;
      }

      const ch = codeToAsciiChar(e.code, e.shiftKey);
      if (ch) {
        bufferRef.current += ch;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onScan, enabled]);
}
