import { useRef, useState } from 'react';
import { api } from '../api/client';
import type { PlaylistPageOut } from '../api/types';
import { attempt } from '../lib/ui';
import { Button, Cover, Field, Sheet, cx } from './ui';
import { Icon } from './Icon';

export function PlaylistEditor({ playlist, onClose, onSaved, onCover }: {
  playlist: PlaylistPageOut;
  onClose: () => void;
  onSaved: () => void;
  onCover: () => void;
}) {
  const [name, setName] = useState(playlist.name);
  const [order, setOrder] = useState(() => playlist.tracks.map((_, index) => index));
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const drag = useRef<{ from: number; to: number; y: number } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const changedOrder = order.length !== playlist.tracks.length || order.some((index, i) => index !== i);
  const withNoDuplicates = () => {
    const seen = new Set<string>();
    return order.filter(index => {
      const track = playlist.tracks[index];
      const id = track.nd_song_id ?? track.ref;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  const withoutDuplicates = withNoDuplicates();
  const duplicates = order.length - withoutDuplicates.length;
  const move = (from: number, to: number) => {
    if (to < 0 || to >= order.length || from === to) return;
    setOrder(before => {
      const next = [...before];
      const [index] = next.splice(from, 1);
      next.splice(to, 0, index);
      return next;
    });
    setAnnouncement(`Позиция ${to + 1} из ${order.length}`);
  };
  const resetDrag = () => { drag.current = null; setOver(null); };
  const save = async () => {
    setBusy(true);
    try {
      if (await attempt(() => api.editPlaylist(playlist.id, {
        name: name.trim() !== playlist.name ? name.trim() : undefined,
        order: changedOrder ? order : undefined,
        order_version: changedOrder ? playlist.order_version ?? undefined : undefined,
      }), 'Плейлист обновлён')) onSaved();
    } finally { setBusy(false); }
  };
  const updateCover = async (file: File) => {
    setBusy(true);
    try {
      if (await attempt(() => api.updatePlaylistCover(playlist.id, file), 'Обложка обновлена')) onCover();
    } finally { setBusy(false); }
  };
  return <Sheet open onClose={() => { if (!busy) onClose(); }} title="Редактировать плейлист"
    footer={<Button variant="primary" className="w-full" busy={busy}
      disabled={!name.trim() || (!changedOrder && name.trim() === playlist.name)} onClick={() => void save()}>Сохранить</Button>}>
    <Field label="Название">
      <input className="input" value={name} maxLength={200} disabled={busy} onChange={event => setName(event.target.value)} />
    </Field>
    <div className="my-4 flex items-center gap-3">
      <Cover src={playlist.cover_url || playlist.tracks[0]?.cover_small_url} icon="playlist" alt="" size={56} />
      <label className="relative inline-flex min-h-11 items-center gap-2 rounded-full bg-raised px-4 text-sm focus-within:ring-2 focus-within:ring-accent">
        <Icon name="image" size={18} />
        Сменить обложку
        <input type="file" accept="image/*" disabled={busy} className="absolute inset-0 w-full cursor-pointer opacity-0"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void updateCover(file);
          }} />
      </label>
    </div>
    {!!duplicates && playlist.order_version && <Button small variant="ghost" disabled={busy}
      onClick={() => { setOrder(withoutDuplicates); setAnnouncement(`Убрано повторов: ${duplicates}`); }}>
      Убрать повторы · {duplicates}
    </Button>}
    {!duplicates && changedOrder && <Button small variant="ghost" disabled={busy}
      onClick={() => setOrder(playlist.tracks.map((_, i) => i))}>Вернуть исходный список</Button>}
    <p className="sr-only" aria-live="polite">{announcement}</p>
    <ul className="mt-2" ref={list}>
      {order.map((index, position) => {
        const track = playlist.tracks[index];
        return <li key={index} data-playlist-position={position}
          className={cx('flex min-h-12 items-center gap-3 rounded-lg px-1', over === position && 'ring-1 ring-inset ring-accent')}>
          <button type="button" disabled={busy || !playlist.order_version} aria-label={`Переместить «${track.title}»`}
            className="grid h-11 w-11 shrink-0 touch-none cursor-grab place-items-center text-muted active:cursor-grabbing"
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { from: position, to: position, y: event.clientY };
            }}
            onPointerMove={event => {
              if (!drag.current || Math.abs(drag.current.y - event.clientY) < 5) return;
              const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-playlist-position]');
              if (target && list.current?.contains(target)) {
                drag.current.to = Number(target.dataset.playlistPosition);
                setOver(drag.current.to);
              }
              const scroll = list.current?.parentElement;
              const bounds = scroll?.getBoundingClientRect();
              if (scroll && bounds) {
                if (event.clientY < bounds.top + 36) scroll.scrollTop -= 14;
                else if (event.clientY > bounds.bottom - 36) scroll.scrollTop += 14;
              }
            }}
            onPointerUp={() => {
              if (drag.current) move(drag.current.from, drag.current.to);
              resetDrag();
            }}
            onPointerCancel={resetDrag} onLostPointerCapture={resetDrag}
            onKeyDown={event => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              move(position, position + (event.key === 'ArrowUp' ? -1 : 1));
            }}>
            <Icon name="grip" size={17} />
          </button>
          <Cover src={track.cover_small_url || track.cover_url} alt="" size={34} />
          <span className="min-w-0">
            <span className="block truncate text-sm">{track.title}</span>
            <span className="block truncate text-xs text-muted">{track.artist}</span>
          </span>
        </li>;
      })}
    </ul>
  </Sheet>;
}
