import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';

export function useTrackPress(ref: string) {
  const [menu, setMenu] = useState<'actions' | 'playlist'>();
  const pointer = useRef<{ id: number; x: number; y: number; timer: number } | null>(null);
  const suppressClick = useRef(false);
  const cancel = () => {
    if (pointer.current) window.clearTimeout(pointer.current.timer);
    pointer.current = null;
  };
  useEffect(() => cancel, [ref]);
  return {
    menu,
    setMenu,
    press: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (!event.isPrimary) return;
        suppressClick.current = false;
        if (event.pointerType !== 'touch') return;
        cancel();
        pointer.current = {
          id: event.pointerId, x: event.clientX, y: event.clientY,
          timer: window.setTimeout(() => {
            suppressClick.current = true;
            setMenu('actions');
          }, 500),
        };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const start = pointer.current;
        if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
      onContextMenu(event: MouseEvent<HTMLElement>) {
        if (pointer.current || suppressClick.current) event.preventDefault();
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (!event.detail || !suppressClick.current) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}
