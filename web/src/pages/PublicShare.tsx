import { useEffect, useRef, useState } from 'react';
import type { MeOut } from '../api/types';
import { DesktopShell } from '../components/DesktopShell';
import { Icon } from '../components/Icon';
import { MiniPlayer, PlayerSpacer } from '../components/MiniPlayer';
import { TabBar } from '../components/TabBar';
import { WaveHero } from '../components/WaveHero';
import { useDesktop } from '../lib/desktop';
import { LoginPage } from './Login';
import { ApiError, request } from '../api/client';
import { Button, Empty, ErrorState, Loading, Sheet } from '../components/ui';
import { useAsync } from '../lib/hooks';
import { getListenState, listenAll, startSharedListening, toggle, useListen, type ListenTrack } from '../lib/listen';

interface SharedTrack {
  uid: string;
  title: string;
  artist: string;
  duration_s: number | null;
  available: boolean;
  stream_url: string;
  cover_url?: string | null;
  preview?: boolean;
  catalog_ref?: string;
}

export function linkedTrack(query: URLSearchParams): ListenTrack | null {
  const ref = query.get('track') ?? '';
  if (!/^(nd|dz|hm):[A-Za-z0-9_.-]{1,160}$/.test(ref)) return null;
  const duration = Number(query.get('duration'));
  return {
    ref,
    title: query.get('title')?.trim().slice(0, 512) || 'Трек',
    artist: query.get('artist')?.trim().slice(0, 512) || '',
    nd_song_id: ref.startsWith('nd:') ? ref.slice(3) : undefined,
    duration_s: duration > 0 && duration <= 86400 ? duration : undefined,
  };
}

export function SharedPlayback({ token, onSignIn }: { token: string; onSignIn?: () => void }) {
  const failure = useRef<string | undefined>(undefined);
  const started = useRef(false);
  const res = useAsync(async signal => {
    failure.current = undefined;
    try {
      return await request<{ tracks: SharedTrack[] }>('GET', '/api/public/' + token, { signal });
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError) failure.current = error.code ?? (error.status === 403 ? 'share_members' : undefined);
      throw error;
    }
  }, [token]);
  useEffect(() => {
    if (started.current || !res.data) return;
    const queue = res.data.tracks.flatMap((track, i): ListenTrack[] => {
      const expected = '/api/public/' + token + '/audio/' + encodeURIComponent(track.uid);
      return track.available && track.stream_url === expected ? [{
        ref: 'shared:' + i + ':' + track.uid,
        title: track.title, artist: track.artist, duration_s: track.duration_s, public_stream: expected,
        cover_url: track.cover_url === '/api/public/' + token + '/cover' ? track.cover_url : undefined,
        public_preview: track.preview === true,
      }] : [];
    });
    if (!queue.length) return;
    started.current = true;
    const active = getListenState().track?.public_stream;
    if (!active || !queue.some(track => track.public_stream === active)) startSharedListening(queue);
  }, [res.data, token]);

  if (res.loading) return <Loading />;
  if (res.error) {
    const ended = { share_expired: 'Срок действия ссылки истёк', share_revoked: 'Ссылка отозвана',
      share_missing: 'Ссылка не найдена' };
    const reason = failure.current;
    if (reason && Object.prototype.hasOwnProperty.call(ended, reason)) return <Empty icon="link"
      title={ended[reason as keyof typeof ended]} text="Попросите отправителя поделиться новой ссылкой." />;
    if (reason === 'share_preview_unavailable') return <Empty icon="note" title="Превью трека недоступно"
      text="Попробуйте ещё раз позже." />;
    if (reason === 'share_members') return <Empty icon="lock" title="Ссылка для участников плейлиста"
      text={onSignIn ? 'Войдите в аккаунт, которому открыт доступ.' : 'Текущему аккаунту не открыт доступ к плейлисту.'}>
      {onSignIn && <Button onClick={onSignIn}>Войти в аккаунт</Button>}
    </Empty>;
    return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  }
  if (res.data && !res.data.tracks.some(track => track.available)) {
    return <p role="status" className="px-4 py-4 text-sm text-muted">Файлы по этой ссылке недоступны</p>;
  }
  const preview = res.data?.tracks[0];
  if (!onSignIn && preview?.preview && preview.catalog_ref && /^dz:[0-9]{1,20}$/.test(preview.catalog_ref)) {
    const ref = preview.catalog_ref;
    return <div className="px-4 pt-3">
      <Button small icon="play" onClick={() => listenAll([{ ref, title: preview.title, artist: preview.artist }], { shuffle: false })}>
        Слушать полную версию
      </Button>
    </div>;
  }
  return null;
}


