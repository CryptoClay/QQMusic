import { api, request } from '../api/client';
import { CollectionStrip } from '../components/CollectionStrip';
import { openedCollections, type OpenedCollection } from '../lib/collectionHistory';
import { playlistArtwork } from './Playlists';
import { HomeMix } from '../components/HomeMix';
import { Icon, type IconName } from '../components/Icon';
import { DeviceButton } from '../components/PlayerTools';
import { ErrorState, SectionTitle } from '../components/ui';
import { WaveHero } from '../components/WaveHero';
import { community, type PublishedPlaylists } from '../lib/community';
import { useHubEvent } from '../lib/events';
import { useListen } from '../lib/listen';
import { tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { enc, Link } from '../lib/router';
import { useSession } from '../lib/session';
import { ArtistRow } from './MediaLibrary';

interface PersonalHome {
  pinned_playlist_ids?: string[];
  playlists: { id: number; name: string; count: number }[];
  requests_pending: number;
}

export function HomePage() {
  const { me } = useSession();
  const hasTrack = useListen(state => !!state.track);
  const library = useAsync(api.ndHome, []);
  const personal = useAsync((signal) => request<PersonalHome>('GET', '/api/experience/home', { signal }), []);
  const published = useAsync(signal => community<PublishedPlaylists>('/published-playlists?limit=4', signal), []);
  const pinIds = personal.data?.pinned_playlist_ids ?? [];
  const hasPins = pinIds.length > 0;
  const playlists = useAsync(api.playlists, [], hasPins);
  const { reload } = personal;
  useHubEvent('library', () => { library.reload(true); if (hasPins) playlists.reload(true); });
  useHubEvent('community', () => reload(true));
  const d = library.data;
  const home = personal.data;
  const recent = openedCollections(me.id);
  const recentIds = new Set(recent.map(item => item.to));
  const pinned = pinIds.flatMap(id => {
    const playlist = playlists.data?.find(p => p.id === id);
    const to = '/playlist/' + enc(id);
    return !playlist || recentIds.has(to) ? [] : [{
      to, title: playlist.name, cover: playlistArtwork(playlist), kind: 'playlist' as const,
      subtitle: tracksWord(playlist.song_count),
    }];
  });
  const listening: OpenedCollection[] = (d?.recent ?? []).flatMap(album => {
    const to = '/lib/album/' + enc(album.id);
    return recentIds.has(to) ? [] : [{ to, title: album.title, cover: album.cover_url, subtitle: album.artist, kind: 'album' }];
  });

  return (
    <div className="home-page mx-auto max-w-[1180px] pb-8">
      <div className="home-stage">
        <header className="pt-safe flex min-w-0 items-center justify-between gap-3 px-4 pb-3 pt-4 sm:px-6 sm:pt-6">
          <div className="min-w-0">
            <p className="truncate text-sm text-muted">{greeting()}, {me.username}</p>
            <h1 className="mt-1 text-lg font-semibold tracking-tight">Для тебя</h1>
          </div>
          <DeviceButton />
        </header>
        <WaveHero />
      </div>
      <nav className="home-actions px-4" aria-label="Быстрый доступ">
        <Shortcut to="/liked" icon="heart" title="Понравившиеся" />
        <Shortcut to="/playlists" icon="playlist" title="Плейлисты" />
        {hasTrack && <Shortcut to="/player?panel=queue" icon="queue" title="Очередь" />}
        <Link to="/import" className="inline-flex min-h-11 items-center text-sm text-muted hover:text-fg">Перенести музыку</Link>
      </nav>

      <CollectionStrip title="Недавно открывали" items={recent.slice(0, 8)} rowKey={'home:opened:' + me.id} />
      <CollectionStrip title="Закреплённые" items={pinned} rowKey={'home:pinned:' + me.id} />
      {!recent.length && <CollectionStrip title="Недавно слушали" items={listening.slice(0, 8)} rowKey={'home:listened:' + me.id} />}
      {library.error && !d && <div className="px-4 pt-3"><ErrorState text={library.error} onRetry={() => library.reload()} /></div>}

      <section className="pt-4" aria-labelledby="home-discover-title">
        <h2 id="home-discover-title" className="px-4 pb-2 text-lg font-semibold">Открытия</h2>
        <div className="px-4" data-reveal><HomeMix /></div>
        {!!published.data?.items.length && <section>
          <SectionTitle right={<Link to="/published-playlists" className="text-sm text-muted">Все</Link>}>
            Свежие подборки
          </SectionTitle>
          <ul className="divide-y divide-line px-4 sm:grid sm:grid-cols-2 sm:gap-x-6 sm:divide-y-0">
            {published.data.items.map(playlist => <li key={playlist.id} className="min-w-0">
              <Link to={'/community-playlist/' + playlist.id} className="block rounded-lg px-2 py-3 hover:bg-hover">
                <p className="truncate font-semibold">{playlist.name}</p>
                <p className="truncate text-sm text-muted">{playlist.description || tracksWord(playlist.track_count)}</p>
              </Link>
            </li>)}
          </ul>
        </section>}
        {!!d?.radio.length && <section className="pt-2" aria-label="Радиостанции">
          <SectionTitle right={<Link to="/artists" className="text-sm text-muted hover:text-fg">Все</Link>}>Радиостанции</SectionTitle>
          <ArtistRow artists={d.radio} rowKey="home:radio" radio />
        </section>}
      </section>

      {!!home?.playlists.length && <section className="pt-3" aria-label="Совместные плейлисты">
        <SectionTitle right={<Link to="/community-playlists" className="text-sm text-muted">Все</Link>}>Слушаете вместе</SectionTitle>
        <div className="home-quick-grid grid grid-cols-2 gap-2 px-4">
          {home.playlists.map(p => <Shortcut key={p.id} to={`/community-playlist/${p.id}`} title={p.name} icon="playlist" sub={tracksWord(p.count)} />)}
        </div>
      </section>}
      {!!home?.requests_pending && <p className="px-4 pt-4 text-sm text-muted">
        <Link to="/requests" className="underline">Ваши заявки в работе: {home.requests_pending}</Link>
      </p>}
    </div>
  );
}

function Shortcut({ to, title, icon, sub }: { to: string; title: string; icon: IconName; sub?: string }) {
  return (
    <Link to={to} className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-lg py-1 text-sm font-medium hover:text-accent">
      <Icon name={icon} size={17} className="shrink-0 text-accent" />
      <span className="min-w-0">
        <span className="block truncate">{title}</span>
        {sub && <span className="block text-xs text-muted">{sub}</span>}
      </span>
    </Link>
  );
}

function greeting(): string {
  const hour = new Date().getHours();
  return hour < 5 ? 'Доброй ночи' : hour < 12 ? 'Доброе утро' : hour < 18 ? 'Добрый день' : 'Добрый вечер';
}
