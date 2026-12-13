import { WaveMode } from '../components/WaveMode';
import { DeviceButton, SleepButton } from '../components/PlayerTools';
import { openPlayerTool } from '../lib/playerTools';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { LikeButton } from '../components/LikeButton';
import { MusicTrackContent, useTrackLyrics } from '../components/MusicTrack';
import { PlayerQueue } from '../components/PlayerQueue';
import { RepeatButton, SeekBar, ShuffleButton, Transport, VolumeControl } from '../components/PlayerControls';
import { TrackMenuButton } from '../components/TrackMenu';
import { usePreparation } from '../components/Preparation';
import { Button, Cover, Empty, IconButton, cx } from '../components/ui';
import { useDesktop } from '../lib/desktop';
import { setPlaybackDislike, useDisliked, type DislikeTarget } from '../lib/dislikes';
import { cycleShuffle, downloadRef, hasNext, next, playListening, previousTrack, seek, stopListening, useListen } from '../lib/listen';
import { playbackDiagnosticText } from '../lib/playbackDiagnostics';
import { copyText } from '../lib/share';
import { toast } from '../lib/ui';
import { coverSwipeTrack, dismissPlayerSwipe } from '../lib/playbackRecovery';
import { providerLabel } from '../lib/format';
import { Link, enc, goBack, navigate, useRoute } from '../lib/router';
import { addRec, hideRec } from '../lib/smartShuffle';

type PlayerView = 'art' | 'queue' | 'lyrics';
const LYRICS_IDLE_MS = 3200;

