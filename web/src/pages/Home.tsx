import { api, request } from '../api/client';
import { HomeMix } from '../components/HomeMix';
import { Icon, type IconName } from '../components/Icon';
import { DeviceButton } from '../components/PlayerTools';
import { Cover, ErrorState, SectionTitle, SkeletonRows } from '../components/ui';
import { WaveHero } from '../components/WaveHero';
import { community, type PublishedPlaylists } from '../lib/community';
import { useHubEvent } from '../lib/events';
import { useListen } from '../lib/listen';
import { tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { enc, Link } from '../lib/router';
import { useSession } from '../lib/session';
import { AlbumRow, ArtistRow } from './MediaLibrary';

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
  const pinned = pinIds.flatMap(id => playlists.data?.find(p => p.id === id) ?? []);
  const d = library.data;
  const home = personal.data;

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
        <nav className="flex items-center justify-center gap-2 px-4 pb-2 sm:hidden" aria-label="Быстрый доступ">
          <Shortcut to="/liked" icon="heart" title="Понравившиеся" />
          {hasTrack
            ? <Shortcut to="/player?panel=queue" icon="queue" title="Очередь" />
            : <Shortcut to="/playlists" icon="playlist" title="Плейлисты" />}
        </nav>
      </div>

      <section className="pt-4" aria-labelledby="home-quick-title">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-2">
          <h2 id="home-quick-title" className="text-lg font-semibold">Быстрый доступ</h2>
          <Link to="/import" className="text-sm text-muted hover:text-fg">Перенести музыку</Link>
        </div>
        <div className="home-shortcuts home-quick-grid grid grid-cols-2 gap-2 px-4">
          <span className="hidden sm:block"><Shortcut to="/liked" icon="heart" title="Понравившиеся" /></span>
          <span className={hasTrack ? '' : 'hidden sm:block'}><Shortcut to="/playlists" icon="playlist" title="Плейлисты" /></span>
          <Shortcut to="/profile" icon="user" title="Мой профиль" />
          {pinned.map(p => <Shortcut key={p.id} to={`/playlist/${enc(p.id)}`} icon="playlist"
            title={p.name} cover={p.cover_art ? `/api/nd/cover/${enc(p.cover_art)}?size=160` : null} />)}
        </div>
        {playlists.error && hasPins && <div className="px-4 pt-2"><ErrorState text="Закрепления пока недоступны" onRetry={() => playlists.reload()} /></div>}
      </section>

      {library.loading && !d ? <div className="px-4 py-4"><SkeletonRows n={2} /></div> :
        library.error && !d ? <div className="px-4 pt-4"><ErrorState text={library.error} onRetry={() => library.reload()} /></div> : d && (
          <div className="space-y-2 pt-3">
            <AlbumRow title="Недавно слушали" albums={d.recent} rowKey="home:recent" />
            <AlbumRow title="Новое в библиотеке" albums={d.newest} rowKey="home:newest" more="/lib/albums" />
            {!d.newest.length && !d.recent.length && (
              <p className="mx-4 py-2 text-sm text-muted">
                Библиотека пока пуста. <Link to="/search" className="text-accent underline">Найти музыку</Link>
              </p>
            )}
          </div>
        )}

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

function Shortcut({ to, title, icon, cover, sub }: { to: string; title: string; icon: IconName; cover?: string | null; sub?: string }) {
  return (
    <Link to={to} data-reveal className="flex min-h-14 min-w-0 items-center gap-2 rounded-lg px-2 py-2 hover:bg-white/[.06] max-[359px]:px-1.5">
      {cover ? <Cover src={cover} icon={icon} size={36} className="!rounded-lg" /> :
        <span className="home-shortcut-icon grid h-9 w-9 shrink-0 place-items-center rounded-lg max-[359px]:h-8 max-[359px]:w-8"><Icon name={icon} size={18} /></span>}
      <span className="min-w-0"><span className="line-clamp-2 break-words text-[13px] font-semibold max-[359px]:text-xs leading-tight" title={title}>{title}</span>
        {sub && <span className="block text-xs text-muted">{sub}</span>}
      </span>
    </Link>
  );
}

function greeting(): string {
  const hour = new Date().getHours();
  return hour < 5 ? 'Доброй ночи' : hour < 12 ? 'Доброе утро' : hour < 18 ? 'Добрый день' : 'Добрый вечер';
}