export function GuestShareHome({ token, linked, onLogin }: {
  token?: string; linked: ListenTrack | null; onLogin: (me: MeOut) => void;
}) {
  const desktop = useDesktop();
  const [auth, setAuth] = useState<'login' | 'register'>();
  const prompted = useRef(false);
  const track = useListen(state =>
    token && state.track?.public_stream?.startsWith('/api/public/' + token + '/audio/') ? state.track : null);
  const phase = useListen(state => state.phase);
  const running = !!track && phase === 'playing';
  const restricted = () => setAuth('login');

  useEffect(() => {
    if (!track || phase !== 'ended' || prompted.current) return;
    prompted.current = true;
    setAuth(value => value ?? 'login');
  }, [track, phase]);

  const actions = <div className="flex shrink-0 items-center gap-1">
    <Button small variant="ghost" onClick={restricted}>Войти</Button>
    <Button small variant="primary" onClick={() => setAuth('register')}>Регистрация</Button>
  </div>;
  const main = <main id="desktop-main" tabIndex={-1}
    className="home-page mx-auto min-h-dvh max-w-[1180px] pb-[calc(var(--tabbar-h)+20px+env(safe-area-inset-bottom))]">
    {!desktop && <header className="pt-safe flex items-center justify-between gap-2 px-4 pb-2">
      <img src="/icons/icon.svg" width={34} height={34} alt="QQMusic" className="rounded-lg" />
      {actions}
    </header>}
    <div className="home-stage">
      <h1 className="sr-only">Главная</h1>
      <WaveHero guest={{
        label: running ? 'Пауза' : token ? 'Слушать трек' : 'Войти и слушать',
        status: track ? [track.title, track.artist, track.public_preview ? 'Превью · 30 сек' : null].filter(Boolean).join(' · ')
          : linked ? [linked.title, linked.artist].filter(Boolean).join(' · ') : 'Трек по ссылке',
        running,
        disabled: !!token && (!track || phase === 'loading' || phase === 'resolving'),
        onPlay: track ? toggle : restricted,
      }} />
    </div>
    {token && <SharedPlayback token={token} onSignIn={restricted} />}
    <div className="mx-auto flex max-w-xl flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 py-3 text-center">
      <button type="button" onClick={restricted} className="inline-flex min-h-11 items-center gap-2 text-sm text-accent">
        <Icon name="wave" size={18} /> Включить мою волну
      </button>
      <p className="text-sm text-muted">Войдите или зарегистрируйтесь, чтобы слушать другую музыку.</p>
    </div>
    <PlayerSpacer />
  </main>;

  return <>
    {desktop ? <DesktopShell active="home" onRestricted={restricted} guestActions={actions}>{main}</DesktopShell> : main}
    {track && <MiniPlayer guest />}
    {!desktop && <TabBar active="home" last={{}} onRestricted={restricted} />}
    <Sheet open={!!auth} title={auth === 'register' ? 'Регистрация' : 'Вход в QQMusic'} onClose={() => setAuth(undefined)}>
      {auth && <LoginPage key={auth} inSheet register={auth === 'register'} onLogin={onLogin} />}
    </Sheet>
  </>;
}