export function PlayerPage() {
  const track = useListen((s) => s.track);
  const phase = useListen((s) => s.phase);
  const info = useListen((s) => s.info);
  const error = useListen((s) => s.error);
  const context = useListen((s) => s.context);
  const canSkip = useListen((s) => hasNext(s) || (s.repeat === 'all' && s.queue.length > 1 && !s.context.startsWith('wave:')));
  const downloaded = useListen((s) => (s.track ? s.downloads.get(s.track.ref) : undefined));
  const waiting = phase === 'resolving' || phase === 'loading';
  const recovering = useListen(s => !!s.recovering);
  const preparing = usePreparation(track?.public_stream ? undefined : track?.ref, waiting && !recovering);
  const route = useRoute();
  const requestedPanel = route.query.get('panel');
  const [viewOverride, setViewOverride] = useState<{ request: string | null; view: PlayerView }>();
  const gesture = useRef<{ id: number; x: number; y: number; at: number } | null>(null);
  const headerGesture = useRef<typeof gesture.current>(null);
  const headerSwiped = useRef(false);
  const [coverTransition, setCoverTransition] = useState<'next' | 'prev'>();
  const [busy, setBusy] = useState(false);
  const desktop = useDesktop();
  const requestedView = requestedPanel === 'queue' || requestedPanel === 'lyrics' || requestedPanel === 'art' ? requestedPanel : null;
  const requested = viewOverride?.request === requestedPanel ? viewOverride.view : requestedView ?? (desktop ? 'queue' : 'art');
  const lyrics = useTrackLyrics({
    refId: track?.public_stream ? undefined : track?.ref, artist: track?.artist, title: track?.title,
    autoArtist: info?.artist, autoTitle: info?.title, duration: info?.duration_s ?? track?.duration_s ?? undefined,
    playedRef: info?.ref, resolvedKey: `${info?.kind}:${info?.provider}:${info?.page_url}:${info?.nd_song_id}`,
  }, !waiting || requested === 'lyrics');
  const hasLyricsButton = !track?.public_stream && !lyrics.missing;
  const view = requested === 'lyrics' && !hasLyricsButton ? 'art' : requested;
  const showArtwork = desktop || view === 'art';
  const togglePanel = (panel: 'queue' | 'lyrics') => setViewOverride({ request: requestedPanel, view: view === panel ? 'art' : panel });
  const [lyricsReady, setLyricsReady] = useState(false);
  const [lyricsQuiet, setLyricsQuiet] = useState(false);
  const lyricsIdle = useRef<number | undefined>(undefined);
  const mobileLyrics = !desktop && view === 'lyrics';
  const canHideControls = mobileLyrics && lyricsReady && !waiting && phase !== 'error';
  const controlsHidden = canHideControls && lyricsQuiet;
  const showControls = () => {
    setLyricsQuiet(false);
    window.clearTimeout(lyricsIdle.current);
    if (canHideControls) {
      lyricsIdle.current = window.setTimeout(() => {
        if (!document.activeElement?.matches('.player-stage :focus-visible')) setLyricsQuiet(true);
      }, LYRICS_IDLE_MS);
    }
  };
  useEffect(() => {
    showControls();
    return () => window.clearTimeout(lyricsIdle.current);
  }, [canHideControls, track?.ref]);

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
  const coverFallbacks = [track.cover_small_url, info?.cover_url, ndSongId && `/api/nd/cover/${enc(`mf-${ndSongId}`)}?size=300`];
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
      : (waiting && recovering ? 'Пробуем восстановить воспроизведение…' :
        preparing ?? (phase === 'resolving' ? 'Ищу файл…' : phase === 'loading' ? 'Загрузка…' : source));
  const quality = info?.bitrate_kbps && phase === 'playing' ? `${info.bitrate_kbps} кбит/с` : null;
  const sourceLabel = [source, quality].filter(Boolean).join(' · ');
  const artist = track.artists?.find((a) => a.ref);
  const download = async () => {
    setBusy(true);
    await downloadRef(track.ref);
    setBusy(false);
  };
  const like = <LikeButton songId={ndSongId} refId={track.ref} title={track.title} data={{ ...track }} size={24} />;
  return (
    <div className="player-stage" data-view={view} data-wide={desktop} data-lyrics-quiet={controlsHidden}
      onPointerDownCapture={mobileLyrics && !controlsHidden ? showControls : undefined}
      onFocusCapture={mobileLyrics ? event => {
        if (!controlsHidden || event.target.matches(':focus-visible')) showControls();
      } : undefined}
      onBlurCapture={mobileLyrics && !controlsHidden ? showControls : undefined}
    >
      <div className="player-backdrop" aria-hidden="true">
        {desktop && cover && <img src={cover} alt="" />}
      </div>
      <header className="player-header"
        onPointerDown={(event) => {
          if (event.isPrimary) headerSwiped.current = false;
          if (!desktop && event.isPrimary && event.pointerType === 'touch') {
            headerGesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
          }
        }}
        onPointerCancel={(event) => {
          if (headerGesture.current?.id === event.pointerId) headerGesture.current = null;
        }}
        onPointerUp={(event) => {
          const start = headerGesture.current;
          if (start?.id !== event.pointerId) return;
          headerGesture.current = null;
          if (dismissPlayerSwipe(event.clientX - start.x, event.clientY - start.y, performance.now() - start.at)) {
            headerSwiped.current = true;
            goBack('/home');
          }
        }}
        onClickCapture={(event) => {
          if (!event.detail || !headerSwiped.current) return;
          headerSwiped.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}>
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
        <IconButton icon="queue" label="Очередь воспроизведения" aria-pressed={view === 'queue'}
          className="player-queue-toggle" onClick={() => togglePanel('queue')} />
      </header>
      <div className="player-layout">
        {showArtwork && <div className="player-artwork">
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
                fallbacks={coverFallbacks}
                eager
                alt={track.title}
                className="player-art aspect-square w-full !rounded-2xl"
              />
            </div>
          </div>
        </div>}
        <section className="player-core" aria-label="Сейчас играет">
          <div className="player-track-info flex items-center gap-2 sm:gap-4">
            {mobileLyrics && (
              <div className="player-reading-cover" aria-hidden="true">
                <Cover src={track.cover_small_url || cover} fallbacks={coverFallbacks} size={44} alt="" />
              </div>
            )}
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
            {desktop && like}
            <TrackMenuButton
              track={{ ...track, nd_song_id: ndSongId }}
              inPlayer
              extra={[
                ...(!desktop && !context.startsWith('wave:') ? [{ icon: 'shuffle' as const, label: 'Режим перемешивания', onClick: cycleShuffle }] : []),
                { icon: 'sliders', label: 'Музыка и звук', onClick: () => navigate('/music-settings') },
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
            />
          </div>
          <div className="player-fold" inert={controlsHidden}>
            <div className="player-fold-content">
              <div className="mt-2"><SeekBar /></div>
              {phase !== 'error' && <div className="player-transport"><Transport large showRepeat={false} edgeActions={desktop ? undefined : {
                  first: <DislikeTrackButton track={{ ref: track.ref, nd_song_id: ndSongId, title: track.title, artist: track.artist }} />,
                  last: like,
                }} /></div>}
              {(waiting || phase === 'error') && status && (
                <p className={cx('mt-2 text-center text-xs', phase === 'error' ? 'text-danger' : 'text-muted')}
                  role={phase === 'error' ? 'alert' : 'status'}>{status}</p>
              )}
              {phase === 'error' && <div className="mt-3 flex flex-wrap justify-center gap-2">
                <Button small icon="refresh" onClick={playListening}>Повторить</Button>
                {canSkip && <Button small onClick={next}>Следующий</Button>}
              </div>}
              {track.rec && (
                <div className="mt-3 flex items-center gap-1 rounded-xl bg-white/5 py-1 pl-3 pr-1">
                  <Icon name="sparkle" size={16} className="shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 text-xs text-muted">{track.rec.label}</span>
                  <IconButton icon="plus" label="Добавить рекомендацию" onClick={() => void addRec(track)} size={17} />
                  <IconButton icon="minus" label="Не рекомендовать здесь" onClick={() => void hideRec(track)} size={17} />
                </div>
              )}
              <footer className="player-footer">
                {context.startsWith('wave:') && <div className="flex justify-center py-1"><WaveMode /></div>}
                <div className="player-views" role="group" aria-label="Дополнительные кнопки плеера">
                  <RepeatButton large />
                  <IconButton icon="sliders" size={21} label="Качество звука" onClick={() => openPlayerTool('quality')} />
                  {hasLyricsButton && <IconButton icon="lyrics" label="Текст песни" aria-pressed={view === 'lyrics'} onClick={() => togglePanel('lyrics')} />}
                  {!desktop && context === 'liked' && <ShuffleButton large />}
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
                  </div>
                </div>
                {!waiting && phase !== 'error' && sourceLabel && <p className="player-source text-xs text-muted">{sourceLabel}</p>}
              </footer>
            </div>
          </div>
        </section>
        {view !== 'art' && (
          <aside key={view} className={cx('player-panel', view === 'lyrics' && 'player-panel--lyrics')}
            aria-label={view === 'queue' ? 'Список воспроизведения' : 'Текст текущего трека'}
            onWheel={mobileLyrics ? showControls : undefined}
            onTouchMove={mobileLyrics ? showControls : undefined}
            onClick={mobileLyrics ? showControls : undefined}>
            {view === 'queue' ? <PlayerQueue timeline={!desktop} /> : (
              <PlayerLyrics
                key={track.ref}
                refId={track.ref}
                title={track.title}
                artist={track.artist}
                duration={info?.duration_s ?? track.duration_s ?? undefined}
                lyrics={lyrics}
                onLyricsReady={setLyricsReady}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function DislikeTrackButton({ track }: { track: DislikeTarget }) {
  const disliked = useDisliked(track);
  const [busy, setBusy] = useState(false);
  return (
    <IconButton icon="ban" size={22} aria-pressed={disliked} busy={busy}
      className={disliked ? 'text-accent' : 'text-muted'}
      label={disliked ? 'Убрать «Не нравится»' : 'Не нравится'}
      onClick={async () => {
        setBusy(true);
        try { await setPlaybackDislike(track, !disliked, track.ref); }
        finally { setBusy(false); }
      }} />
  );
}

function PlayerLyrics(props: Pick<Parameters<typeof MusicTrackContent>[0],
  'refId' | 'artist' | 'title' | 'duration' | 'onLyricsReady' | 'lyrics'>) {
  const position = useListen(s => s.position);
  return <MusicTrackContent {...props} immersive position={position} onSeek={seek} />;
}

function contextLabel(context: string): string {
  if (context.startsWith('wave:')) return 'Моя волна';
  if (context.startsWith('mix:')) return 'Микс дня';
  if (context.startsWith('playlist:')) return 'Плейлист';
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
