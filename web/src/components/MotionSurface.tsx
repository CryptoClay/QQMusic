import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { mountReveals } from '../lib/reveal';
import { historyEntryKey, restoreEntryScroll } from '../lib/router';

export function MotionSurface({ page, route, children }: { page: string; route: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const scroll = useRef<{ key: number | undefined; stop: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    if (ref.current) return mountReveals(ref.current);
  }, [page]);
  useLayoutEffect(() => {
    if (!ref.current || (scroll.current && scroll.current.key === historyEntryKey())) return;
    scroll.current?.stop();
    const stop = restoreEntryScroll(ref.current);
    scroll.current = { key: historyEntryKey(), stop };
  }, [route]);
  useLayoutEffect(() => () => {
    scroll.current?.stop();
    scroll.current = undefined;
  }, []);
  return (
    <div ref={ref} className="motion-surface">
      {children}
    </div>
  );
}
