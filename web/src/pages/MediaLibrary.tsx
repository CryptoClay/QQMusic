import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { NdAlbumOut, NdArtistOut, NdSongOut } from '../api/types';
import { CollectionHeading } from '../components/CollectionHeading';
import { forgetOpenedCollection, useOpenedCollection } from '../lib/collectionHistory';
import { playAll, TrackRow } from '../components/catalog';
import { Icon } from '../components/Icon';
import { PlaylistEditor } from '../components/PlaylistEditor';
import { SaveCollection } from '../components/SaveCollection';
import { playlistArtwork } from './Playlists';
import { newEventId } from '../lib/plays';
import { refreshStars } from '../lib/stars';
import { LikeButton } from '../components/LikeButton';
import { MusicProfile } from '../components/MusicProfile';
import { Button, Cover, Empty, ErrorState, IconButton, PageHeader, SectionTitle, SkeletonRows, Spinner, cx } from '../components/ui';
import { fmtLength, parseTime, tracksWord } from '../lib/format';
import { useQuery } from '../lib/insights';
import { useDesktop } from '../lib/desktop';
import { useHubEvent } from '../lib/events';
import { useAsync, useRememberScrollX } from '../lib/hooks';
import { Link, enc, goBack, navigate, useRouteView } from '../lib/router';
import { useSession } from '../lib/session';
import { attempt, confirmDialog, toast } from '../lib/ui';
import { useSmartForPage, useSmartPage } from '../lib/smartShuffle';
import { canWave, seedKey, startWave, useWave } from '../lib/wave';

/** The Navidrome library as a player shows it, for the PWA in a plain browser (`STANDALONE`): inside the app these
 * are its native screens. Songs are `NdSongOut` (owned catalog-like tracks), so `TrackRow` plays them. */

// --- pieces ------------------------------------------------------------------------------------------------

export function NdAlbumCard({ album, showArtist = true }: { album: NdAlbumOut; showArtist?: boolean }) {
  return (
    <Link data-reveal to={`/lib/album/${enc(album.id)}`} className="block min-w-0">
      <Cover src={album.cover_url} alt={album.title} icon="disc" className="aspect-square w-full" />
      <div className="mt-2 line-clamp-2 text-sm font-medium leading-tight">{album.title}</div>
      <div className="mt-0.5 truncate text-xs text-muted">{[showArtist ? album.artist : null, album.year].filter(Boolean).join(' · ')}</div>
    </Link>
  );
}

/** A horizontal row of album cards that remembers its scroll. */
export function AlbumRow({ title, albums, rowKey, more }: { title: string; albums: NdAlbumOut[]; rowKey: string; more?: string }) {
  const row = useRememberScrollX(rowKey);
  if (!albums.length) return null;
  return (
    <section aria-label={title}>
      <SectionTitle right={more ? <Link to={more} className="text-sm text-muted hover:text-fg">Все</Link> : undefined}>{title}</SectionTitle>
      <div ref={row} className="no-scrollbar flex gap-4 overflow-x-auto px-4 pb-1">
        {albums.map((a) => (
          <div key={a.id} className="w-36 shrink-0">
            <NdAlbumCard album={a} />
          </div>
        ))}
      </div>
    </section>
  );
}

/** An artist of the library: a tap opens it; `radio` — a tap starts the wave by the artist («Радиостанции»). */
export function NdArtistBubble({ artist, radio = false }: { artist: NdArtistOut; radio?: boolean }) {
  const { starting } = useWave();
  const body = (
    <>
      <span className="relative">
        <Cover src={artist.cover_url} size={104} round icon="user" alt={artist.name} />
        {radio && (
          <span className="absolute bottom-1 right-1 flex h-8 w-8 items-center justify-center rounded-full bg-accent text-on-accent shadow">
            {starting === seedKey({ nd_artist_id: artist.id }) ? <Spinner size={16} /> : <Icon name="wave" size={18} />}
          </span>
        )}
      </span>
      <span className="line-clamp-2 text-sm leading-tight">{artist.name}</span>
    </>
  );
  const cls = 'flex w-28 shrink-0 flex-col items-center gap-2 text-center';
  if (radio && canWave())
    return (
      <button data-reveal type="button" className={cls} aria-label={`Радио: ${artist.name}`} onClick={() => void startWave({ nd_artist_id: artist.id }, 'radio')}>
        {body}
      </button>
    );
  return (
    <Link data-reveal to={`/lib/artist/${enc(artist.id)}`} className={cls}>
      {body}
    </Link>
  );
}

