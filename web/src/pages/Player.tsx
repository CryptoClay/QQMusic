import { DeviceButton, SleepButton } from '../components/PlayerTools';
import { openPlayerTool } from '../lib/playerTools';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { LikeButton } from '../components/LikeButton';
import { MusicTrack } from '../components/MusicTrack';
import { PlayerQueue } from '../components/PlayerQueue';
import { SeekBar, Transport, VolumeControl } from '../components/PlayerControls';
import { TrackMenuButton } from '../components/TrackMenu';
import { usePreparation } from '../components/Preparation';
import { Button, Cover, Empty, IconButton, cx } from '../components/ui';
import { useMusicSettings, type RadioMode } from '../lib/music';
import { useDesktop } from '../lib/desktop';
import { downloadRef, hasNext, next, playListening, previousTrack, restartLoadingTrack, seek, stopListening, useListen } from '../lib/listen';
import { playbackDiagnosticText } from '../lib/playbackDiagnostics';
import { copyText } from '../lib/share';
import { toast } from '../lib/ui';
import { coverSwipeTrack } from '../lib/playbackRecovery';
import { providerLabel } from '../lib/format';
import { Link, enc, goBack, useRoute } from '../lib/router';
import { addRec, hideRec } from '../lib/smartShuffle';
import { canWave, seedKey, startWave, trackSeed, useWave } from '../lib/wave';

const views = [
  { id: 'art', label: 'Обложка', icon: 'disc' },
  { id: 'queue', label: 'Очередь', icon: 'queue' },
  { id: 'lyrics', label: 'Текст песни', icon: 'lyrics' },
] as const;
type PlayerView = (typeof views)[number]['id'];

