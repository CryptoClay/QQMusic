import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorMessage, invalidateCache, isAbort, libraryCoverUrl, peekCache, request, withQuery } from '../api/client';
import type { Candidate, LibTrackOut, ProviderSearchOut, SearchOut, SearchTracksOut, TrackOut } from '../api/types';
import { ArtistBubble, ReleaseCard, TrackRow, listenTrack } from '../components/catalog';
import { useTrackPress } from '../lib/trackPress';
import { TrackMenuButton } from '../components/TrackMenu';
import { CandidateRow, fileRef } from '../components/candidate';
import { Icon } from '../components/Icon';
import { LikeButton } from '../components/LikeButton';
import { WaveCard } from '../components/Wave';
import { Button, Empty, ErrorState, IconButton, Notice, SectionTitle, Segmented, SkeletonRows, Spinner } from '../components/ui';
import { startDownload } from '../lib/actions';
import { useHubEvent } from '../lib/events';
import { fmtDuration, trackEdition } from '../lib/format';
import { useAsync, useDebounced, useRememberScrollX, type AsyncState } from '../lib/hooks';
import { extendQueue, listen, markQueued, useListen } from '../lib/listen';
import { canPlay, canPlayAll, playList } from '../lib/player';
import { Link, navigate, useRouteView } from '../lib/router';
import { useDesktop } from '../lib/desktop';
import { DesktopSearchHeader, DesktopSearchEmpty, DesktopSearchResults } from '../components/SearchDesktop';
import { MixCard } from './Mix';
import { SourceProblem } from '../components/SourceProblem';

export type SearchTab = 'catalog' | 'library' | 'files' | 'reuploads';

export const searchTab = (v: string | null): SearchTab => (v === 'library' || v === 'files' || v === 'reuploads' ? v : 'catalog');

export function SearchPage({ initialQuery, initialTab }: { initialQuery: string; initialTab: SearchTab }) {
  const [q, setQ] = useState(initialQuery);
  const [tab, setTab] = useState<SearchTab>(initialTab);
  const dq = useDebounced(q.trim(), 400);
  const inputRef = useRef<HTMLInputElement>(null);
  const [historyError, setHistoryError] = useState<string>();
  const desktop = useDesktop();

  // Keep the query in the URL so "back" from an artist/album restores the results.
  useEffect(() => {
    const target = withQuery('/search', { q: dq, tab: tab === 'catalog' ? undefined : tab });
    if (window.location.hash !== '#' + target) navigate(target, { replace: true });
  }, [dq, tab]);

  // Record the query even if its search results are already cached. Tabs share one history.
  useEffect(() => {
    if (dq.length < 2) return;
    let active = true;
    api.rememberSearch(dq).then(
      () => { if (active) setHistoryError(undefined); },
      (e) => { if (active) setHistoryError(`Не удалось сохранить запрос в истории. ${errorMessage(e)}`); },
    );
    return () => { active = false; };
  }, [dq]);

  // External navigation to /search?q=… (links, tab bar) replaces the query.
  useEffect(() => {
    setQ((cur) => (cur.trim() === initialQuery ? cur : initialQuery));
  }, [initialQuery]);
  useEffect(() => setTab(initialTab), [initialTab]);

  useEffect(() => {
    if (!initialQuery) inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return desktop ? (
    <div>
      <DesktopSearchHeader tab={tab} onTab={setTab} query={q} onQuery={setQ} inputRef={inputRef} />
      {historyError && <div className="mx-auto max-w-[1180px] px-8 pb-3"><Notice>{historyError}</Notice></div>}
      {tab === 'library' ? <DesktopSearchResults><LocalResults key={dq} q={dq} /></DesktopSearchResults> : !dq ? <><DesktopSearchEmpty onSearch={() => inputRef.current?.focus()} /><DesktopSearchResults><RecentSearches onPick={setQ} hideEmpty /></DesktopSearchResults></> : <DesktopSearchResults>{tab === 'catalog' ? <CatalogResults q={dq} /> : tab === 'files' ? <ProviderResults q={dq} /> : <ReuploadResults q={dq} />}</DesktopSearchResults>}
    </div>
  ) : (
    <div>
      <header className="pt-safe sticky top-0 z-20 bg-bg/95 px-4 pb-3 backdrop-blur">
        <h1 className="pb-3 pt-4 text-2xl font-bold">Поиск</h1>
        <div className="relative">
          <Icon name="search" size={20} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-dim" />
          <input
            ref={inputRef}
            type="search"
            maxLength={512}
            enterKeyHint="search"
            className="input h-12 rounded-full pl-11 pr-11"
            placeholder="Исполнитель, альбом или трек"
            aria-label="Поиск"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          {q && (
            <IconButton
              icon="x"
              label="Очистить"
              className="absolute right-0.5 top-1/2 -translate-y-1/2 text-muted"
              onClick={() => {
                setQ('');
                inputRef.current?.focus();
              }}
            />
          )}
        </div>
        <div className="mt-3">
          <Segmented<SearchTab>
            label="Где искать"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'catalog', label: 'Всё' },
              { value: 'library', label: 'Библиотека' },
              { value: 'files', label: 'Файлы' },
              { value: 'reuploads', label: 'Без цензуры' },
            ]}
          />
        </div>
      </header>

      {historyError && <div className="px-4 pb-3"><Notice>{historyError}</Notice></div>}

      {tab === 'library' ? <LocalResults key={dq} q={dq} /> : !dq ? (
        <>
          <MixCard />
          <WaveCard />
          <RecentSearches onPick={setQ} />
        </>
      ) : tab === 'catalog' ? (
        <CatalogResults q={dq} />
      ) : tab === 'files' ? (
        <ProviderResults q={dq} />
      ) : (
        <ReuploadResults q={dq} />
      )}
    </div>
  );
}