/** «Слушать» and «Перемешать» for a whole list. */
export function ListActions({ tracks, context, children }: { tracks: readonly NdSongOut[]; context?: string; children?: ReactNode }) {
  const smart = useSmartForPage() && (context?.startsWith('playlist:') || context === 'liked'); // «Перемешать» is the smart shuffle
  if (!tracks.length && !children) return null;
  return (
    <div className="flex gap-2 px-4 pb-3 pt-1">
      {tracks.length > 0 && (
        <>
          <Button variant="primary" icon="play" className="flex-1" onClick={() => playAll(tracks, { shuffle: false, context })}>
            Слушать
          </Button>
          <Button icon={smart ? 'shuffleSmart' : 'shuffle'} className="flex-1" onClick={() => playAll(tracks, { shuffle: true, context })}>
            Перемешать
          </Button>
        </>
      )}
      {children}
    </div>
  );
}

function SongList({ tracks, queue = tracks, extra, context, compact = false, selection, toggle }: {
  tracks: readonly NdSongOut[];
  queue?: readonly NdSongOut[];
  context?: string;
  compact?: boolean;
  selection?: Set<string> | null;
  toggle?: (ref: string) => void;
  extra?: (t: NdSongOut, i: number) => Parameters<typeof TrackRow>[0]['menuExtra'];
}) {
  return (
    <ul className={compact ? 'mx-2' : undefined}>
      {tracks.map((t, i) => (
        <li key={`${t.ref}:${i}`} className={selection ? 'flex items-center' : undefined}>
          {selection && <label className="grid h-11 w-10 shrink-0 place-items-center">
            <input type="checkbox" className="h-4 w-4 accent-accent" aria-label={`Выбрать «${t.title}»`}
              checked={selection.has(t.ref)} onChange={() => toggle?.(t.ref)} />
          </label>}
          <div className={selection ? 'min-w-0 flex-1' : undefined}>
            <TrackRow track={t} queue={queue} link={false} showAlbum={!compact} context={context} compact={compact} menuExtra={extra?.(t, i)} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function Hero({ cover, round, title, sub, right }: { cover?: string | null; round?: boolean; title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 pb-4 pt-2 text-center">
      <Cover src={cover} round={round} icon={round ? 'user' : 'disc'} alt={title} className="aspect-square w-52 shadow-2xl" />
      <div className="min-w-0">
        <h2 className="line-clamp-2 text-2xl font-bold leading-tight">{title}</h2>
        {sub && <div className="mt-1 text-sm text-muted">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

// --- pages -------------------------------------------------------------------------------------------------

const LIKED_BATCH_SIZE = 50;

function LikedTrackList({ tracks, compact, view, restoreKey, selection, toggle }: {
  tracks: readonly NdSongOut[];
  compact: boolean;
  view: string;
  restoreKey: string;
  selection: Set<string> | null;
  toggle: (ref: string) => void;
}) {
  const [limit, setLimit] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(restoreKey) ?? 'null');
      if (saved?.view === view && Number.isSafeInteger(saved.limit) && saved.limit > 0) {
        return Math.max(LIKED_BATCH_SIZE, Math.min(saved.limit, tracks.length));
      }
    } catch { /* Optional storage */ }
    return LIKED_BATCH_SIZE;
  });
  const more = useRef<HTMLDivElement>(null);
  const remaining = limit < tracks.length;
  const canObserve = typeof IntersectionObserver === 'function';
  const loadMore = () => setLimit(value => Math.min(value + LIKED_BATCH_SIZE, tracks.length));

  useEffect(() => {
    if (!remaining || !canObserve || !more.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      setLimit(value => Math.min(value + LIKED_BATCH_SIZE, tracks.length));
    }, { rootMargin: '180px 0px' });
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [limit, remaining, canObserve, tracks.length]);

  useEffect(() => {
    try { sessionStorage.setItem(restoreKey, JSON.stringify({ view, limit })); } catch { /* Optional storage */ }
  }, [limit, restoreKey, view]);

  return (
    <>
      <SongList tracks={tracks.slice(0, limit)} queue={tracks} context="liked" compact={compact} selection={selection} toggle={toggle} />
      {remaining && <div ref={more} className="min-h-4 px-4 text-center" data-liked-more>
        {!canObserve && <Button small onClick={loadMore}>Загрузить ещё</Button>}
      </div>}
    </>
  );
}

export function LikedPage() {
  const desktop = useDesktop();
  const res = useAsync((s) => api.ndLiked(s), []);
  useSmartPage('liked', null);
  useHubEvent('library', () => res.reload(true));
  useHubEvent('import', () => res.reload(true));
  useHubEvent('download', (d) => {
    if (['done', 'failed', 'cancelled', 'needs_review'].includes(d.status)) res.reload(true);
  });
  useHubEvent('reconnect', () => res.reload(true));
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') res.reload(true); };
    const changed = () => res.reload(true);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('qqmusic:hub-favorite', changed);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('qqmusic:hub-favorite', changed);
    };
  }, [res.reload]);
  const { me } = useSession();
  const [query, setQuery] = useQuery();
  const viewKey = `qqmusic-liked-view:${me.id}`;
  const params = useMemo(() => {
    if (query.toString()) return query;
    try { return new URLSearchParams(sessionStorage.getItem(viewKey) ?? ''); } catch { return query; }
  }, [query, viewKey]);
  const setParams = (patch: Record<string, string | null>) => {
    const updated = { ...Object.fromEntries(params), ...patch };
    const saved = new URLSearchParams();
    for (const [key, value] of Object.entries(updated)) if (value) saved.set(key, value);
    try { sessionStorage.setItem(viewKey, saved.toString()); } catch { /* Optional storage */ }
    setQuery(updated);
  };
  const q = params.get('q') ?? '';
  const sorting = params.get('sort');
  const sort = sorting === 'oldest' || sorting === 'artist' ? sorting : 'recent';
  const downloadedOnly = params.has('downloaded');
  const songs = res.data?.songs ?? [];
  const shown = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase('ru');
    const filtered = songs.filter((t) => (!downloadedOnly || t.owned) &&
      (!needle || `${t.title} ${t.artist} ${t.album_title ?? ''}`.toLocaleLowerCase('ru').includes(needle)));
    if (sort === 'artist') {
      const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });
      return filtered.sort((a, b) => collator.compare(a.artist, b.artist) || collator.compare(a.title, b.title));
    }
    if (sort === 'oldest') {
      const date = (song: NdSongOut) => song.liked_at ? parseTime(song.liked_at).getTime() : Infinity;
      return filtered.sort((a, b) => date(a) - date(b) || 0);
    }
    return filtered;
  }, [songs, q, sort, downloadedOnly]);
  const listKey = JSON.stringify([q, sort, downloadedOnly]);
  const restoreKey = `${viewKey}:rows`;
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const [saveTracks, setSaveTracks] = useState<NdSongOut[] | null>(null);
  const [editingLikes, setEditingLikes] = useState(false);
  const chosen = songs.filter(t => selection?.has(t.ref));
  const toggle = (ref: string) => {
    if (editingLikes || !selection) return;
    if (!selection.has(ref) && selection.size >= 200) {
      toast('За раз можно выбрать до 200 треков');
      return;
    }
    const next = new Set(selection);
    if (next.has(ref)) next.delete(ref);
    else next.add(ref);
    setSelection(next);
  };
  const unlike = async () => {
    setEditingLikes(true);
    const targets = chosen.map(t => ({ target_type: 'track' as const, ref: t.ref, nd_song_id: t.nd_song_id,
      target_data: { title: t.title, artist: t.artist, album_title: t.album_title, duration_s: t.duration_s,
        cover_url: t.cover_url, cover_small_url: t.cover_small_url } }));
    const apply = async (unstar: boolean) => {
      const result = await attempt(() => api.star({ targets, unstar, client: 'pwa', context: 'liked', event_id: newEventId() }));
      if (result) {
        window.dispatchEvent(new CustomEvent('qqmusic:hub-favorite'));
        void refreshStars(true);
      }
      return result;
    };
    try {
      if (await apply(true)) {
        const refs = new Set(chosen.map(track => track.ref));
        res.setData(before => before && { ...before, songs: before.songs.filter(track => !refs.has(track.ref)) });
        setSelection(null);
        toast(`Убрано из понравившихся · ${targets.length}`, 'success', {
          label: 'Отменить',
          run: () => {
            void apply(false).then(result => { if (result) toast('Лайки восстановлены', 'success'); });
          },
        });
      }
    } finally { setEditingLikes(false); }
  };

  return (
    <div className="liked-page">
      <PageHeader title="Понравившиеся" back="/library" sub={res.data ? tracksWord(songs.length) : undefined} right={<IconButton icon="refresh" label="Обновить" onClick={() => res.reload(true)} />} />
      {res.loading ? (
        <SkeletonRows />
      ) : res.error ? (
        <ErrorState text={res.error} onRetry={() => res.reload()} />
      ) : !songs.length && !res.data?.albums.length && !res.data?.artists.length ? (
        <Empty icon="heart" title="Пока ничего" text="Ставьте ♥ трекам, альбомам и исполнителям — они соберутся здесь." />
      ) : (
        <>
          {selection ? <div className="flex flex-wrap gap-2 px-4 py-2">
            <Button small variant="ghost" disabled={editingLikes} onClick={() => setSelection(null)}>Готово</Button>
            <Button small disabled={!chosen.length || editingLikes} onClick={() => setSaveTracks([...chosen])}>В плейлист · {chosen.length}</Button>
            <Button small disabled={!chosen.length} busy={editingLikes} onClick={() => void unlike()}>Убрать лайки</Button>
          </div> : <ListActions tracks={shown} context="liked">
            {!!shown.length && <IconButton icon="check" label="Выбрать треки" onClick={() => setSelection(new Set())} />}
          </ListActions>}
          {saveTracks && <SaveCollection tracks={saveTracks} title="Добавить понравившиеся в плейлист"
            onClose={() => setSaveTracks(null)} onSaved={() => { setSaveTracks(null); setSelection(null); }} />}
          {songs.length > 0 && (
            <div className="liked-tools">
              <label className="liked-search">
                <Icon name="search" size={19} />
                <input type="search" placeholder="Найти среди понравившихся" aria-label="Найти среди понравившихся" value={q}
                  onChange={(e) => setParams({ q: e.target.value, page: null })} />
              </label>
              <div className="liked-filters">
                <label className="liked-sort">
                  <select aria-label="Сортировка понравившихся" value={sort}
                    onChange={(e) => setParams({ sort: e.target.value === 'recent' ? null : e.target.value, page: null })}>
                    <option value="recent">Сначала новые</option>
                    <option value="oldest">Сначала старые</option>
                    <option value="artist">По исполнителю</option>
                  </select>
                  <Icon name="down" size={14} />
                </label>
                <label className="liked-downloaded">
                  <input type="checkbox" className="absolute inset-0 h-full w-full cursor-pointer opacity-0" checked={downloadedOnly}
                    onChange={(e) => setParams({ downloaded: e.target.checked ? '1' : null, page: null })} />
                  <Icon name={downloadedOnly ? 'check' : 'download'} size={15} />
                  Только скачанные
                </label>
              </div>
            </div>
          )}
          {shown.length ? (
            <LikedTrackList key={listKey} tracks={shown} compact={!desktop} view={listKey} restoreKey={restoreKey} selection={selection} toggle={toggle} />
          ) : <Empty icon="search" title="Треки не найдены" />}
          {!q && <AlbumRow title="Альбомы" albums={res.data?.albums ?? []} rowKey="liked:albums" />}
          {!q && (res.data?.artists.length ?? 0) > 0 && (
            <section aria-label="Исполнители">
              <SectionTitle>Исполнители</SectionTitle>
              <ArtistRow artists={res.data?.artists ?? []} rowKey="liked:artists" />
            </section>
          )}
        </>
      )}
    </div>
  );
}

