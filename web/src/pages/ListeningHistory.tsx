import { useState } from 'react';
import { request, withQuery } from '../api/client';
import { Button, Cover, Empty, ErrorState, PageHeader, SkeletonRows } from '../components/ui';
import { parseTime } from '../lib/format';
import { useAsync, useDebounced } from '../lib/hooks';
import { listen, type ListenTrack } from '../lib/listen';
import { attempt } from '../lib/ui';

type PlayedTrack = ListenTrack & { id: number; played_at: string };
type HistoryPage = { tracks: PlayedTrack[]; next: number | null };
const dayFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });

export function ListeningHistory() {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 250);
  return <div className="mx-auto max-w-3xl">
    <PageHeader title="История прослушивания" back="/profile" />
    <div className="px-4 pb-2">
      <input type="search" className="input max-w-sm" aria-label="Поиск по истории"
        placeholder="Трек или исполнитель" value={query} maxLength={160} onChange={event => setQuery(event.target.value)} />
    </div>
    <HistoryList key={q} query={q} />
  </div>;
}

function HistoryList({ query }: { query: string }) {
  const fetchPage = (before?: number, signal?: AbortSignal) =>
    request<HistoryPage>('GET', withQuery('/api/plays/history', { q: query, before }), { signal });
  const first = useAsync(signal => fetchPage(undefined, signal), []);
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  if (first.loading) return <SkeletonRows />;
  if (first.error) return <ErrorState text={first.error} onRetry={() => first.reload()} />;
  if (!first.data?.tracks.length) return <Empty icon="note" title={query ? 'Совпадений нет' : 'История пока пуста'} />;
  const next = pages.length ? pages[pages.length - 1].next : first.data.next;
  const tracks = [...first.data.tracks, ...pages.flatMap(page => page.tracks)];
  const days = new Map<string, PlayedTrack[]>();
  for (const track of tracks) {
    const day = dayFormat.format(parseTime(track.played_at));
    const rows = days.get(day);
    if (rows) rows.push(track);
    else days.set(day, [track]);
  }
  const more = async () => {
    if (next === null || busy) return;
    setBusy(true);
    const result = await attempt(() => fetchPage(next));
    if (result) setPages(pages => [...pages, result]);
    setLoadError(!result);
    setBusy(false);
  };
  return <div className="space-y-4 px-4 pb-4">
    {[...days].map(([day, rows]) => <section key={day} aria-label={day}>
      <h2 className="px-2 py-2 text-sm font-semibold capitalize text-muted">{day}</h2>
      <ul>{rows.map(track => <li key={track.id}>
        <button type="button" className="flex min-h-14 w-full items-center gap-3 rounded-xl px-2 py-1 text-left hover:bg-fg/5"
          aria-label={'Слушать «' + track.title + '»'} onClick={() => listen(track, undefined, 'history')}>
          <Cover src={track.cover_url} size={42} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{track.title}</span>
            <span className="block truncate text-xs text-muted">{track.artist}</span>
          </span>
          <time className="text-xs text-muted" dateTime={track.played_at}>{timeFormat.format(parseTime(track.played_at))}</time>
        </button>
      </li>)}</ul>
    </section>)}
    {next !== null && <Button small busy={busy} onClick={() => void more()}>{loadError ? 'Повторить' : 'Показать ещё'}</Button>}
  </div>;
}