function RecentSearches({ onPick, hideEmpty = false }: { onPick: (q: string) => void; hideEmpty?: boolean }) {
  const res = useAsync((s) => api.searchHistory(s), []);
  const [expanded, setExpanded] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string>();
  useHubEvent('search_history', () => res.reload(true));
  useHubEvent('reconnect', () => res.reload(true));
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') res.reload(true); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('qqmusic:resume', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('qqmusic:resume', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
    };
  }, [res.reload]);

  const clear = async () => {
    setClearing(true);
    setClearError(undefined);
    try {
      await api.clearSearchHistory();
      res.reload(true);
    } catch (e) {
      setClearError(`Не удалось очистить историю. ${errorMessage(e)}`);
    } finally {
      setClearing(false);
    }
  };

  const recent = res.data?.queries ?? [];
  if (!res.data && res.loading) return <SkeletonRows n={3} />;
  if (res.error && !recent.length) return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  if (!recent.length) {
    if (hideEmpty) return null;
    return <Empty icon="search" title="Что будем слушать?" text="Ищите по каталогу Deezer и hitmoz, по своей библиотеке или по файлам в источниках." />;
  }
  return (
    <div>
      <SectionTitle
        right={
          <Button
            small
            variant="ghost"
            disabled={clearing}
            onClick={() => void clear()}
          >
            Очистить
          </Button>
        }
      >
        Недавние запросы
      </SectionTitle>
      {(clearError || res.error) && <div className="px-4 pb-3"><Notice>{clearError || res.error}</Notice></div>}
      <ul id="recent-searches-list">
        {(expanded ? recent : recent.slice(0, 8)).map((r) => (
          <li key={r}>
            <button type="button" className="flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-fg/5" onClick={() => onPick(r)}>
              <Icon name="search" size={18} className="text-dim" />
              <span className="truncate">{r}</span>
            </button>
          </li>
        ))}
      </ul>
      {recent.length > 8 && (
        <div className="px-4 py-2">
          <Button variant="ghost" aria-expanded={expanded} aria-controls="recent-searches-list" onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Свернуть' : 'Показать ещё'}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Tracks of the list from its end at which the next page starts loading. */
const MORE_AT = 10;

interface MoreTracks {
  q: string;
  first: SearchOut | undefined;
  pages: TrackOut[][];
  next: number | null;
  loading: boolean;
  failed: boolean;
}

/** Pages loaded earlier for this search are still in the request cache: "back" to the results gets them (and the
 * scroll position) again at once. */
function restoreMore(q: string, first: SearchOut | undefined): MoreTracks {
  const pages: TrackOut[][] = [];
  let next = first?.tracks_next ?? null;
  for (let p: SearchTracksOut | undefined; next !== null && (p = peekCache(withQuery('/api/search/tracks', { q, offset: next }))); ) {
    pages.push(p.tracks);
    next = p.next_offset ?? null;
  }
  return { q, first, pages, next, loading: false, failed: false };
}

/** The search's tracks, more of them as the list is scrolled (GET /api/search/tracks): the next page is asked for
 * when the row `MORE_AT` from the end comes into view, until the catalog has no more. */
function useMoreTracks(q: string, first: SearchOut | undefined) {
  const [st, setSt] = useState(() => restoreMore(q, first));
  const ctl = useRef<AbortController | null>(null);
  let cur = st;
  if (st.q !== q || st.first !== first) {
    cur = restoreMore(q, first);
    setSt(cur);
  }
  // a new search: the page being loaded for the old one is not needed
  useEffect(() => () => ctl.current?.abort(), [q, first]);

  const tracks = useMemo(() => {
    const seen = new Set<string>();
    return [...(cur.first?.tracks ?? []), ...cur.pages.flat()].filter((t) => !seen.has(t.ref) && !!seen.add(t.ref));
  }, [cur.first, cur.pages]);

  const loadMore = () => {
    if (cur.loading || cur.next === null) return;
    const { q: forQ, first: forFirst, next } = cur;
    const c = new AbortController();
    ctl.current?.abort();
    ctl.current = c;
    const same = (s: MoreTracks) => s.q === forQ && s.first === forFirst;
    setSt((s) => (same(s) ? { ...s, loading: true, failed: false } : s));
    api.searchTracks(forQ, next, c.signal).then(
      (p) => setSt((s) => (same(s) && !c.signal.aborted ? { ...s, pages: [...s.pages, p.tracks], next: p.next_offset ?? null, loading: false } : s)),
      (e) => {
        if (c.signal.aborted || isAbort(e)) return;
        setSt((s) => (same(s) ? { ...s, loading: false, failed: true } : s));
      },
    );
  };

  // the row MORE_AT from the end (the last one in a short list) is watched; when the list grows, the next one is
  const trigger = cur.next !== null && !cur.loading && !cur.failed ? Math.max(0, tracks.length - MORE_AT) : -1;
  const sentinel = useRef<HTMLDivElement>(null);
  const loadRef = useRef(loadMore);
  loadRef.current = loadMore;
  useEffect(() => {
    const el = sentinel.current;
    if (trigger < 0 || !el || typeof IntersectionObserver === 'undefined') return;
    // a row above the screen counts too: a fast fling may pass it between two frames
    const o = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting || e.boundingClientRect.bottom < 0)) loadRef.current();
    });
    o.observe(el);
    return () => o.disconnect();
  }, [trigger, tracks]);

  // the page's own player plays on through the tracks loaded after it started (the app's player keeps its queue)
  useEffect(() => {
    if (!canPlayAll()) extendQueue(tracks.map(listenTrack));
  }, [tracks]);

  return { tracks, trigger, sentinel, loading: cur.loading, failed: cur.failed, loadMore };
}