export function ArtistRow({ artists, rowKey, radio }: { artists: NdArtistOut[]; rowKey: string; radio?: boolean }) {
  const row = useRememberScrollX(rowKey);
  return (
    <div ref={row} className="no-scrollbar flex gap-3 overflow-x-auto px-4 pb-1">
      {artists.map((a) => (
        <NdArtistBubble key={a.id} artist={a} radio={radio} />
      ))}
    </div>
  );
}

export function PlaylistPage({ id }: { id: string }) {
  const { me } = useSession();
  const res = useAsync((s) => api.playlist(id, s), [id]);
  const [editing, setEditing] = useState(false);
  const p = res.data;
  const context = 'playlist:' + id;
  useSmartPage(context, p?.name ?? null);
  useOpenedCollection(p && {
    kind: 'playlist', to: '/playlist/' + enc(id), title: p.name, subtitle: tracksWord(p.song_count),
    cover: p.cover_url || p.tracks[0]?.cover_small_url || p.tracks[0]?.cover_url,
  });
  const [filter, setFilter] = useRouteView<string>('playlist-filter:' + id, '');
  const needle = filter.trim().toLocaleLowerCase('ru');
  const rows = p?.tracks.map((track, index) => ({ track, index })).filter(({ track }) =>
    (track.title + ' ' + track.artist).toLocaleLowerCase('ru').includes(needle)) ?? [];
  const visible = rows.map(({ track }) => track);

  const remove = async (i: number, t: NdSongOut) => {
    if (await attempt(() => api.removeFromPlaylist(id, [i]), `«${t.title}» убран из плейлиста`)) res.reload(true);
  };
  const drop = async () => {
    if (!p || !(await confirmDialog({ title: `Удалить плейлист «${p.name}»?`, body: 'Песни останутся в библиотеке.', okLabel: 'Удалить', danger: true }))) return;
    if (await attempt(() => api.deletePlaylist(id), 'Плейлист удалён')) {
      forgetOpenedCollection(me.id, '/playlist/' + enc(id));
      navigate('/playlists', { replace: true });
    }
  };

  if (res.loading) return (<><PageHeader title="Плейлист" back="/playlists" /><SkeletonRows /></>);
  if (!p) return (<><PageHeader title="Плейлист" back="/playlists" /><ErrorState text={res.error ?? 'Плейлист не найден'} onRetry={() => res.reload()} /></>);
  return (
    <div>
      <PageHeader title={p.name} back="/playlists" right={<div className="flex gap-1">
        <IconButton icon="edit" label="Редактировать плейлист" onClick={() => { res.reload(true); setEditing(true); }} />
        <IconButton icon="trash" label="Удалить плейлист" onClick={drop} />
      </div>} />
      {editing && <PlaylistEditor key={`${id}:${p.order_version ?? ''}`} playlist={p} onClose={() => setEditing(false)}
        onSaved={() => { setEditing(false); res.reload(true); }} onCover={() => res.reload(true)} />}
      <Hero
        cover={p.cover_url || p.tracks[0]?.cover_url || playlistArtwork(p)}
        title={p.name}
        sub={[tracksWord(p.song_count), p.duration_s ? fmtLength(p.duration_s) : null].filter(Boolean).join(' · ')}
      />
      <ListActions tracks={visible} context={context} />
      {p.tracks.length > 0 && <div className="px-4 pb-3">
        <Link className="inline-flex min-h-11 items-center text-sm text-accent"
          to={`/community-playlists?source=${enc(id)}&name=${enc(p.name)}`}>Подготовить публикацию</Link>
      </div>}
      {p.tracks.length ? (
        <>
          <div className="px-4 pb-2">
            <input className="input max-w-sm" type="search" aria-label="Поиск по трекам плейлиста" placeholder="Найти трек"
              value={filter} onChange={(event) => setFilter(event.target.value)} />
          </div>
          {rows.length ? <SongList tracks={visible} context={context}
            extra={(t, i) => [{ icon: 'x', label: 'Убрать из плейлиста', onClick: () => void remove(rows[i].index, t) }]} />
            : <Empty icon="search" title="Треки не найдены" />}
        </>
      ) : (
        <Empty icon="playlist" title="Плейлист пуст" text="Добавляйте треки через ⋯ → «Добавить в плейлист»." />
      )}
    </div>
  );
}

