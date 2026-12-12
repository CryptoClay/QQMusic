import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react';
import { getListenState, moveInQueue, playQueueAt, removeFromQueue, useListen } from '../lib/listen';
import { fmtDuration } from '../lib/format';
import { Button, Cover, IconButton, cx } from './ui';
import { api, request } from '../api/client';
import { useAsync, useInterval } from '../lib/hooks';
import { attempt, toast } from '../lib/ui';
import { PlaylistPicker, type PlaylistPick } from './pickers';
import { TrackMenuButton } from './TrackMenu';
import { Icon } from './Icon';

const rowIds = new WeakMap<object, number>();
let nextRow = 0;

const QUEUE_PAGE_SIZE = 80;

export const PlayerQueue = memo(function PlayerQueue({ timeline = false }: { timeline?: boolean }) {
  const queue = useListen((s) => s.queue);
  const index = useListen((s) => s.index);
  const phase = useListen((s) => s.phase);
  const onWave = useListen((s) => s.context.startsWith('wave:'));
  const upcoming = useMemo(() => queue.slice(index + 1, index + 3).map(t => t.ref), [queue, index]);
  const key = JSON.stringify(upcoming);
  const preparation = useAsync(async (signal) => ({
    key, stages: await request<Record<string, string>>('POST', '/api/listen/queue-status', { signal, json: { refs: upcoming } }),
  }), [key], upcoming.length > 0);
  const stages = preparation.data?.key === key ? preparation.data.stages : undefined;
  useInterval(() => preparation.reload(true), upcoming.some(ref => stages?.[ref] !== 'ready') ? 4000 : null);
  const [selection, setSelection] = useState<Set<(typeof queue)[number]> | null>(null);
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const selected = queue.filter(t => selection?.has(t));
  const save = async (pick: PlaylistPick) => {
    setSaving(true);
    try {
      const songs = [...new Set(selected.flatMap(t => t.nd_song_id ? [t.nd_song_id] : t.ref.startsWith('nd:') ? [t.ref.slice(3)] : []))];
      const refs = [...new Set(selected.filter(t => !t.nd_song_id && !t.ref.startsWith('nd:')).map(t => t.ref))];
      const result = await attempt(async () => {
        const playlistId = pick.kind === 'existing' ? pick.playlist.id : (await api.createPlaylist(pick.name)).id;
        if (songs.length) await api.addToPlaylist(playlistId, { song_ids: songs });
        if (refs.length) await api.download({ track_refs: refs, playlist_id: playlistId });
        return true;
      }, refs.length ? 'Плейлист обновлён · остальные треки добавятся после загрузки' : 'Треки добавлены в плейлист');
      if (result) { setPicker(false); setSelection(null); }
    } finally { setSaving(false); }
  };
  const current = useRef<HTMLLIElement>(null);
  const box = useRef<HTMLElement>(null);
  const drag = useRef<{ from: number; to: number; y: number; queue: typeof queue; active: boolean } | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [view, setView] = useState<{ index: number; page: number } | null>(null);
  const pageCount = Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE));
  const page = Math.min(view?.index === index ? view.page : Math.floor(index / QUEUE_PAGE_SIZE), pageCount - 1);
  const start = page * QUEUE_PAGE_SIZE;
  const movePage = (delta: number) => {
    cancel();
    setView({ index, page: page + delta });
  };
  const occurrences = new Map<number, number>();
  const rowKey = (track: object) => {
    if (!rowIds.has(track)) rowIds.set(track, ++nextRow);
    const id = rowIds.get(track)!;
    const occurrence = occurrences.get(id) || 0;
    occurrences.set(id, occurrence + 1);
    return `${id}:${occurrence}`;
  };
  const cancel = () => {
    drag.current = null;
    setOver(null);
  };
  useEffect(() => {
    const row = current.current,
      panel = box.current;
    if (panel) panel.scrollTop = row ? Math.max(0, row.offsetTop - panel.offsetTop - (timeline ? 210 : 64)) : 0;
  }, [page, timeline]);
  return (
    <section ref={box} aria-label="Очередь" className={cx('player-queue min-h-0 overflow-y-auto', timeline && 'player-queue-timeline')}>
      <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-[#202020] px-4 py-4">
        <h2 className="font-semibold">{timeline ? 'Очередь' : 'Сейчас и далее'}</h2>
        <span className="text-xs text-muted">
          {onWave ? 'Моя волна' : `Далее: ${Math.max(0, queue.length - index - 1)}`}
        </span>
      </div>
      <div className="flex min-h-11 flex-wrap items-center gap-2 px-4 pb-2">
        {selection ? <>
          <Button small disabled={!selected.length} onClick={() => setPicker(true)}>В плейлист · {selected.length}</Button>
          <Button small variant="ghost" onClick={() => setSelection(null)}>Снять выбор</Button>
        </> : <Button small variant="ghost" icon="playlist" onClick={() => setSelection(new Set())}>Выбрать треки</Button>}
      </div>
      <PlaylistPicker open={picker} onClose={() => { if (!saving) setPicker(false); }} busy={saving} onPick={save} />
      {pageCount > 1 && <nav aria-label="Страницы очереди" className="flex items-center justify-between gap-2 px-4 pb-2">
        <Button small disabled={page === 0} onClick={() => movePage(-1)}>Назад</Button>
        <span className="text-center text-xs tabular-nums text-muted" aria-live="polite">
          {start + 1}–{Math.min(start + QUEUE_PAGE_SIZE, queue.length)} из {queue.length}
        </span>
        <Button small disabled={page === pageCount - 1} onClick={() => movePage(1)}>Дальше</Button>
      </nav>}
      <p id="queue-drag-help" className="px-4 pb-2 text-[11px] text-dim">
        Потяните за точки, чтобы изменить порядок. Стрелки на ручке тоже работают.
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <ul className="space-y-1 px-2 pb-3">
        {queue.slice(start, start + QUEUE_PAGE_SIZE).map((track, offset) => {
          const i = start + offset;
          const heading = i === index ? 'Сейчас играет' :
            i === index + 1 || (i > index && offset === 0) ? 'Далее' :
              i < index && offset === 0 ? 'Прослушано' : null;
          return (
          <Fragment key={rowKey(track)}>
          {timeline && heading && <li className="player-queue-heading"><h3>{heading}</h3></li>}
          <li
            data-queue-index={i}
            ref={i === index ? current : undefined}
            aria-current={i === index ? 'true' : undefined}
            className={cx(
              'group flex items-center gap-1 rounded-xl px-2',
              i === index ? 'bg-white/[.07]' : 'hover:bg-white/[.03]',
              i < index && 'opacity-45',
              over === i && 'ring-1 ring-inset ring-accent',
            )}
          >
            {selection && <label className="grid h-11 w-10 shrink-0 place-items-center">
              <input type="checkbox" className="accent-accent" aria-label={`Выбрать «${track.title}»`}
                checked={selection.has(track)} onChange={(e) => setSelection(before => {
                  const updated = new Set(before);
                  if (e.target.checked) updated.add(track); else updated.delete(track);
                  return updated;
                })} />
            </label>}
            <button
              type="button"
              className="inline-flex h-10 w-6 shrink-0 cursor-grab touch-none items-center justify-center text-dim hover:text-fg active:cursor-grabbing"
              aria-label={`Переместить «${track.title}»`}
              aria-describedby="queue-drag-help"
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.focus();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { from: i, to: i, y: event.clientY, queue, active: false };
              }}
              onPointerMove={(event) => {
                const current = drag.current;
                if (!current) return;
                if (!current.active && Math.abs(event.clientY - current.y) < 6) return;
                current.active = true;
                const target = document
                  .elementFromPoint(event.clientX, event.clientY)
                  ?.closest<HTMLElement>('[data-queue-index]');
                if (target && box.current?.contains(target)) {
                  current.to = Number(target.dataset.queueIndex);
                  setOver(current.to);
                }
                const bounds = box.current?.getBoundingClientRect();
                if (bounds && box.current) {
                  if (event.clientY > bounds.bottom - 30) box.current.scrollTop += 12;
                  else if (event.clientY < bounds.top + 30) box.current.scrollTop -= 12;
                }
              }}
              onPointerUp={() => {
                const current = drag.current;
                cancel();
                if (!current?.active) return;
                if (getListenState().queue !== current.queue) {
                  setAnnouncement('Очередь изменилась. Повторите перемещение.');
                  return;
                }
                moveInQueue(current.from, current.to);
                setAnnouncement(`${track.title}: позиция ${current.to + 1}`);
              }}
              onPointerCancel={cancel}
              onLostPointerCapture={cancel}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  cancel();
                  return;
                }
                if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                const to = Math.max(0, Math.min(queue.length - 1, i + (event.key === 'ArrowUp' ? -1 : 1)));
                moveInQueue(i, to);
                setAnnouncement(`${track.title}: позиция ${to + 1}`);
              }}
            >
              <Icon name="grip" size={16} />
            </button>
            <button
              type="button"
              onClick={() => playQueueAt(i)}
              aria-label={`Слушать «${track.title}»`}
              className="flex min-w-0 flex-1 items-center gap-3 py-2.5 text-left"
            >
              <span className="player-queue-number w-4 shrink-0 text-center text-[11px] tabular-nums text-dim">
                {i === index && phase === 'playing' ? (
                  <span className="player-equalizer" aria-label="Играет">
                    <i />
                    <i />
                    <i />
                  </span>
                ) : (
                  i + 1
                )}
              </span>
              <Cover src={track.cover_small_url || track.cover_url} fallbacks={[track.cover_url]} size={40} alt="" />
              <span className="min-w-0 flex-1">
                <span className={cx('block truncate text-sm font-medium', i === index && 'text-accent')}>
                  {track.title}
                </span>
                <span className="block truncate text-xs text-muted">{track.artist}</span>
                {i > index && stages?.[track.ref] === 'ready' && <span className="block text-xs text-accent">Подготовлен</span>}
              </span>
              <span className="hidden text-xs tabular-nums text-dim min-[400px]:block">
                {fmtDuration(track.duration_s)}
              </span>
            </button>
            {i !== index && (
              <IconButton
                icon="x"
                label="Убрать из очереди"
                onClick={() => {
                  const undo = removeFromQueue(i);
                  if (undo) toast('Трек убран из очереди', 'info', { label: 'Отменить', run: () => {
                    if (!undo()) toast('Очередь уже изменилась', 'info');
                  } });
                }}
                size={15}
                className="h-11 w-9 !text-muted lg:h-8 lg:w-8"
              />
            )}
            <TrackMenuButton
              track={track}
              inPlayer
              extra={[
                ...(i > 0
                  ? [{ icon: 'move' as const, label: 'Поднять в очереди', onClick: () => moveInQueue(i, i - 1) }]
                  : []),
                ...(i < queue.length - 1
                  ? [{ icon: 'move' as const, label: 'Опустить в очереди', onClick: () => moveInQueue(i, i + 1) }]
                  : []),
              ]}
              className="!h-8 !w-8 !text-muted"
            />
          </li>
          </Fragment>
          );
        })}
      </ul>
    </section>
  );
});