export function PlayerPage() {
  const track = useListen((s) => s.track);
  const phase = useListen((s) => s.phase);
  const info = useListen((s) => s.info);
  const error = useListen((s) => s.error);
  const context = useListen((s) => s.context);
  const canSkip = useListen((s) => hasNext(s) || (s.repeat === 'all' && s.queue.length > 1 && !s.context.startsWith('wave:')));
  const downloaded = useListen((s) => (s.track ? s.downloads.get(s.track.ref) : undefined));
  const waiting = phase === 'resolving' || phase === 'loading';
  const preparing = usePreparation(track?.ref, waiting);
  const [slowTrack, setSlowTrack] = useState<typeof track>(null);
  useEffect(() => {
    setSlowTrack(null);
    if (!waiting || !track) return;
    const timer = window.setTimeout(() => setSlowTrack(track), 5000);
    return () => window.clearTimeout(timer);
  }, [track, waiting]);
  const slowStart = waiting && !!track && slowTrack === track;
  const route = useRoute();
  const requestedPanel = route.query.get('panel');
  const [viewOverride, setViewOverride] = useState<{ request: string | null; view: PlayerView }>();
  const gesture = useRef<{ id: number; x: number; y: number; at: number } | null>(null);
  const [coverTransition, setCoverTransition] = useState<'next' | 'prev'>();
  const [busy, setBusy] = useState(false);
  const [radioMode, setRadioMode] = useState<RadioMode | null>(null);
  const { starting } = useWave();
  const settings = useMusicSettings();
  const desktop = useDesktop();
  const requestedView = views.find(({ id }) => id === requestedPanel)?.id;
  const view = viewOverride?.request === requestedPanel ? viewOverride.view : requestedView ?? (desktop ? 'queue' : 'art');
  const showArtwork = desktop || view === 'art';
  if (!track)
    return (
      <div className="pt-safe min-h-dvh">
        <IconButton icon="down" label="Свернуть" onClick={() => goBack('/home')} />
        <Empty
          icon="note"
          title="Сейчас ничего не играет"
          text="Выберите трек в библиотеке или найдите что-нибудь новое."
        >
          <Link to="/search" className="mt-5 rounded-full bg-accent px-6 py-3 font-semibold text-on-accent">
            Найти музыку
          </Link>
        </Empty>
      </div>
    );
  const cover = track.cover_url || info?.cover_url || track.cover_small_url;
  const ndSongId = info?.nd_song_id || track.nd_song_id || (track.ref.startsWith('nd:') ? track.ref.slice(3) : null);
  const owned = info?.kind === 'library';
  const source = owned
    ? null
    : info?.kind === 'full'
      ? providerLabel(info.provider)
      : info?.kind === 'preview'
        ? 'Превью · 30 секунд'
        : null;
  const status =
    phase === 'error'
      ? error
      : (preparing ?? (phase === 'resolving' ? 'Ищу файл…' : phase === 'loading' ? 'Загрузка…' : source));
  const quality = info?.bitrate_kbps && phase === 'playing' ? `${info.bitrate_kbps} кбит/с` : null;
  const sourceLabel = [source, quality].filter(Boolean).join(' · ');
  const waveSeed = trackSeed({ ...track, nd_song_id: info?.nd_song_id });
  const artist = track.artists?.find((a) => a.ref);
  const download = async () => {
    setBusy(true);
    await downloadRef(track.ref);
    setBusy(false);
  };
  return (
    <div className="player-stage" data-view={view} data-wide={desktop}>
      <div className="player-backdrop" aria-hidden="true">
        {desktop && cover && <img src={cover} alt="" />}
      </div>
      <header className="player-header">
        <IconButton
          icon="down"
          label="Свернуть"
          onClick={() => goBack('/home')}
          className="border border-white/10 bg-white/5"
        />
        <div className="min-w-0 text-center">
          <p className="text-xs font-medium text-muted">Сейчас играет</p>
          <p className="truncate text-sm font-semibold">{contextLabel(context)}</p>
        </div>
        <TrackMenuButton
          track={{ ...track, nd_song_id: info?.nd_song_id }}
          inPlayer
          extra={[
            { icon: 'timer', label: 'Таймер сна', onClick: () => openPlayerTool('sleep') },
            { icon: 'devices', label: 'Устройства и управление', onClick: () => openPlayerTool('devices') },
            { icon: 'keyboard', label: 'Горячие клавиши', onClick: () => openPlayerTool('shortcuts') },
            { icon: 'paste', label: 'Скопировать диагностику', onClick: () => {
              void copyText(playbackDiagnosticText()).then(ok => toast(ok ? 'Диагностика скопирована' : 'Не удалось скопировать диагностику', ok ? 'success' : 'error'));
            } },
            {
              icon: 'x',
              label: 'Закрыть плеер',
              onClick: () => {
                stopListening();
                goBack('/home');
              },
            },
          ]}
          className="border border-white/10 bg-white/5"
        />
      </header>
      <div className="player-layout">
        {showArtwork && <div className="player-artwork" id="player-artwork">
          <div
            className="player-art-window w-full select-none"
            data-player-swipe
            onPointerDown={(e) => {
              if (!e.isPrimary || (e.pointerType !== 'touch' && e.pointerType !== 'pen')) return;
              gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, at: performance.now() };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              const start = gesture.current;
              if (!start || start.id !== e.pointerId) return;
              const dx = e.clientX - start.x;
              if (Math.abs(dx) > Math.abs(e.clientY - start.y) * 1.25) {
                e.currentTarget.style.setProperty('--cover-drag-x', `${Math.max(-54, Math.min(54, dx * 0.65))}px`);
              }
            }}
            onPointerCancel={(e) => {
              gesture.current = null;
              e.currentTarget.style.removeProperty('--cover-drag-x');
            }}
            onLostPointerCapture={(e) => {
              gesture.current = null;
              e.currentTarget.style.removeProperty('--cover-drag-x');
            }}
            onPointerUp={(e) => {
              const start = gesture.current;
              if (!start || start.id !== e.pointerId) return;
              gesture.current = null;
              e.currentTarget.style.removeProperty('--cover-drag-x');
              const direction = coverSwipeTrack(e.clientX - start.x, e.clientY - start.y, performance.now() - start.at);
              if (direction && (direction === 'next' ? next() : previousTrack())) setCoverTransition(direction);
            }}
          >
            <div key={track.ref} data-direction={coverTransition} className="player-art-slide">
              <Cover
                src={cover}
                fallbacks={[track.cover_small_url, info?.cover_url, ndSongId && `/api/nd/cover/${enc(`mf-${ndSongId}`)}?size=300`]}
                eager
                alt={track.title}
                className="player-art aspect-square w-full !rounded-2xl"
              />
            </div>
          </div>
        </div>}
        <section className="player-core" aria-label="Сейчас играет">
          <div className="flex items-center gap-2 sm:gap-4">
            <div className="min-w-0 flex-1">
              <h1
                className="player-title line-clamp-2 font-bold"
                title={track.title}
              >
                {track.album_ref ? (
                  <Link to={`/album/${enc(track.album_ref)}`} className="hover:underline">
                    {track.title}
                  </Link>
                ) : (
                  track.title
                )}
              </h1>
              <p className="mt-1 truncate text-sm text-muted sm:text-base">
                {artist?.ref ? (
                  <Link to={`/artist/${enc(artist.ref)}`} className="hover:text-fg hover:underline">
                    {track.artist}
                  </Link>
                ) : (
                  track.artist
                )}
              </p>
            </div>
            <LikeButton
              songId={info?.nd_song_id}
              refId={track.ref}
              title={track.title}
              data={{ ...track }}
              size={25}
            />
          </div>
          <div className="mt-2"><SeekBar /></div>
          <div className="player-transport"><Transport large /></div>
          {(waiting || phase === 'error') && status && (
            <p className={cx('mt-2 text-center text-xs', phase === 'error' ? 'text-danger' : 'text-muted')}
              role={phase === 'error' ? 'alert' : 'status'}>{status}</p>
          )}
          {(phase === 'error' || slowStart) && <div className="mt-3 flex flex-wrap justify-center gap-2">
            <Button small icon="refresh" onClick={slowStart ? restartLoadingTrack : playListening}>
              {slowStart ? 'Перезапустить загрузку' : 'Повторить'}
            </Button>
            {canSkip && <Button small onClick={next}>Следующий</Button>}
          </div>}
          <div className="player-views" role="group" aria-label="Вид плеера">
            {views.map(({ id, label, icon }) => (
              <button type="button" key={id} aria-pressed={id === view}
                onClick={() => setViewOverride({ request: requestedPanel, view: id })}>
                <Icon name={icon} size={17} /> {label}
              </button>
            ))}
          </div>
          <div className="player-utilities">
            <div className="flex items-center gap-1">
              {owned || downloaded ? (
                <span className="flex items-center gap-1.5 text-xs text-muted">
                  <Icon name="check" size={15} />
                  {downloaded && downloaded !== 'done' ? 'В загрузках' : 'В библиотеке'}
                </span>
              ) : (
                <Button small variant="ghost" icon="download" busy={busy} onClick={() => void download()}>
                  Скачать
                </Button>
              )}
            </div>
            {desktop && (
              <div className="w-36">
                <VolumeControl />
              </div>
            )}
            <div className="flex items-center gap-1">
              <Link to="/liked" title="Понравившиеся" aria-label="Понравившиеся" className="player-tool-link">
                <Icon name="heart" size={18} />
              </Link>
              <SleepButton />
              <DeviceButton />
              <Link
                to="/music-settings"
                title="Музыка и звук"
                aria-label="Музыка и звук"
                className="player-tool-link"
              >
                <Icon name="sliders" size={19} />
              </Link>
            </div>
          </div>
          {!waiting && phase !== 'error' && sourceLabel && <p className="player-source text-xs text-muted">{sourceLabel}</p>}
          {track.rec && (
            <div className="mt-3 flex items-center gap-1 rounded-xl bg-white/5 py-1 pl-3 pr-1">
              <Icon name="sparkle" size={16} className="shrink-0 text-accent" />
              <span className="min-w-0 flex-1 text-xs text-muted">{track.rec.label}</span>
              <IconButton icon="plus" label="Добавить рекомендацию" onClick={() => void addRec(track)} size={17} />
              <IconButton icon="minus" label="Не рекомендовать здесь" onClick={() => void hideRec(track)} size={17} />
            </div>
          )}
          {canWave() && waveSeed && (
            <details className="mt-3 rounded-xl border border-white/[.07] px-4 text-sm">
              <summary className="cursor-pointer py-3 font-medium">Моя волна по треку</summary>
              <select
                aria-label="Знакомая музыка в радио по треку"
                className="input mb-3"
                value={radioMode ?? settings.radio_mode}
                onChange={(e) => setRadioMode(e.target.value as RadioMode)}
              >
                <option value="favorites">Больше знакомого</option>
                <option value="normal">Баланс знакомого и нового</option>
                <option value="discover">Больше открытий</option>
              </select>
              <Button
                block
                small
                icon="wave"
                className="mb-3"
                disabled={starting !== null}
                busy={starting === seedKey(waveSeed)}
                onClick={() => void startWave(waveSeed, 'player', radioMode ?? settings.radio_mode)}
              >
                Запустить волну
              </Button>
            </details>
          )}
        </section>
        {view !== 'art' && (
          <aside key={view} className="player-panel" aria-label={view === 'queue' ? 'Список воспроизведения' : 'Текст текущего трека'}>
            {view === 'queue' ? <PlayerQueue /> : (
              <PlayerLyrics
                key={track.ref}
                refId={track.ref}
                title={track.title}
                artist={track.artist}
                autoArtist={info?.artist}
                autoTitle={info?.title}
                duration={info?.duration_s ?? track.duration_s ?? undefined}
                playedRef={info?.ref}
                resolvedKey={`${info?.kind}:${info?.provider}:${info?.page_url}:${info?.nd_song_id}`}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function PlayerLyrics(props: Pick<Parameters<typeof MusicTrack>[0],
  'refId' | 'artist' | 'title' | 'autoArtist' | 'autoTitle' | 'duration' | 'playedRef' | 'resolvedKey'>) {
  const position = useListen(s => s.position);
  return <MusicTrack {...props} immersive position={position} onSeek={seek} />;
}

function contextLabel(context: string): string {
  if (context.startsWith('wave:')) return 'Моя волна';
  if (context.startsWith('mix:')) return 'Микс дня';
  return (
    (
      {
        album: 'Альбом',
        artist: 'Исполнитель',
        playlist: 'Плейлист',
        liked: 'Понравившиеся',
        search: 'Из поиска',
        queue: 'Ваша очередь',
      } as Record<string, string>
    )[context] ?? 'Ваша музыка'
  );
}