export function ArtistsPage() {
  const res = useAsync((s) => api.ndArtists(s), []);
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase('ru');
    return (res.data ?? []).filter((a) => !needle || a.name.toLocaleLowerCase('ru').includes(needle));
  }, [res.data, q]);
  return (
    <div>
      <PageHeader title="Исполнители" back="/library" sub={res.data ? `${res.data.length}` : undefined} />
      <div className="px-4 pb-2">
        <input className="input" type="search" placeholder="Найти исполнителя" aria-label="Найти исполнителя" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {res.loading ? (
        <SkeletonRows />
      ) : res.error ? (
        <ErrorState text={res.error} onRetry={() => res.reload()} />
      ) : !shown.length ? (
        <Empty icon="user" title={q ? 'Никого не нашлось' : 'В библиотеке пока нет исполнителей'} />
      ) : (
        <ul>
          {shown.map((a) => (
            <li key={a.id}>
              <Link to={`/lib/artist/${enc(a.id)}`} className="flex min-h-16 items-center gap-3 px-4 py-2 hover:bg-fg/5">
                <Cover src={a.cover_url} size={48} round icon="user" alt="" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{a.name}</span>
                  <span className="block text-xs text-muted">{albumsWord(a.album_count)}</span>
                </span>
                {a.starred && <Icon name="heart" filled size={16} className="text-accent" />}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const albumsWord = (n: number) => {
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? 'альбом' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'альбома' : 'альбомов';
  return `${n} ${w}`;
};

export function NdArtistPage({ id }: { id: string }) {
  const [customCover,setCustomCover] = useState('');
  const res = useAsync((s) => api.ndArtist(id, s), [id]);
  const { starting } = useWave();
  if (res.loading) return (<><PageHeader title="Исполнитель" back="/artists" /><SkeletonRows /></>);
  if (!res.data) return (<><PageHeader title="Исполнитель" back="/artists" /><ErrorState text={res.error ?? 'Исполнитель не найден'} onRetry={() => res.reload()} /></>);
  const { artist, albums, top_tracks = [] } = res.data;
  return (
    <div>
      <CollectionBack fallback="/artists" />
      <CollectionHeading cover={customCover || artist.cover_url || albums[0]?.cover_url}
        portrait title={artist.name} details={albumsWord(albums.length)} actions={<>
          {canWave() && (
            <Button
              variant="primary"
              icon="wave"
              busy={starting === seedKey({ nd_artist_id: artist.id })}
              onClick={() => void startWave({ nd_artist_id: artist.id }, 'radio')}
            >
              Радио по исполнителю
            </Button>
          )}
          <LikeButton targetType="artist" ndId={artist.id} title={artist.name} data={{ name: artist.name }} />
        </>}
      />
      {!!top_tracks.length && <section aria-label="Популярные треки">
        <SectionTitle>Популярные треки</SectionTitle>
        <SongList tracks={top_tracks} context="artist" />
      </section>}
      {!!albums.length && <section aria-label="Релизы">
        <SectionTitle>Релизы</SectionTitle>
        <div className="collection-strip">
          {albums.map(a => <NdAlbumCard key={a.id} album={a} showArtist={false} />)}
        </div>
      </section>}
      <MusicProfile kind="artist" refId={`nd:${id}`} onCover={setCustomCover}/>
    </div>
  );
}

export function NdAlbumPage({ id }: { id: string }) {
  const [customCover,setCustomCover] = useState('');
  const res = useAsync((s) => api.ndAlbum(id, s), [id]);
  useOpenedCollection(res.data && {
    kind: 'album', to: '/lib/album/' + enc(id), title: res.data.title, subtitle: res.data.artist,
    cover: customCover || res.data.cover_url,
  });
  if (res.loading) return (<><PageHeader title="Альбом" back="/library" /><SkeletonRows /></>);
  if (!res.data) return (<><PageHeader title="Альбом" back="/library" /><ErrorState text={res.error ?? 'Альбом не найден'} onRetry={() => res.reload()} /></>);
  const a = res.data;
  const tracks = [...(a.tracks ?? [])].sort((a, b) => trackDisc(a) - trackDisc(b) || (a.track_no ?? 0) - (b.track_no ?? 0));
  const discs = [...new Set(tracks.map(trackDisc))];
  return (
    <div>
      <CollectionBack fallback="/library" />
      <CollectionHeading
        cover={customCover || a.cover_url?.replace(/size=\d+/, 'size=600')}
        title={a.title}
        details={
          <>
            {a.artist_id ? (
              <Link to={`/lib/artist/${enc(a.artist_id)}`} className="font-medium text-fg hover:underline">
                {a.artist}
              </Link>
            ) : (
              a.artist
            )}
            {[a.year, tracksWord(a.song_count), a.duration_s ? fmtLength(a.duration_s) : null].filter(Boolean).map((x) => ` · ${x}`)}
          </>
        }
        actions={<>
          {tracks.length > 0 && <Button variant="primary" icon="play" onClick={() => playAll(tracks, { context: 'album' })}>Слушать</Button>}
          <LikeButton targetType="album" ndId={a.id} title={a.title} data={{ name: a.title, artist: a.artist }} />
          {tracks.length > 0 && <IconButton icon="shuffle" label="Перемешать"
            onClick={() => playAll(tracks, { context: 'album', shuffle: true })} />}
        </>}
      />
      {discs.map(disc => <section key={disc} aria-label={discs.length > 1 ? 'Диск ' + disc : 'Треки'}>
        {discs.length > 1 && <SectionTitle>Диск {disc}</SectionTitle>}
        <ul>{tracks.filter(t => trackDisc(t) === disc).map((t, i) => (
          <li key={`${t.nd_song_id}:${i}`}>
            <TrackRow track={t} number={t.track_no ?? i + 1} queue={tracks} link={false} context="album" />
          </li>
        ))}</ul>
      </section>)}
      {!tracks.length && <Empty icon="disc" title="В альбоме пока нет треков" />}
      <MusicProfile kind="album" refId={`nd:${id}`} onCover={setCustomCover}/>
    </div>
  );
}

function trackDisc({ disc_no }: NdSongOut) { return disc_no || 1; }

function CollectionBack({ fallback }: { fallback: string }) {
  return <div className="pt-safe px-2">
    <IconButton icon="back" label="Назад" onClick={() => goBack(fallback)} />
  </div>;
}

/** «Все альбомы» of the library, by name, a page at a time. */
export function NdAlbumsPage() {
  const [pages, setPages] = useState<NdAlbumOut[][]>([]);
  const first = useAsync((s) => api.ndAlbums('alphabeticalByName', 0, 60, s), []);
  const [busy, setBusy] = useState(false);
  const all = [...(first.data ?? []), ...pages.flat()];
  const done = (first.data?.length ?? 0) < 60 || (pages.length > 0 && pages[pages.length - 1].length < 60);
  const more = async () => {
    setBusy(true);
    const next = await attempt(() => api.ndAlbums('alphabeticalByName', all.length, 60));
    setBusy(false);
    if (next) setPages((p) => [...p, next]);
  };
  return (
    <div>
      <PageHeader title="Все альбомы" back="/library" />
      {first.loading ? (
        <SkeletonRows />
      ) : first.error ? (
        <ErrorState text={first.error} onRetry={() => first.reload()} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 px-4 pb-4 sm:grid-cols-3">
            {all.map((a) => (
              <NdAlbumCard key={a.id} album={a} />
            ))}
          </div>
          {!done && (
            <div className={cx('px-4 pb-6')}>
              <Button block onClick={more} busy={busy}>
                Показать ещё
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
