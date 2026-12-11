import { useEffect, useState } from 'react';
import { api, request } from '../api/client';
import type { PlaylistOut } from '../api/types';
import { playAll } from '../components/catalog';
import { Icon } from '../components/Icon';
import { Button, Cover, ErrorState, IconButton, SkeletonRows } from '../components/ui';
import { community, type Snapshot } from '../lib/community';
import { fmtDuration, fmtWhen, tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { listen, resumeRemote, toggle, useListen, type ListenTrack } from '../lib/listen';
import { enc, Link } from '../lib/router';
import { useSession } from '../lib/session';
import { clientStorage } from '../lib/storage';
import { attempt, toast } from '../lib/ui';

type PinState = { ids: string[]; initialized: boolean };
const pinUrl = '/api/experience/profile/pins';
type RecentTrack = ListenTrack & { id: number; played_at: string };
const cover = (id: string, size: number) => `/api/nd/cover/${enc(id)}?size=${size}`;

export function ProfilePage() {
  const { me } = useSession();
  return <Profile key={me.id} accountId={me.id} username={me.username} />;
}

function Profile({ accountId, username }: { accountId: number; username: string }) {
  const pinKey = `qqmusic-profile-pins:${accountId}`;
  const [pinBusy, setPinBusy] = useState(false);
  const pinState = useAsync(async (signal) => {
    const saved = await request<PinState>('GET', pinUrl, { signal });
    if (saved.initialized) return saved;
    let legacy: unknown;
    try { legacy = JSON.parse(clientStorage.getItem(pinKey) ?? '[]'); } catch { return saved; }
    const initial = Array.isArray(legacy) ? legacy.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, 200) : [];
    return initial.length ? request<PinState>('PUT', pinUrl, { signal, json: { initial } }) : saved;
  }, [pinKey]);
  const { reload: reloadPins } = pinState;
  useEffect(() => {
    const refresh = () => reloadPins(true);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [reloadPins]);
  const pins = pinState.data?.ids ?? [];
  const playlists = useAsync(api.playlists, []);
  const recent = useAsync((signal) => request<RecentTrack[]>('GET', '/api/plays/recent', { signal }), []);
  const sessions = useAsync((signal) => community<Snapshot[]>('/resume', signal), []);
  const current = useListen((s) => s.track);
  const phase = useListen((s) => s.phase);
  const position = useListen((s) => Math.floor(s.position));
  const resume = sessions.data?.find((session) => session.queue[session.index]);
  const resumeTrack = current ?? (resume && resume.queue[resume.index]);
  const resumeCover = current?.cover_small_url ?? current?.cover_url
    ?? (resumeTrack?.ref.startsWith('nd:') ? cover(`mf-${resumeTrack.ref.slice(3)}`, 160) : null);
  const playing = !!current && phase === 'playing';
  const sorted = [...(playlists.data ?? [])].sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)));
  const covers = [...new Set([
    ...sorted.flatMap((p) => p.cover_art ? [cover(p.cover_art, 300)] : []),
    ...(recent.data ?? []).flatMap((t) => t.cover_url ? [t.cover_url] : []),
  ])].slice(0, 6);

  const pin = async (id: string) => {
    setPinBusy(true);
    try {
      const result = await attempt(() => request<PinState>('PUT', pinUrl, { json: { playlist_id: id, pinned: !pins.includes(id) } }));
      if (result) {
        pinState.setData(result);
        reloadPins(true);
      }
    } finally { setPinBusy(false); }
  };

  return (
    <div className="qq-profile mx-auto max-w-[1080px] px-4 pb-10 sm:px-6">
      <header className="qq-profile-hero">
        <div className="qq-profile-art" aria-hidden="true">
          {Array.from({ length: 6 }, (_, index) => (
            <div className="qq-profile-art-tile" key={index}>
              {covers[index] && <Cover src={covers[index]} className="h-full w-full !rounded-none" />}
            </div>
          ))}
        </div>
        <div className="qq-profile-shade" />
          <div className="relative flex min-w-0 items-center gap-3 sm:gap-5">
            <span className="qq-profile-avatar">{username.slice(0, 1)}</span>
            <div className="min-w-0">
              <p className="mb-1 text-sm font-medium text-[#ffd5b5]">Мой профиль</p>
              <h1 className="break-words [overflow-wrap:anywhere] text-[clamp(1.65rem,5vw,3.8rem)] font-bold leading-[1.05] tracking-tight">{username}</h1>
              <Link to="/more" className="qq-profile-settings">Настройки <Icon name="chevron" size={14} /></Link>
            </div>
          </div>
      </header>

      <section data-reveal aria-labelledby="profile-resume-title" className="qq-profile-resume">
        <Cover src={resumeCover} size={48} />
        <div className="min-w-0 flex-1">
          <h2 id="profile-resume-title" className="text-sm font-semibold">Продолжить слушать</h2>
          {resumeTrack ? <>
            <p className="mt-1 truncate text-sm font-medium">{resumeTrack.title}</p>
            {resumeTrack.artist && <p className="truncate text-xs text-muted">{resumeTrack.artist}</p>}
            <p className="mt-1 truncate text-xs text-muted">
              {current ? 'Это устройство' : (resume?.label || 'Другое устройство')} · {fmtDuration(current ? position : resume?.position) || '0:00'}
            </p>
          </> : <p className="mt-1 text-xs text-muted">{sessions.loading ? 'Загружаем очередь…' : sessions.error ? 'Очередь сейчас недоступна' : 'Здесь появится последний трек'}</p>}
        </div>
        {resumeTrack ? (
          <IconButton icon={playing ? 'pause' : 'play'} label={playing ? 'Пауза' : 'Продолжить слушать'} className="qq-profile-play"
            onClick={() => current ? toggle() : resume && resumeRemote(resume.queue, resume.index, resume.position)} />
        ) : !sessions.loading && (
          sessions.error ? <Button small onClick={() => sessions.reload()}>Повторить</Button> :
            <Link to="/search" className="qq-profile-link">Поиск <Icon name="chevron" size={15} /></Link>
        )}
      </section>

      <section aria-labelledby="profile-playlists-title" className="mt-8 min-w-0">
        <div data-reveal className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="profile-playlists-title" className="text-xl font-bold tracking-tight sm:text-2xl">Мои плейлисты</h2>
          <Link to="/playlists" className="qq-profile-link">Все плейлисты <Icon name="chevron" size={15} /></Link>
        </div>
        {pinState.error && <ErrorState text="Не удалось загрузить закрепления" onRetry={() => reloadPins()} />}
        {playlists.loading ? <SkeletonRows n={2} /> : playlists.error ? <ErrorState text={playlists.error} onRetry={() => playlists.reload()} /> :
          sorted.length ? <ul className="qq-profile-shelf">
            {sorted.map((p) => <PlaylistCard key={p.id} playlist={p} pinned={pins.includes(p.id)} pinDisabled={pinBusy || !pinState.data} onPin={() => void pin(p.id)} />)}
          </ul> : <div className="qq-profile-empty"><p>У вас пока нет плейлистов.</p><Link className="qq-profile-link" to="/playlists">Создать плейлист <Icon name="chevron" size={15} /></Link></div>}
      </section>

      <section aria-labelledby="profile-recent-title" className="mt-8">
        <div data-reveal className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="profile-recent-title" className="text-xl font-bold tracking-tight sm:text-2xl">Недавно слушали</h2>
          <Link to="/recap" className="qq-profile-link">Итоги месяца <Icon name="chevron" size={15} /></Link>
        </div>
        {recent.loading ? <SkeletonRows n={3} /> : recent.error ? <ErrorState text={recent.error} onRetry={() => recent.reload()} /> :
          recent.data?.length ? <ul className="overflow-hidden rounded-2xl border border-line bg-surface">
            {recent.data.map((track) => (
              <li data-reveal key={track.id} className="border-b border-line/60 last:border-0">
                <button type="button" className="qq-profile-recent-row" aria-label={`Слушать «${track.title}»`} onClick={() => listen(track, undefined, 'profile')}>
                  <Cover src={track.cover_url} size={42} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">{track.title}</span>
                    <span className="block truncate text-xs text-muted">{track.artist}</span>
                  </span>
                  <time className="text-right text-xs text-muted" dateTime={track.played_at}>{fmtWhen(track.played_at)}</time>
                  <Icon name="play" size={17} className="shrink-0 text-accent" />
                </button>
              </li>
            ))}
          </ul> : <div className="qq-profile-empty">Треки появятся здесь после прослушивания.</div>}
      </section>
    </div>
  );
}

