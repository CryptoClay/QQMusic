import { useEffect } from 'react';
import { api, request } from '../api/client';
import { HomeMix } from '../components/HomeMix';
import { Icon, type IconName } from '../components/Icon';
import { DeviceButton } from '../components/PlayerTools';
import { Button, Cover, ErrorState, SectionTitle, SkeletonRows } from '../components/ui';
import { WaveHero } from '../components/WaveHero';
import type { Snapshot } from '../lib/community';
import { useHubEvent } from '../lib/events';
import { fmtDuration, tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { resumeRemote, playListening, useListen } from '../lib/listen';
import { enc, Link, navigate } from '../lib/router';
import { useSession } from '../lib/session';
import { AlbumRow, ArtistRow } from './MediaLibrary';

interface PersonalHome {
  resume: Snapshot | null;
  pinned_playlist_ids?: string[];
  playlists: { id: number; name: string; count: number }[];
  requests_pending: number;
}

export function HomePage() {
  const { me } = useSession();
  const library = useAsync(api.ndHome, []);
  const personal = useAsync((signal) => request<PersonalHome>('GET', '/api/experience/home', { signal }), []);
  const pinIds = personal.data?.pinned_playlist_ids ?? [];
  const hasPins = pinIds.length > 0;
  const playlists = useAsync(api.playlists, [], hasPins);
  const { reload } = personal;
  useHubEvent('library', () => { library.reload(true); if (hasPins) playlists.reload(true); });
  useHubEvent('community', () => reload(true));
  useEffect(() => {
    const wake = () => reload(true);
    window.addEventListener('focus', wake);
    return () => window.removeEventListener('focus', wake);
  }, [reload]);
  const pinned = pinIds.flatMap(id => playlists.data?.find(p => p.id === id) ?? []);
  const d = library.data;
  const home = personal.data;

  return (
    <div className="home-page mx-auto max-w-[1180px] pb-8">
      <header className="pt-safe flex min-w-0 items-center justify-between gap-3 px-4 pb-4 pt-4 sm:pb-6 sm:pt-6">
        <div className="min-w-0">
          <p className="truncate text-sm text-muted">{greeting()}, {me.username}</p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight sm:text-4xl">Для тебя</h1>
        </div>
        <DeviceButton />
      </header>
      <div className="home-launch-grid grid gap-3 px-4" data-reveal>
        <WaveHero />
        <ContinueCard resume={home?.resume} loading={personal.loading} failed={!!personal.error} onRetry={() => reload()} />
      </div>

      <section className="pt-4" aria-labelledby="home-quick-title">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-2">
          <h2 id="home-quick-title" className="text-lg font-semibold">Быстрый доступ</h2>
          <Link to="/profile" className="text-sm text-muted hover:text-fg">Мой профиль</Link>
        </div>
        <div className="home-quick-grid grid grid-cols-2 gap-2 px-4">
          <Shortcut to="/liked" icon="heart" title="Понравившиеся" />
          <Shortcut to="/playlists" icon="playlist" title="Плейлисты" />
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

function ContinueCard({ resume, loading, failed, onRetry }: {
  resume?: Snapshot | null; loading: boolean; failed: boolean; onRetry: () => void;
}) {
  const local = useListen(s => s.track);
  const phase = useListen(s => s.phase);
  const position = useListen(s => Math.floor(s.position));
  const track = local ?? resume?.queue[resume.index];
  if (!track) return (
    <section className="home-continue flex flex-col justify-center gap-2 rounded-3xl p-4 sm:p-6" aria-label="Начать слушать">
      <h2 className="text-xl font-bold tracking-tight sm:text-2xl">С чего начнём?</h2>
      {loading ? <p className="text-sm text-muted" role="status">Загружаем вашу очередь…</p> :
        failed ? <Button small variant="ghost" className="self-start" onClick={onRetry}>Обновить очередь</Button> :
          <Link to="/import" className="home-action inline-flex min-h-11 items-center gap-2 self-start rounded-full px-4 text-sm font-semibold">
            <Icon name="transfer" size={17} /> Перенести музыку
          </Link>}
    </section>
  );
  const cover = local?.cover_small_url || local?.cover_url ||
    (track.ref.startsWith('nd:') ? `/api/nd/cover/${enc(`mf-${track.ref.slice(3)}`)}?size=160` : null);
  const label = local && phase === 'playing' ? 'Открыть плеер' : 'Продолжить';
  return (
    <section className="home-continue flex flex-col justify-center gap-3 rounded-3xl p-4 sm:p-6" aria-label="Продолжить прослушивание">
      <div className="flex min-w-0 items-center gap-3">
        <Cover src={cover} fallbacks={[local?.cover_url]} eager size={60} className="!rounded-xl" />
        <div className="min-w-0">
          <h2 className="text-xs font-semibold text-[#f3aeba]">Продолжить</h2>
          <p className="truncate text-lg font-bold leading-tight sm:text-xl" title={track.title}>{track.title}</p>
          <p className="truncate text-sm text-muted">{[track.artist, fmtDuration(local ? position : resume?.position) || '0:00'].filter(Boolean).join(' · ')}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button icon="play" className="home-action" onClick={() => {
          if (!local && resume) resumeRemote(resume.queue, resume.index, resume.position);
          else if (local && phase !== 'playing' && phase !== 'resolving' && phase !== 'loading') playListening();
          navigate('/player');
        }}>{label}</Button>
        <Link to="/resume" className="inline-flex min-h-11 items-center gap-1.5 rounded-full px-2 text-sm text-muted hover:text-fg">
          <Icon name="devices" size={17} /><span>{local ? 'Устройства' : resume?.label || 'Устройства'}</span>
        </Link>
      </div>
    </section>
  );
}

function Shortcut({ to, title, icon, cover, sub }: { to: string; title: string; icon: IconName; cover?: string | null; sub?: string }) {
  return (
    <Link to={to} data-reveal className="home-shortcut flex min-h-14 min-w-0 items-center gap-2 rounded-xl bg-white/[.04] px-2 py-2 hover:bg-white/[.08]">
      {cover ? <Cover src={cover} icon={icon} size={36} className="!rounded-lg" /> :
        <span className="home-shortcut-icon grid h-9 w-9 shrink-0 place-items-center rounded-lg"><Icon name={icon} size={18} /></span>}
      <span className="min-w-0"><span className="line-clamp-2 break-words text-sm font-semibold leading-tight" title={title}>{title}</span>
        {sub && <span className="block text-xs text-muted">{sub}</span>}
      </span>
    </Link>
  );
}

function greeting(): string {
  const hour = new Date().getHours();
  return hour < 5 ? 'Доброй ночи' : hour < 12 ? 'Доброе утро' : hour < 18 ? 'Добрый день' : 'Добрый вечер';
}
