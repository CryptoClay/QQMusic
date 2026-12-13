import { useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { PlaylistOut } from '../api/types';
import { Icon } from '../components/Icon';
import { Button, Cover, Empty, ErrorState, IconButton, PageHeader, Sheet, SkeletonRows } from '../components/ui';
import { parseTime, tracksWord } from '../lib/format';
import { STANDALONE } from '../lib/embedded';
import { useAsync } from '../lib/hooks';
import { usePlaylistPins } from '../lib/playlistPins';
import { Link, enc, useRouteView } from '../lib/router';
import { useSession } from '../lib/session';
import { attempt } from '../lib/ui';

export const playlistArtwork = (p: PlaylistOut) => p.cover_url ?? (p.cover_art ? '/api/nd/cover/' + enc(p.cover_art) + '?size=180' : null);
const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
const lastPlayed = (p: PlaylistOut) => p.last_played_at ? parseTime(p.last_played_at).getTime() : 0;

export function PlaylistsPage() {
  const { me } = useSession();
  const res = useAsync((signal) => api.playlists(signal, true), []);
  const { pins, busy: pinBusy, togglePin, loading: pinsLoading, error: pinError, reload: reloadPins } = usePlaylistPins(me.id);
  const [filter, setFilter] = useRouteView<string>('playlist-name', '');
  const [sort, setSort] = useRouteView<string>('playlist-order', 'recent');
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const needle = filter.trim().toLocaleLowerCase('ru');
  const shown = (res.data ?? []).filter(p => p.name.toLocaleLowerCase('ru').includes(needle));
  const pinned = pins.flatMap(id => shown.find(p => p.id === id) ?? []);
  const rest = shown.filter(p => !pins.includes(p.id)).sort((a, b) =>
    (sort === 'recent' ? lastPlayed(b) - lastPlayed(a) : 0) || collator.compare(a.name, b.name));

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const playlist = await attempt(() => api.createPlaylist(name.trim()), 'Плейлист создан');
    setBusy(false);
    if (!playlist) return;
    setName('');
    setCreating(false);
    setFilter('');
    res.setData(previous => [playlist, ...(previous ?? [])]);
  };

  const group = (title: string, rows: PlaylistOut[]) => (
    <section aria-label={title} className="pt-4">
      <h2 className="mb-1 px-2 text-sm font-semibold text-muted">{title}</h2>
      <ul className="grid gap-x-5 lg:grid-cols-2">
        {rows.map(p => <li key={p.id} className="flex min-w-0 items-center rounded-lg hover:bg-fg/5">
          <PlaylistLink playlist={p} />
          <IconButton icon="star" label={(pins.includes(p.id) ? 'Открепить «' : 'Закрепить «') + p.name + '»'}
            aria-pressed={pins.includes(p.id)} disabled={pinBusy || pinsLoading || !!pinError}
            className={pins.includes(p.id) ? 'text-accent' : 'text-muted'} onClick={() => void togglePin(p.id)} />
        </li>)}
      </ul>
    </section>
  );

  return (
    <div className="mx-auto max-w-[1080px] pb-6">
      <PageHeader title="Плейлисты" back={STANDALONE ? '/library' : '/more'}
        right={<IconButton icon="plus" label="Новый плейлист" onClick={() => setCreating(true)} />} />
      <div className="px-4 sm:px-6">
        <div className="flex flex-wrap gap-2">
          <input className="input min-w-36 flex-1" type="search" value={filter}
            onChange={(event) => setFilter(event.target.value)} placeholder="Найти плейлист" aria-label="Найти плейлист" />
          <select className="input w-auto max-w-full" value={sort} aria-label="Сортировка плейлистов"
            onChange={(event) => setSort(event.target.value)}>
            <option value="recent">Недавно слушали</option>
            <option value="name">По названию</option>
          </select>
        </div>
        {STANDALONE && <Link to="/published-playlists" className="inline-flex min-h-11 items-center gap-2 text-sm text-muted hover:text-fg">
          <Icon name="external" size={16} /> Подборки для всех
        </Link>}
        {pinError && <p className="text-sm text-muted">Закрепления недоступны. <button onClick={() => reloadPins()} className="underline">Повторить</button></p>}
        {res.loading ? <SkeletonRows /> : res.error ? <ErrorState text={res.error} onRetry={() => res.reload()} /> :
          !shown.length ? <Empty icon="playlist" title={needle ? 'Ничего не найдено' : 'Плейлистов пока нет'} /> : <>
            {!!pinned.length && group('Закреплённые', pinned)}
            {!!rest.length && group(pinned.length ? 'Остальные' : 'Ваши плейлисты', rest)}
          </>}
      </div>
      <Sheet open={creating} title="Новый плейлист" onClose={() => { if (!busy) setCreating(false); }}>
        <form className="flex flex-wrap gap-2" onSubmit={(event) => void create(event)}>
          <input className="input min-w-36 flex-1" aria-label="Название нового плейлиста"
            placeholder="Название" value={name} onChange={(event) => setName(event.target.value)} required />
          <Button type="submit" variant="primary" icon="plus" busy={busy} disabled={!name.trim()}>Создать</Button>
        </form>
      </Sheet>
    </div>
  );
}

function PlaylistLink({ playlist }: { playlist: PlaylistOut }) {
  const content = <>
    <Cover src={playlistArtwork(playlist)} icon="playlist" alt="" size={42} />
    <span className="min-w-0">
      <span className="block truncate text-sm font-semibold">{playlist.name}</span>
      <span className="block text-xs text-muted">{tracksWord(playlist.song_count)}</span>
    </span>
  </>;
  const className = 'flex min-h-14 min-w-0 flex-1 items-center gap-3 px-2 py-1';
  return STANDALONE ? <Link to={'/playlist/' + enc(playlist.id)} className={className}>{content}</Link>
    : <div className={className}>{content}</div>;
}