function PlaylistCard({ playlist, pinned, pinDisabled, onPin }: { playlist: PlaylistOut; pinned: boolean; pinDisabled: boolean; onPin: () => void }) {
  const [busy, setBusy] = useState(false);
  const play = async () => {
    setBusy(true);
    try {
      const data = await attempt(() => api.playlist(playlist.id));
      if (data?.tracks.length) playAll(data.tracks, { shuffle: false, context: `playlist:${playlist.id}` });
      else if (data) toast('Этот плейлист пока пуст', 'error');
    } finally { setBusy(false); }
  };
  return (
    <li data-reveal className="qq-profile-record min-w-0">
      <div className="qq-profile-record-art">
        <Link to={`/playlist/${enc(playlist.id)}`} aria-label={playlist.name} className="block h-full">
          <Cover src={playlist.cover_art ? cover(playlist.cover_art, 400) : null} icon="disc" className="h-full w-full !rounded-none" />
        </Link>
        <IconButton icon="star" label={pinned ? `Открепить «${playlist.name}»` : `Закрепить «${playlist.name}»`}
          aria-pressed={pinned} disabled={pinDisabled} className="qq-profile-pin" onClick={onPin} />
        <IconButton icon="play" label={`Слушать «${playlist.name}»`} busy={busy} disabled={!playlist.song_count}
          className="qq-profile-record-play qq-profile-play" onClick={() => void play()} />
      </div>
      <div className="min-w-0 px-3 py-3">
        <Link to={`/playlist/${enc(playlist.id)}`} className="block truncate text-sm font-semibold hover:text-accent" title={playlist.name}>{playlist.name}</Link>
        <p className="mt-1 text-xs text-muted">{tracksWord(playlist.song_count)}</p>
      </div>
    </li>
  );
}