function CatalogResults({ q }: { q: string }) {
  const res = useAsync((s) => api.search(q, s).then((out) => ({ q, out })), [q]);
  const fresh = res.data?.q === q ? res.data.out : peekCache<SearchOut>(withQuery('/api/search', { q }));
  // while a new search loads, the results of the previous one stay on screen
  const [dataQ, data] = fresh ? [q, fresh] : res.data ? [res.data.q, res.data.out] : [q, undefined];
  const [ownedOnly, setOwnedOnly] = useRouteView<boolean>('catalog-owned:' + q, false);
  const more = useMoreTracks(data?.search_query || dataQ, ownedOnly ? undefined : data);
  const artistsRow = useRememberScrollX(`search:${q}:artists`);
  const albumsRow = useRememberScrollX(`search:${q}:albums`);
  if (res.loading && !data) return <SkeletonRows n={8} />;
  if (res.error) return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  if (!data) return null;
  const empty = !data.library.length && (ownedOnly || (!data.artists.length && !data.albums.length && !data.tracks.length));
  const local = ownedOnly ? data.library : data.library.slice(0, 5);
  return (
    <div className="pb-4">
      <label className="mx-4 flex min-h-11 flex-wrap items-center gap-2 text-sm">
        <input type="checkbox" checked={ownedOnly} className="accent-accent" onChange={(e) => setOwnedOnly(e.target.checked)} />
        Есть в библиотеке
      </label>
      {!ownedOnly && data.search_query && data.search_query !== dataQ && <p className="px-4 pb-2 text-sm text-muted">Ищем «{data.search_query}»</p>}
      {!ownedOnly && data.errors.length > 0 && (
        <div className="px-4 pt-2">
          <SourceProblem detail={data.errors.join('\n')} onRetry={() => { invalidateCache('/api/search'); res.reload(); }} />
        </div>
      )}
      {empty && <Empty icon="search" title="Ничего не найдено" text="Попробуйте другое написание или поищите среди файлов в источниках." />}

      {data.library.length > 0 && (
        <section aria-label="В библиотеке">
          <SectionTitle>В библиотеке</SectionTitle>
          {local.map((t, _, shown) => (
            <LibraryTrackRow key={t.id} t={t} onPlay={t.nd_song_id ? () => playLibrary(shown, t) : undefined} />
          ))}
        </section>
      )}

      {!ownedOnly && data.artists.length > 0 && (
        <section aria-label="Исполнители">
          <SectionTitle>Исполнители</SectionTitle>
          <div ref={artistsRow} className="no-scrollbar flex gap-3 overflow-x-auto px-4 pb-1">
            {data.artists.map((a) => (
              <ArtistBubble key={a.ref} artist={a} />
            ))}
          </div>
        </section>
      )}

      {!ownedOnly && data.albums.length > 0 && (
        <section aria-label="Альбомы">
          <SectionTitle>Альбомы</SectionTitle>
          <div ref={albumsRow} className="no-scrollbar flex gap-4 overflow-x-auto px-4 pb-1">
            {data.albums.map((a) => (
              <div key={a.ref} className="w-36 shrink-0">
                <ReleaseCard album={a} showArtist />
              </div>
            ))}
          </div>
        </section>
      )}

      {more.tracks.length > 0 && (
        <section aria-label="Треки">
          <SectionTitle>Треки</SectionTitle>
          {more.tracks.map((t, i) => (
            <div key={t.ref}>
              {i === more.trigger && <div ref={more.sentinel} aria-hidden />}
              <TrackRow track={t} showAlbum edition={trackEdition(t.title)} queue={more.tracks} />
            </div>
          ))}
          {more.loading && (
            <div className="flex justify-center py-4 text-muted" role="status" aria-label="Загружаю ещё">
              <Spinner size={20} />
            </div>
          )}
          {more.failed && (
            <div className="flex items-center justify-center gap-3 px-4 py-3 text-sm text-muted">
              Не удалось загрузить ещё
              <Button small variant="ghost" onClick={more.loadMore}>
                Повторить
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function playLibrary(tracks: LibTrackOut[], track: LibTrackOut) {
  if (canPlay()) return playList(tracks, t => t.nd_song_id, track);
  const queue = tracks.filter(t => t.nd_song_id).map(t => ({ ref: 'nd:' + t.nd_song_id, title: t.title, artist: t.artist, duration_s: t.duration_s, cover_url: t.album_id ? libraryCoverUrl(t.album_id,600) : undefined, cover_small_url: t.album_id ? libraryCoverUrl(t.album_id,100) : undefined, album_ref: undefined }));
  const selected = queue.find(t => t.ref === 'nd:' + track.nd_song_id);
  if (selected) listen(selected, queue, 'search');
}

function LocalResults({ q }: { q: string }) {
  const [quality, setQuality] = useRouteView<string>('library-quality:' + q, 'all');
  const [available, setAvailable] = useRouteView<boolean>('library-available:' + q, false);
  const [offset, setOffset] = useRouteView<number>('library-offset:' + q, 0);
  type LocalTrack = LibTrackOut & { available: boolean };
  const res = useAsync(s => request<{ tracks: LocalTrack[]; total: number; next_offset: number | null }>('GET',
    withQuery('/api/search/library', { q, quality, available, offset, limit: 30 }), { signal: s }), [q, quality, available, offset]);
  useHubEvent('library', () => res.reload(true));
  const tracks = res.data?.tracks ?? [];
  return <section className="pb-5" aria-label="Поиск по библиотеке">
    <div className="flex flex-wrap items-center gap-4 px-4 py-3 text-sm">
      <label className="flex items-center gap-2">Качество<select className="input w-auto" value={quality} onChange={e => { setQuality(e.target.value); setOffset(0); }}><option value="all">Любое</option><option value="lossless">Без потерь</option><option value="lossy">Сжатое</option></select></label>
      <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={available} onChange={e => { setAvailable(e.target.checked); setOffset(0); }} />Только доступные файлы</label>
    </div>
    {res.loading ? <SkeletonRows n={5} /> : res.error ? <ErrorState text={res.error} onRetry={() => res.reload()} /> : <>
      <p className="px-4 pb-2 text-xs text-muted">Найдено: {res.data?.total ?? 0}. Локальные файлы — внешний каталог не запрашивается.</p>
      {!tracks.length && <Empty icon="search" title="В библиотеке ничего не найдено" text="Измените запрос или фильтры; новую музыку можно найти во вкладке «Всё»." />}
      {tracks.map(t => <div key={t.id}><LibraryTrackRow t={t} onPlay={t.available && t.nd_song_id ? () => playLibrary(tracks.filter(x => x.available && x.nd_song_id), t) : undefined} /><p className="px-4 pb-2 text-xs text-muted">{t.available ? 'Файл на сервере' : 'Файл отсутствует'} · {t.codec?.toUpperCase() ?? 'Формат неизвестен'}{t.bitrate_kbps ? ` · ${t.bitrate_kbps} кбит/с` : ''}</p></div>)}
      <div className="flex justify-between gap-3 px-4 pt-3"><Button small disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</Button><Button small disabled={res.data?.next_offset == null} onClick={() => setOffset(res.data!.next_offset!)}>Дальше</Button></div>
    </>}
  </section>;
}

function LibraryTrackRow({ t, onPlay }: { t: LibTrackOut; onPlay?: () => void }) {
  const { press, menu, setMenu } = useTrackPress('library:' + t.id);
  const edition = trackEdition(t.title);
  const inner = (
    <>
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
        <Icon name="check" size={20} stroke={2.6} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[15px]">{t.title}</div>
        <div className="truncate text-[13px] text-muted">{[t.artist, t.album].filter(Boolean).join(' · ')}</div>
        {edition && <span className="block text-xs text-dim">{edition}</span>}
      </div>
      <span className="shrink-0 text-xs tabular-nums text-dim">{fmtDuration(t.duration_s)}</span>
    </>
  );
  const rowClass = 'flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pl-4 text-left hover:bg-fg/5';
  const row = onPlay ? (
    <button {...press} type="button" className={rowClass} onClick={onPlay} aria-label={`Слушать «${t.title}»`}>{inner}</button>
  ) : t.album_id ? (
    <Link {...press} to={`/library/album/${t.album_id}`} className={rowClass}>{inner}</Link>
  ) : <div {...press} className={rowClass}>{inner}</div>;
  return (
    <div data-reveal className="track-interactive flex items-center pr-1">
      {row}
      <LikeButton songId={t.nd_song_id} title={t.title} className="w-10" />
      {t.nd_song_id && <TrackMenuButton shortcuts={{ menu, setMenu }}
        extra={t.album_id ? [{ icon: 'disc', label: 'Перейти к альбому', onClick: () => navigate('/library/album/' + t.album_id) }] : undefined}
        track={{ title: t.title, artist: t.artist, nd_song_id: t.nd_song_id,
          ref: 'nd:' + t.nd_song_id, listen: { ref: 'nd:' + t.nd_song_id, title: t.title, artist: t.artist, duration_s: t.duration_s } }} />}
    </div>
  );
}

/** Raw files from the regular sources. */
function ProviderResults({ q }: { q: string }) {
  const res = useAsync<ProviderSearchOut>((s) => api.searchProviders(q, s, 'sources'), [q]);
  return (
    <div className="pb-4">
      <p className="px-4 pt-1 text-xs text-muted">Сырые файлы из hitmoz, hitmos.fm и YouTube. Выберите конкретный файл, если автоматический выбор не подходит; ▷ — послушать его до скачивания.</p>
      <FileResults filterKey={'files-version:' + q} res={res} skeleton={6} empty={<Empty icon="search" title="Файлы не найдены" />} />
    </div>
  );
}

/** Re-uploads by small channels (slower: SoundCloud answers in ~7 s). */
function ReuploadResults({ q }: { q: string }) {
  const res = useAsync<ProviderSearchOut>((s) => api.searchProviders(q, s, 'reuploads'), [q]);
  return (
    <div className="pb-4">
      <p className="px-4 pt-1 text-xs text-muted">
        Перезаливы из YouTube и SoundCloud могут содержать разные версии. «Оригинал» означает ручное подтверждение конкретного файла; непроверенные записи помечены отдельно. Перед скачиванием их можно послушать.
      </p>
      <FileResults filterKey={'reuploads-version:' + q} res={res} skeleton={4} empty={<Empty icon="search" title="Перезаливов не нашлось" />} />
    </div>
  );
}

function FileResults({ res, skeleton, empty, filterKey }: { res: AsyncState<ProviderSearchOut>; skeleton: number; empty: ReactNode; filterKey: string }) {
  const [queued, setQueued] = useState<Record<string, 'busy' | 'done'>>({});
  const [versionFilter,setVersionFilter] = useRouteView<string>(filterKey, 'all');

  const download = async (c: Candidate) => {
    const key = `${c.provider}:${c.provider_id}`;
    setQueued((m) => ({ ...m, [key]: 'busy' }));
    const r = await startDownload({ items: [{ artist: c.artist, title: c.title, explicit: c.explicit ?? null, duration_s: c.duration_s ?? null, candidate: c }] });
    if (r) markQueued(fileRef(c)); // the player shows it too
    setQueued((m) => {
      const next = { ...m };
      if (r) next[key] = 'done';
      else delete next[key];
      return next;
    });
  };

  if (res.loading) return <SkeletonRows n={skeleton} />;
  if (res.error) return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  const data = res.data;
  if (!data) return null;
  return (
    <>
      {data.errors.length > 0 && (
        <div className="px-4 pt-2">
          <SourceProblem detail={data.errors.join('\n')} onRetry={() => { invalidateCache('/api/search'); res.reload(); }} />
        </div>
      )}
      {!data.candidates.length && empty}
      {data.candidates.length>0 && <div className="px-4 py-3"><select className="input max-w-md" aria-label="Версия найденных файлов" value={versionFilter} onChange={(e)=>setVersionFilter(e.target.value)}><option value="all">Все версии</option><option value="original">Подтверждённые оригиналы</option><option value="unknown">Не подтверждены</option><option value="edited">Изменённые</option></select>{versionFilter!=='all' && !data.candidates.some((c)=>(data.versions?.[fileRef(c)]??'unknown')===versionFilter) && <p className="mt-3 text-sm text-muted">Версий с такой отметкой не найдено.</p>}</div>}
      <ul className="divide-y divide-line/60">
        {data.candidates.filter((c)=>versionFilter==='all'||(data.versions?.[fileRef(c)]??'unknown')===versionFilter).map((c) => {
          const key = `${c.provider}:${c.provider_id}`;
          return (
            <li key={key}>
              <p className="px-4 pt-2 text-xs text-muted">{({original:'Оригинал · подтверждено',edited:'Изменённая версия · подтверждено',unknown:'Версия не подтверждена'})[data.versions?.[fileRef(c)]??'unknown']}</p>
              <CandidateRow c={c} queue={data.candidates} action={<FileAction c={c} st={queued[key]} onDownload={() => download(c)} />} />
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** «Скачать этот файл», or «В очереди» once it is queued (here, or from the player while it played). */
function FileAction({ c, st, onDownload }: { c: Candidate; st?: 'busy' | 'done'; onDownload: () => void }) {
  const dl = useListen((s) => s.downloads.get(fileRef(c)));
  if (st === 'done' || dl)
    return (
      <span className="inline-flex items-center gap-1 text-sm text-accent">
        <Icon name="check" size={16} /> {dl === 'done' ? 'В библиотеке' : 'В очереди'}
      </span>
    );
  return (
    <Button small icon="download" busy={st === 'busy'} onClick={onDownload}>
      Скачать этот файл
    </Button>
  );
}
