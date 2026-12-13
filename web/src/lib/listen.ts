import { reorderQueue } from './playerActions';
import { beginPlaybackDiagnostic, playbackDiagnostic, resetPlaybackDiagnostics } from './playbackDiagnostics';
import { recoveryDelay, playbackError } from './playbackRecovery';
import { prioritizeWaveTracks, uniqueWaveTracks, type WaveReadiness } from './waveQueue';
import { clientStorage, tabStorage } from './storage';
import { useSyncExternalStore } from 'react';
import { ApiError, api, errorMessage, isAbort, listenPreviewUrl, listenStreamUrl, request } from '../api/client';
import type { LaunchOrigin, ListenOut } from '../api/types';
import { startDownload } from './actions';
import { hubEvents } from './events';
import { toast } from './ui';
import { NATIVE_PLAYING_EVENT, canPlayAll, pauseNative, webPlayerShown } from './player';
import { listeningAccount, newEventId, newLaunch, playEvent, routeContext, type Launch } from './plays';
import { attachEffects, effectsReady, fadeLevel, releaseEffects, resumeEffects, usesNativeAudio } from './audioEffects';
import { claimBackgroundAudio, installBackgroundAudio, recordBackgroundAudio, releaseBackgroundAudio } from './backgroundAudio';
import { musicSettings } from './music';
import { wantsLightAudio } from './streamQuality';

/** Listening to catalog tracks before downloading them, in the page itself (one `<audio>`): the Hub picks the
 * file a download would take and streams it (GET /api/listen). Works in a plain browser too. Inside the Android
 * app only one player plays: starting here pauses the app's player, and its start pauses this one.
 *
 * A tap in a list (album, search results) plays that list from the tapped track on: when a track ends the next
 * one starts, and while one plays the Hub already picks the file for the next (the pick is what takes seconds).
 * The tracks on screen are named to the Hub as they appear (`watchOnScreen`): it picks their files in the
 * background and remembers them, so most taps start at once.
 *
 * `<audio src>` is set and `play()` is called within the tap itself: the app's WebView (and Safari) allow sound
 * only from a user gesture, and the Hub picking the file may take seconds. The stream request waits for the
 * same pick that `api.listen` reports on.
 *
 * What plays here is reported to the Hub for mixes (`lib/plays.ts`, MIXES.md 3.2): `start` once sound plays, then
 * `finish` (played to its end, or left after ≥ 90 %) or `skip` (left earlier: another track, the player closed),
 * with the screen the list was started from. A Deezer preview is no listen of the track and is not reported. */

export interface ListenTrack {
  ref: string;
  public_stream?: string;
  public_preview?: boolean;
  /** the library song, when the track is one: the Hub knows a playlist's song by this id (`idOf`) */
  nd_song_id?: string | null;
  /** a recommendation of the smart shuffle (`lib/smartShuffle.ts`): ✨ in the player and the queue; `label` — «Рекомендация
   * на основе …», `session` — the Hub's session (its events carry the context `smart:<session>`) */
  rec?: { label: string; session: string } | null;
  title: string;
  artist: string;
  cover_url?: string | null;
  /** the small cover for the mini player (the system notification keeps the big one) */
  cover_small_url?: string | null;
  album_ref?: string | null;
  artist_ref?: string | null;
  artists?: { name: string; ref?: string }[];
  album?: string;
  isrc?: string;
  year?: number;
  duration_s?: number | null;
}

/** off; all: the queue starts over after its end; one: the track plays again. */
export type RepeatMode = 'off' | 'all' | 'one';

/** resolving: the Hub is picking/opening the file; loading: buffering after a seek or a stall. */
export type ListenPhase = 'resolving' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';

export interface ListenState {
  track: ListenTrack | null;
  /** the list the track was started from (album, search results); `index` is the track's place in it */
  queue: readonly ListenTrack[];
  index: number;
  /** where the list was started from (`routeContext()`, `wave:<id>`) */
  context: string;
  phase: ListenPhase;
  recovering?: boolean;
  info: ListenOut | null;
  error: string | null;
  position: number;
  duration: number;
  volume: number;
  /** Catalog tracks downloaded from the player or a track row this session: rows show «качается», then «есть». */
  downloads: ReadonlyMap<string, 'queued' | 'done'>;
  /** The queue after the current track is in random order (not for «Моя волна»: the Hub picks its order). */
  shuffle: boolean;
  /** ... and the Hub puts recommendations between the playlist's songs (the smart shuffle, `lib/smartShuffle.ts`):
   * for the list that plays now; `shuffle` is on too */
  smart: boolean;
  repeat: RepeatMode;
}

/** The id the Hub knows a track of a playlist by: its Navidrome song, else the catalog ref. */
export const idOf = (t: Pick<ListenTrack, 'ref' | 'nd_song_id'>) => t.nd_song_id || t.ref;

const VOLUME_KEY = 'qqmusic-listen-volume';
const savedVolume = (() => {
  try {
    const value = clientStorage.getItem(VOLUME_KEY);
    const volume = value === null ? 1 : Number(value);
    return Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 1;
  } catch { return 1; }
})();

const MODES_KEY = 'qqmusic-listen-modes';
const savedModes = ((): { shuffle: boolean; smart: boolean; repeat: RepeatMode } => {
  try {
    const m = JSON.parse(clientStorage.getItem(MODES_KEY) ?? 'null') as { shuffle?: unknown; smart?: unknown; repeat?: unknown } | null;
    return { shuffle: m?.shuffle === true, smart: m?.shuffle === true && m?.smart === true,
      repeat: m?.repeat === 'all' || m?.repeat === 'one' ? m.repeat : 'off' };
  } catch {
    return { shuffle: false, smart: false, repeat: 'off' };
  }
})();
/** The shuffle button's choice (off, on, smart) lives on past lists that cannot be smart: an album plays in the plain
 * shuffle, the next playlist in the smart one again. `state.smart` is whether the playing list has the smart one. */
let smartChosen = savedModes.smart;

let state: ListenState = {
  track: null,
  queue: [],
  index: 0,
  context: 'other',
  phase: 'paused',
  info: null,
  error: null,
  position: 0,
  duration: 0,
  volume: savedVolume,
  downloads: new Map(),
  shuffle: savedModes.shuffle,
  smart: false,
  repeat: savedModes.repeat,
};
const subscribers = new Set<() => void>();
let lastMediaPositionAt = 0;

function set(patch: Partial<ListenState>) {
  const previous = state;
  const shown = !!previous.track;
  state = { ...state, ...patch };
  // Time updates are frequent; queue edits and controls must survive an immediate reload.
  persistListening(previous.queue !== state.queue || previous.index !== state.index ||
    previous.track !== state.track || listenBusy(previous) !== listenBusy(state) ||
    previous.shuffle !== state.shuffle || previous.repeat !== state.repeat || previous.smart !== state.smart);
  if (!!state.track !== shown) webPlayerShown(!!state.track);
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const changed = previous.phase !== state.phase || previous.track !== state.track;
    if (changed) ms.playbackState = state.track ? listenBusy(state) ? 'playing' : 'paused' : 'none';
    const now = Date.now();
    const updatePosition = changed || previous.duration !== state.duration ||
      Math.abs(previous.position - state.position) > 2 || now - lastMediaPositionAt >= 1000;
    if (ms.setPositionState && updatePosition && state.duration > 0 && Number.isFinite(state.duration)) {
      lastMediaPositionAt = now;
      try { ms.setPositionState({ duration: state.duration, playbackRate: 1, position: Math.min(state.duration, Math.max(0, state.position)) }); } catch { /* browser support varies */ }
    }
  }
  for (const fn of subscribers) fn();
}

export function subscribeListening(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

/** The page's own player is playing or about to (a reload would cut the sound). */
export const listenBusy = (s = state) => !!s.track && (s.phase === 'playing' || s.phase === 'resolving' || s.phase === 'loading');

export const getListenState = (): ListenState => state;

/** A slice of the listening state; `select` must return a primitive or a stored object (not a new one). */
export function useListen<T>(select: (s: ListenState) => T): T {
  return useSyncExternalStore(subscribeListening, () => select(state));
}

let audio: HTMLAudioElement | null = null;

/** The page player's `<audio>` (null until the first track): `lib/waveAudio.ts` reads its loudness. */
export const listenAudio = (): HTMLAudioElement | null => audio;
let pendingSeek = 0;
let deferredResume = false;
let sharedResume = false;
let resumeGeneration = 0;
export const resumeActivity = () => resumeGeneration;
export const hasLocalResumeActivity = () => sharedResume;
export const isResumeDeferred = () => deferredResume;

function markResumeActivity() {
  sharedResume = true;
  resumeGeneration++;
}
let resolving: AbortController | null = null;
let prepareTimer: number | undefined;
/** Seconds into a track after which ⏮ restarts it instead of going to the previous one. */
const RESTART_AFTER_S = 3;
/** Left after this share of a track: it counts as played to the end (`finish`), earlier — `skip`. */
const FINISH_SHARE = 0.9;

/** The track being played, as reported to the Hub: `started` once its `start` was sent. */
type OpenPlay = { ref: string; context: string; launch: Launch; started: boolean; playbackId: string; listenedMs: number; anchor: number | null; account: number | null; ndSongId?: string | null };
let played: OpenPlay | null = null;
let OPEN_PLAY_KEY = (() => {
  try {
    let tabId = tabStorage.getItem('qqmusic-listening-tab');
    if (!tabId) { tabId = newEventId(); tabStorage.setItem('qqmusic-listening-tab', tabId); }
    return `qqmusic-open-play:${tabId}`;
  } catch { return `qqmusic-open-play:${newEventId()}`; }
})();
const DEVICE_KEY = 'qqmusic-listening-device';
const deviceId = (() => {
  try {
    const existing = clientStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const id = newEventId();
    clientStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch { return newEventId(); }
})();

function accrue(p: OpenPlay) {
  if (p.anchor !== null) {
    const now = performance.now();
    p.listenedMs += Math.max(0, now - p.anchor);
    p.anchor = now;
  }
}

function checkpoint() {
  const p = played;
  if (!p?.started) return;
  accrue(p);
  const snapshot = { ref: p.ref, context: p.context, playback_id: p.playbackId, device_id: deviceId,
    listened_ms: Math.round(p.listenedMs), nd_song_id: p.ndSongId, track_metadata: metadata(), account: p.account, updated_ms: Date.now(),
    launch_id: p.launch.id, launch_origin: p.launch.origin };
  try { clientStorage.setItem(OPEN_PLAY_KEY, JSON.stringify(snapshot)); } catch (e) { console.error('Could not persist listening checkpoint', e); }
  playEvent('progress', { ref: p.ref, nd_song_id: p.ndSongId }, snapshot);
}

type SavedPlay = { ref: string; context: string; playback_id: string; device_id: string; listened_ms: number;
  nd_song_id?: string | null; account?: number | null; updated_ms?: number; launch_id?: string | null; launch_origin?: LaunchOrigin | null };

function recover(key: string) {
  try {
    const old = JSON.parse(clientStorage.getItem(key) ?? 'null') as SavedPlay | null;
    if (old?.ref && old.playback_id && old.device_id && old.account != null && Number.isFinite(old.listened_ms)) {
      if (playEvent('interrupted', { ref: old.ref, nd_song_id: old.nd_song_id }, old)) clientStorage.removeItem(key);
    }
  } catch (e) { console.error('Could not recover listening checkpoint', e); }
}

let releaseTabLock: (() => void) | null = null;
function scanAbandoned() {
  try {
    const keys = Array.from({ length: clientStorage.length }, (_, i) => clientStorage.key(i))
      .filter((key): key is string => !!key && key.startsWith('qqmusic-open-play:') && key !== OPEN_PLAY_KEY);
    for (const key of keys) {
      if (navigator.locks) {
        void navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
          if (lock) await navigator.locks.request(key.replace(/^qqmusic-/, 'hm-'), { ifAvailable: true },
            (oldLock) => { if (oldLock) recover(key); });
        });
      } else {
        const old = JSON.parse(clientStorage.getItem(key) ?? 'null') as SavedPlay | null;
        if (old?.updated_ms && Date.now() - old.updated_ms > 300_000) recover(key);
      }
    }
  } catch (e) { console.error('Could not inspect listening checkpoints', e); }
}

function lockTab() {
  if (!navigator.locks) { recover(OPEN_PLAY_KEY); scanAbandoned(); return; }
  void navigator.locks.request(OPEN_PLAY_KEY, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      OPEN_PLAY_KEY = `qqmusic-open-play:${newEventId()}`;
      try { tabStorage.setItem('qqmusic-listening-tab', OPEN_PLAY_KEY.slice('qqmusic-open-play:'.length)); } catch {}
      lockTab();
      return;
    }
    // Hold the old lock too while an older bundle can still be open in another tab.
    await navigator.locks.request(OPEN_PLAY_KEY.replace(/^qqmusic-/, 'hm-'), { ifAvailable: true }, async (oldLock) => {
      if (!oldLock) {
        OPEN_PLAY_KEY = `qqmusic-open-play:${newEventId()}`;
        try { tabStorage.setItem('qqmusic-listening-tab', OPEN_PLAY_KEY.slice('qqmusic-open-play:'.length)); } catch {}
        lockTab();
        return;
      }
      recover(OPEN_PLAY_KEY);
      scanAbandoned();
      await new Promise<void>((resolve) => { releaseTabLock = resolve; });
    });
  });
}
lockTab();
setInterval(() => { checkpoint(); scanAbandoned(); }, 15_000);
window.addEventListener('pagehide', () => {
  persistListening(true);
  checkpoint();
  reportEnd(false, false, true);
  releaseTabLock?.();
  releaseTabLock = null;
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (audio && !audio.paused && state.track && usesNativeAudio()) publishNowPlaying(state.track);
  persistListening(true);
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  lockTab();
  const t = state.track;
  if (t) {
    played = t.public_stream ? null : { ref: t.ref, context: state.context, launch: listLaunch, started: false, playbackId: newEventId(), listenedMs: 0, anchor: null, account: listeningAccount() };
    reportStart();
  }
});

/** The screen the playing list was started from. */
let listContext = 'other';
/** The launch of the playing list: its tracks' events carry it (INSIGHTS.md 6.5). */
let listLaunch: Launch = newLaunch(listContext);

function metadata() {
  const t = state.track;
  return t ? { title: t.title, artist_credit: t.artist, duration_s: t.duration_s, album: t.album,
    isrc: t.isrc, year: t.year, ...(t.artists?.length ? { artists: t.artists } : {}) } : undefined;
}

/** Sends `start` once the track sounds and the Hub has said what plays (not a preview). */
function reportStart() {
  const p = played;
  if (!p || p.started || state.track?.ref !== p.ref || !state.info || state.info.kind === 'preview') return;
  if (state.phase !== 'playing') return;
  p.started = true;
  p.ndSongId = state.info.nd_song_id;
  p.anchor = performance.now();
  playEvent('start', { ref: p.ref, nd_song_id: p.ndSongId }, { context: p.context, playback_id: p.playbackId, device_id: deviceId, listened_ms: 0, track_metadata: metadata(), account: p.account, launch_id: p.launch.id, launch_origin: p.launch.origin });
  checkpoint();
}

/** The current track is left (`ended`: it played to its end): `finish` or `skip` by where the player was. */
function reportEnd(ended = false, failed = false, interrupted = false) {
  const p = played;
  if (p?.started) accrue(p);
  played = null;
  if (!p?.started || state.track?.ref !== p.ref) return;
  const duration = state.duration || state.track.duration_s || 0;
  const position = ended ? duration : state.position;
  const kind = interrupted ? 'interrupted' : failed ? 'error' : ended || (duration > 0 && position >= duration * FINISH_SHARE) ? 'finish' : 'skip';
  const persisted = playEvent(kind, { ref: p.ref, nd_song_id: p.ndSongId }, { position_s: position, duration_s: duration || null, context: p.context, playback_id: p.playbackId, device_id: deviceId, listened_ms: Math.round(p.listenedMs), track_metadata: metadata(), account: p.account, launch_id: p.launch.id, launch_origin: p.launch.origin });
  if (persisted) try { clientStorage.removeItem(OPEN_PLAY_KEY); } catch (e) { console.error('Could not close listening checkpoint', e); }
}

function el(): HTMLAudioElement {
  if (audio) return audio;
  const a = new Audio();
  a.preload = 'auto';
  a.volume = state.volume;
  if (usesNativeAudio()) installBackgroundAudio(a);
  else attachEffects(a);
  const sync = () => {
    if (audio !== a || state.phase === 'error') return;
    const position = pendingSeek || (a.readyState === HTMLMediaElement.HAVE_NOTHING ? state.position : a.currentTime);
    set({ position, duration: Number.isFinite(a.duration) && a.duration > 0 ? a.duration : state.duration });
    const seconds = Math.min(musicSettings().crossfade_s, a.duration * .1);
    if (!stopAfterTrack && !fadingTail && effectsReady(a) && seconds > 0 && !a.paused && state.phase === 'playing' && state.repeat !== 'one' && hasNext(state) && a.duration > 20 && a.duration - a.currentTime <= seconds && a.duration - a.currentTime > .2) {
      fadingTail = a;
      audio = null;
      start(state.queue, state.index + 1, 0, true, true);
    }
  };
  a.addEventListener('loadedmetadata', () => {
    if (audio !== a) return;
    playbackDiagnostic('Метаданные аудио');
    if (pendingSeek > 0) {
      a.currentTime = Number.isFinite(a.duration) ? Math.min(pendingSeek, Math.max(0, a.duration - 0.1)) : pendingSeek;
      pendingSeek = 0;
    }
    sync();
  });
  a.addEventListener('timeupdate', () => {
    if (audio !== a) return;
    if (!a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      lastAudioProgress = Date.now();
      if (state.phase === 'playing' && recoveryAttempts && a.currentTime - recoveredFrom >= 20) recoveryAttempts = 0;
    }
    sync();
  });
  a.addEventListener('durationchange', sync);
  a.addEventListener('progress', () => {
    if (audio !== a || startupBegan === undefined || !a.buffered.length) return;
    const available = a.buffered.end(a.buffered.length - 1);
    if (available > startupBufferedEnd) {
      startupBufferedEnd = available;
      lastAudioProgress = Date.now();
    }
  });
  a.addEventListener('play', () => { stopPreview(); pauseNative(); });
  a.addEventListener('playing', () => {
    if (audio !== a || !state.track || !a.getAttribute('src') || a.paused) return;
    cancelRecovery();
    playbackDiagnostic('Первый звук');
    waveHasPlayed = true;
    consecutiveWaveSkips = 0;
    lastAudioProgress = Date.now();
    if (fadingTail && fadeTimer === undefined) {
      const seconds = Math.max(0, Math.min(musicSettings().crossfade_s, fadingTail.duration - fadingTail.currentTime || 0));
      fadeLevel(fadingTail, 0, seconds);
      fadeLevel(a, 1, seconds);
      fadeTimer = window.setTimeout(finishFade, seconds * 1000 + 50);
    }
    if (state.track && usesNativeAudio()) publishNowPlaying(state.track);
    set({ phase: 'playing', error: null, recovering: false });
    refreshInfo();
    reportStart();
    if (played?.started && played.anchor === null) played.anchor = performance.now();
  });
  const suspendClock = () => { if (audio === a && played?.started) { accrue(played); played.anchor = null; checkpoint(); } };
  a.addEventListener('seeking', suspendClock);
  a.addEventListener('seeked', () => {
    if (audio !== a) return;
    if (played?.started && !a.paused && a.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) played.anchor = performance.now();
  });
  a.addEventListener('waiting', () => {
    if (audio !== a) return;
    suspendClock();
    if (state.phase === 'playing') {
      lastAudioProgress = Date.now();
      set({ phase: 'loading' });
    }
  });
  // Pauses from outside (audio focus, lock screen); switching tracks also fires one, during 'resolving'.
  a.addEventListener('pause', () => {
    if (audio !== a || !a.paused) return;
    suspendClock();
    if (!a.ended && !a.error && (state.phase === 'playing' || state.phase === 'loading')) set({ phase: 'paused' });
  });
  // the same element plays on: it was unlocked by the first tap, so the next track may start without one
  a.addEventListener('ended', () => {
    if (audio !== a) return;
    reportEnd(true);
    if (stopAfterTrack) { stopAfterTrack=false;set({phase:'ended'});window.dispatchEvent(new Event('qqmusic:sleep-ended'));return; }
    if (state.track?.public_stream && listeningAccount() === null) {
      if (hasNext(state)) start(state.queue, state.index + 1);
      else set({ phase: 'ended' });
      return;
    }
    if (state.repeat === 'one') start(state.queue, state.index);
    else if (hasNext(state)) start(state.queue, state.index + 1);
    else if (state.repeat === 'all' && !onWave()) start(state.queue, 0);
    else set({ phase: 'ended' });
  });
  a.addEventListener('error', () => {
    if (audio !== a) return;
    finishFade();
    if (!a.getAttribute('src') || state.phase === 'paused' || state.phase === 'error') return;
    const code = a.error?.code ?? 2;
    if (code === 1) return;
    const unresolvedNetworkError = code === 2 && !waveHasPlayed && state.phase !== 'playing' &&
      !!state.track && !state.track.public_stream && !state.track.nd_song_id && !state.track.ref.startsWith('nd:');
    if (code === 4 || unresolvedNetworkError) void diagnoseStream(a, code);
    else recoverStream(a, code);
  });
  // the app's player started: one player on screen, so this one closes (the app shows its own again)
  window.addEventListener(NATIVE_PLAYING_EVENT, stopListening);
  audio = a;
  return a;
}

let stopAfterTrack=false;
let playbackGate: (()=>boolean) | null=null;
export function setStopAfterTrack(value:boolean){stopAfterTrack=value;}
export function setPlaybackGate(gate:(()=>boolean)|null){playbackGate=gate;}
export function playListening(){resume();}

export function restartLoadingTrack() {
  if (!state.track || (state.phase !== 'loading' && state.phase !== 'resolving')) return;
  start(state.queue, state.index, state.position);
}

function play(a: HTMLAudioElement) {
  if (playbackGate && !playbackGate()) return;
  claimBackgroundAudio(a);
  if (state.track) mediaSession(state.track);
  resumeEffects();
  // NotAllowedError (no user gesture): wait for the play button; AbortError: a newer track or a pause won.
  const source = a.src;
  a.play().catch((e: unknown) => {
    if (audio !== a || a.src !== source) return;
    if ((e as Error)?.name === 'NotAllowedError') {
      recordBackgroundAudio(a, 'play-not-allowed');
      cancelRecovery(); finishFade(); set({ phase: 'paused', recovering: false });
    }
  });
}

const WAVE_START_TIMEOUT_MS = 14000;
const MAX_WAVE_START_SKIPS = 3;
const START_IDLE_MS = 9000;
const START_LIMIT_MS = 22000;
const BUFFER_IDLE_MS = 35000;
let startupBegan: number | undefined;
let startupBufferedEnd = 0;
let waveStartTimer: number | undefined;
let consecutiveWaveSkips = 0;
let waveHasPlayed = false;
let streamDiagnosis: AbortController | undefined;
let recoveryTimer: number | undefined;
let recoveryAttempts = 0;
let resumeOnConnection = false;
let lastAudioProgress = Date.now();
let recoveredFrom = 0;
let waveReadiness: { context: string; tracks: ReadonlyMap<string, WaveReadiness> } | undefined;
function cancelRecovery() {
  startupBegan = undefined;
  window.clearTimeout(waveStartTimer);
  waveStartTimer = undefined;
  streamDiagnosis?.abort();
  streamDiagnosis = undefined;
  window.clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
  resumeOnConnection = false;
}
function beginStartup() {
  startupBegan = Date.now();
  startupBufferedEnd = 0;
  lastAudioProgress = startupBegan;
}
function armWaveStart(a: HTMLAudioElement) {
  if (waveHasPlayed || !state.context.startsWith('wave:') || waveStartTimer !== undefined) return;
  waveStartTimer = window.setTimeout(() => {
    if (audio !== a || !state.track || (state.phase !== 'resolving' && state.phase !== 'loading')) {
      waveStartTimer = undefined;
      return;
    }
    if (!navigator.onLine) { recoverStream(a); return; }
    if (!skipUnavailableWaveTrack()) {
      stopFailedStream(a, 'Источник не ответил вовремя. Повтори попытку или выбери другой трек.');
    }
  }, WAVE_START_TIMEOUT_MS);
}
function skipUnavailableWaveTrack(): boolean {
  if (!state.context.startsWith('wave:') || !navigator.onLine || consecutiveWaveSkips >= MAX_WAVE_START_SKIPS ||
      !state.track || !hasNext(state)) return false;
  const ready = waveReadiness?.context === state.context
    ? state.queue.findIndex((track, index) => index > state.index && waveReadiness?.tracks.get(track.ref) === 'ready')
    : -1;
  if (ready === -1 && waveStartTimer === undefined) return false;
  consecutiveWaveSkips++;
  playbackDiagnostic('Ошибка');
  toast(`«${state.track.title}» сейчас недоступен. Включаем следующий трек.`);
  reportEnd(false, true);
  start(state.queue, ready === -1 ? state.index + 1 : ready);
  return true;
}
function stopFailedStream(a: HTMLAudioElement, message: string) {
  playbackDiagnostic('Ошибка');
  cancelRecovery();
  resolving?.abort();
  resolving = null;
  reportEnd(false, true);
  finishFade();
  set({ phase: 'error', error: message, recovering: false });
  a.pause();
  a.removeAttribute('src');
  a.load();
}
let lightStream = false;

function reopenStream(a: HTMLAudioElement) {
  if (audio !== a || !state.track) return;
  pendingSeek = Math.max(0, state.position);
  recoveredFrom = pendingSeek;
  playbackDiagnostic('Повтор загрузки');
  if (!waveHasPlayed) {
    if (startupBegan === undefined) beginStartup();
    startupBufferedEnd = 0;
  }
  a.src = state.track.public_stream ? state.track.public_stream + '?retry=' + Date.now() :
    listenStreamUrl(state.track.ref, lightStream) + '&retry=' + Date.now();
  lastAudioProgress = Date.now();
  set({ phase: 'loading', error: null, recovering: true });
  armWaveStart(a);
  play(a);
}
// Media elements report both HTTP failures and unsupported audio as error 4.
// Check the same stream with a one-byte range before deciding whether to retry.
async function diagnoseStream(a: HTMLAudioElement, mediaCode = 4) {
  if (streamDiagnosis || recoveryTimer !== undefined) return;
  if (!navigator.onLine) { recoverStream(a, 2); return; }
  const ctl = new AbortController();
  streamDiagnosis = ctl;
  const timeout = window.setTimeout(() => ctl.abort(), 12000);
  set({ phase: 'loading', error: null, recovering: true });
  lastAudioProgress = Date.now();
  let code = mediaCode;
  let status: number | undefined;
  let detail: string | undefined;
  try {
    const response = await fetch(a.src, {
      headers: { Range: 'bytes=0-0', 'X-QQMusic-Prefetch': '1' },
      cache: 'no-store', credentials: 'same-origin', signal: ctl.signal,
    });
    status = response.status;
    const reason = response.headers.get('X-QQMusic-Listen-Error') ?? response.headers.get('X-QQMusic-Share-Error');
    playbackDiagnostic('Ответ сервера', undefined, undefined, { status, code: reason });
    const unavailable = reason === 'full_unavailable';
    if (unavailable || response.status === 404 || response.status === 410) code = 4;
    else if (response.status === 408 || response.status === 429 || response.status >= 500) code = 2;
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      detail = typeof body?.detail === 'string' ? body.detail : `Сервер не отдал аудио (HTTP ${response.status}).`;
    }
    // Cancel even when the upstream answers 200 and ignores Range.
    else void response.body?.cancel().catch(() => {});
  } catch {
    if (streamDiagnosis === ctl) playbackDiagnostic('Запрос не завершён');
    code = 2;
  } finally {
    window.clearTimeout(timeout);
  }
  if (streamDiagnosis !== ctl) return;
  streamDiagnosis = undefined;
  if (status === 401 || status === 403) {
    stopFailedStream(a, detail || 'Сервер отклонил запрос аудио.');
    return;
  }
  recoverStream(a, code, detail);
}
function recoverStream(a: HTMLAudioElement, code = 2, detail?: string) {
  if (audio !== a || !state.track || recoveryTimer !== undefined) return;
  finishFade();
  if (Number.isFinite(a.currentTime) && a.currentTime > state.position && !pendingSeek) set({ position: a.currentTime });
  if (played?.started) { accrue(played); played.anchor = null; checkpoint(); }
  if (!navigator.onLine) {
    cancelRecovery();
    resumeOnConnection = true;
    playbackDiagnostic('Нет сети');
    set({ phase: 'error', error: playbackError(code, false), recovering: false });
    return;
  }
  const delay = code === 2 ? recoveryDelay(recoveryAttempts) : null;
  if (delay !== null) {
    recoveryAttempts++;
    set({ phase: 'loading', error: null, recovering: true });
    recoveryTimer = window.setTimeout(() => { recoveryTimer = undefined; reopenStream(a); }, delay);
  } else {
    if (skipUnavailableWaveTrack()) return;
    stopFailedStream(a, detail || playbackError(code, true));
  }
}
window.addEventListener('online', () => {
  if (resumeOnConnection && audio && state.track) {
    resumeOnConnection = false;
    reopenStream(audio);
  }
});
function watchStartup() {
  const a = audio;
  if (!a || !state.track || (state.phase !== 'loading' && state.phase !== 'resolving')) return;
  const now = Date.now();
  const idle = now - lastAudioProgress;
  if (startupBegan !== undefined && !state.context.startsWith('wave:')) {
    if (!navigator.onLine) {
      recoverStream(a);
      return;
    }
    const expired = now - startupBegan >= START_LIMIT_MS;
    if (!expired && (idle < START_IDLE_MS || streamDiagnosis || recoveryTimer !== undefined)) return;
    if (!expired && recoveryAttempts === 0) {
      recoveryAttempts++;
      reopenStream(a);
      return;
    }
    stopFailedStream(a, 'Трек не успел загрузиться. Повторите попытку или включите следующий.');
  } else if (startupBegan === undefined && idle >= BUFFER_IDLE_MS && !streamDiagnosis) {
    lastAudioProgress = now;
    recoverStream(a);
  }
}
window.setInterval(watchStartup, 1000);

/** Keep the same media element across tracks to preserve permission to play. */
let fadingTail: HTMLAudioElement | null = null;
let fadeTimer: number | undefined;
function finishFade() {
  window.clearTimeout(fadeTimer); fadeTimer = undefined;
  if (fadingTail) { fadingTail.pause(); fadingTail.removeAttribute('src'); fadingTail.load(); releaseEffects(fadingTail); fadingTail = null; }
  if (audio) { fadeLevel(audio, 1); audio.volume = state.volume; }
}
function start(queue: readonly ListenTrack[], index: number, position = 0, autoplay = true, fading = false, defer = false) {
  deferredResume = defer;
  if (autoplay) markResumeActivity();
  else { sharedResume = false; resumeGeneration++; }
  cancelRecovery();
  recoveryAttempts = 0;
  waveHasPlayed = false;
  lastAudioProgress = Date.now();
  if (!fading) finishFade();
  stopPreview();
  const track = queue[index];
  const a = el();
  if (fading) fadeLevel(a, 0);
  reportEnd();
  // a recommendation of the smart shuffle reports under its session, the playlist's own songs under their list
  played = track.public_stream ? null : { ref: track.ref, context: track.rec ? `smart:${track.rec.session}` : listContext, launch: listLaunch, started: false, playbackId: newEventId(), listenedMs: 0, anchor: null, account: listeningAccount() };
  resolving?.abort();
  const ctl = new AbortController();
  resolving = ctl;
  pendingSeek = position;
  beginPlaybackDiagnostic(track.nd_song_id || track.ref.startsWith('nd:') ? 'library' : 'unknown');
  set({ track, queue, index, context: listContext, phase: autoplay ? 'resolving' : 'paused', recovering: false, info: null, error: null, position, duration: track.duration_s ?? 0 });
  if (defer) {
    a.pause();
    a.removeAttribute('src');
    a.load();
    mediaSession(track);
    return;
  }
  lightStream = wantsLightAudio(a);
  a.src = track.public_stream ?? listenStreamUrl(track.ref, lightStream);
  if (autoplay) {
    beginStartup();
    armWaveStart(a);
    play(a);
  } else {
    mediaSession(track);
    a.load();
  }
  if (track.public_stream) return;
  prefetchNext();
  api.listen(track.ref, ctl.signal).then(
    (info) => {
      if (resolving !== ctl) return;
      playbackDiagnostic('Источник выбран', info.kind === 'library' ? 'library' : 'external', info.provider);
      set({ info, duration: info.kind === 'preview' ? (info.duration_s ?? 30) : state.duration });
      reportStart();
    },
    (e: unknown) => {
      if (isAbort(e) || resolving !== ctl) return;
      if (e instanceof ApiError) playbackDiagnostic('Ответ сервера', undefined, undefined, { status: e.status, code: e.code });
      // The audio may already be playing: metadata and media are independent requests.
      if (state.phase === 'playing') return;
      if (e instanceof ApiError && e.code === 'full_unavailable' && state.phase !== 'paused') {
        if (!skipUnavailableWaveTrack()) stopFailedStream(a, errorMessage(e));
        return;
      }
      if (streamDiagnosis || recoveryTimer !== undefined ||
        (e instanceof ApiError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500))) return;
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        stopFailedStream(a, errorMessage(e));
        return;
      }
      if (state.phase === 'resolving' && skipUnavailableWaveTrack()) return;
      cancelRecovery();
      if (!navigator.onLine) { if (state.phase !== 'paused') recoverStream(a); a.pause(); return; }
      playbackDiagnostic('Ошибка');
      set({ phase: 'error', error: errorMessage(e), recovering: false });
      finishFade();
      a.pause();
    },
  );
}

/** The Hub opens the picked file only when the stream asks for it, and moves on to the next file if it doesn't
 * open: once sound plays, the source shown is asked for again (the Hub has it in memory). */
let refreshed: string | null = null;
function refreshInfo() {
  const ref = state.track?.ref;
  if (!ref || refreshed === ref || state.info?.kind !== 'full') return;
  refreshed = ref;
  api.listen(ref).then(
    (info) => state.track?.ref === ref && set({ info }),
    () => {},
  );
}

/** Asks the Hub to pick the next track's file now (it remembers the pick), so it starts at once. */
function prefetchNext() {
  if (state.track?.public_stream) return;
  const connection = (navigator as Navigator & {connection?: {saveData?: boolean; effectiveType?: string}}).connection;
  const enabled = (() => { try { return clientStorage.getItem('qqmusic-warm') !== 'off'; } catch { return true; } })();
  const warm = enabled && !connection?.saveData && !['2g','slow-2g'].includes(connection?.effectiveType ?? '');
  const upcoming = state.queue.slice(state.index + 1, state.index + 3);
  if (!upcoming.length && state.repeat === 'all' && !onWave() && state.queue.length > 1) upcoming.push(state.queue[0]);
  const refs = warm ? upcoming.filter(track => !track.public_stream).map(track => track.ref) : [];
  const current = state.track?.ref;
  window.clearTimeout(prepareTimer);
  // Fast skips should move the window once, and keep the warm copy now being played.
  prepareTimer = window.setTimeout(() => {
    void request('POST', '/api/listen/prepare', { json: { refs, current } }).catch(() => {});
  }, 180);
}

// --- tracks on screen -------------------------------------------------------------------------------------

/** Rows of catalog tracks currently on (or just below) the screen. */
const onScreen = new Map<Element, string>();
let screenObserver: IntersectionObserver | null = null;
let sendTimer: ReturnType<typeof setTimeout> | undefined;
let lastSent = '';
let firstRef: string | null = null;
const SEND_DELAY_MS = 300;

function observer(): IntersectionObserver | null {
  if (screenObserver || typeof IntersectionObserver === 'undefined') return screenObserver;
  screenObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const ref = (e.target as HTMLElement).dataset.listenRef;
        if (e.isIntersecting && ref) onScreen.set(e.target, ref);
        else onScreen.delete(e.target);
      }
      scheduleSend();
    },
    { rootMargin: '0px 0px 25% 0px' }, // a little ahead of scrolling down
  );
  return screenObserver;
}

function scheduleSend(now = false) {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(sendOnScreen, now ? 0 : SEND_DELAY_MS);
}

/** Tells the Hub which tracks are on screen, top first (a touched one first of all); it drops the rest. */
function sendOnScreen() {
  const rows = [...onScreen].map(([el, ref]) => ({ ref, top: el.getBoundingClientRect().top }));
  rows.sort((a, b) => a.top - b.top);
  const refs = [...new Set([...(firstRef && rows.some((r) => r.ref === firstRef) ? [firstRef] : []), ...rows.map((r) => r.ref)])];
  const key = refs.join('|');
  if (key === lastSent) return;
  lastSent = key;
  api.listenPrefetch(refs).catch(() => {
    lastSent = ''; // try again with the next change
  });
}

/** Watches a catalog track's row: while it is on screen, the Hub picks its file in the background. Returns the
 * cleanup for an effect. */
export function watchOnScreen(el: HTMLElement, ref: string): () => void {
  const o = observer();
  if (!o) return () => {};
  el.dataset.listenRef = ref;
  o.observe(el);
  return () => {
    o.unobserve(el);
    if (onScreen.delete(el)) scheduleSend();
  };
}

/** A finger is down on this track: it goes first in the Hub's background picks (the tap itself comes ~0.1–0.3 s
 * later). Not a pick of its own: a touch that turns into a scroll costs nothing extra. */
export function touchTrack(ref: string) {
  if (firstRef === ref) return;
  firstRef = ref;
  scheduleSend(true);
}

let previewAudio: HTMLAudioElement | null = null;
let previewRef: string | null = null;
const previewSubscribers = new Set<() => void>();
const notifyPreview = () => { for (const fn of previewSubscribers) fn(); };
export function usePreview(ref: string | null | undefined) {
  return useSyncExternalStore((fn) => { previewSubscribers.add(fn); return () => { previewSubscribers.delete(fn); }; }, () => !!ref && previewRef === ref, () => false);
}
export function stopPreview() {
  if (!previewAudio) return;
  previewAudio.pause();
  previewAudio.removeAttribute('src');
  previewAudio.load();
  previewAudio = null;
  previewRef = null;
  notifyPreview();
}
window.addEventListener(NATIVE_PLAYING_EVENT, stopPreview);
window.addEventListener('pagehide', stopPreview);
export function playPreview(ref: string) {
  if (!ref.startsWith('dz:')) return;
  if (previewRef === ref) return stopPreview();
  stopPreview();
  pause();
  pauseNative();
  const a = new Audio(listenPreviewUrl(ref));
  previewAudio = a;
  previewRef = ref;
  notifyPreview();
  const finish = () => { if (previewAudio === a) stopPreview(); };
  a.addEventListener('ended', finish);
  a.addEventListener('error', () => {
    if (previewAudio === a) { finish(); toast('Не удалось воспроизвести превью', 'error'); }
  });
  a.play().catch((e: unknown) => {
    if (previewAudio === a) { finish(); if ((e as Error)?.name !== 'AbortError') toast('Не удалось воспроизвести превью', 'error'); }
  });
}

/** Tap on a catalog track: starts it (with `queue`, the list it belongs to, playing on after it), or
 * pauses/resumes it if it is the current one. `origin` — where the list was launched (by default by `context`). */

export function listen(track: ListenTrack, queue?: readonly ListenTrack[], context?: string, origin?: LaunchOrigin) {
  if (state.track?.ref === track.ref && state.phase !== 'error') return toggle();
  startList(track, queue, context, origin);
}

function startList(track: ListenTrack, queue?: readonly ListenTrack[], context?: string, origin?: LaunchOrigin) {
  consecutiveWaveSkips = 0;
  listContext = context ?? routeContext();
  listLaunch = newLaunch(listContext, origin);
  const list = queue?.some((t) => t.ref === track.ref) ? queue : [track];
  const at = list.findIndex((t) => t.ref === track.ref);
  smartHooks?.listStarted(listContext); // the previous list's smart session is over; this list may have its own
  // shuffle stays on for the next list: the tapped track first, the rest in random order
  if (state.shuffle && !listContext.startsWith('wave:') && list.length > 1) {
    unshuffled = list;
    set({ smart: false });
    start([list[at], ...shuffled(list.filter((_, i) => i !== at))], 0);
    // the smart shuffle chosen and this list is a playlist / «Понравившиеся»: the Hub orders it and puts recommendations
    // in, a moment after the tapped track has started (the plain shuffle plays until then)
    if (smartChosen && smartHooks?.canStart()) {
      set({ smart: true });
      smartHooks.begin(list, list[at]);
    }
  } else {
    unshuffled = null;
    set({ smart: false });
    start(list, at);
  }
}

/** «Слушать» of a whole list: from its first track (with shuffle on, a random one). `shuffle` sets the mode. */
export function startSharedListening(list: readonly ListenTrack[]) {
  if (!list.length) return;
  listContext = 'shared';
  listLaunch = newLaunch(listContext);
  unshuffled = null;
  smartHooks?.listStarted(listContext);
  set({ smart: false });
  start(list, 0);
}

export function listenAll(list: readonly ListenTrack[], opts: { shuffle?: boolean; context?: string; origin?: LaunchOrigin } = {}) {
  if (!list.length) return;
  if (opts.shuffle !== undefined) setModes({ shuffle: opts.shuffle });
  // starts over even when the first track is the one playing (listen() would pause it)
  startList(state.shuffle ? list[Math.floor(Math.random() * list.length)] : list[0], list, opts.context, opts.origin);
}

// --- the queue: shuffle, repeat, «Играть следующим», «В очередь» -----------------------------------------

/** The queue in its own order while shuffle is on (tracks added since go after it when shuffle is turned off). */
let unshuffled: readonly ListenTrack[] | null = null;

const SESSION_KEY = 'qqmusic-listen-session:';
let sessionAccount: number | null = null;
let lastSaved = 0;

interface SavedSession {
  version: 1;
  queue: ListenTrack[];
  index: number;
  context: string;
  /** the list's launch: a reload goes on with the same one */
  launch?: Launch;
  position: number;
  autoplay: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Indices retain object identity, including duplicate tracks, after JSON serialization. */
  originalOrder: number[] | null;
  smart?: boolean;
}

function persistListening(force = false) {
  const now = Date.now();
  if (sessionAccount === null || (!force && now - lastSaved < 10_000) || state.queue.some(track => track.public_stream)) return;
  lastSaved = now; // Rate-limit attempts even when the browser quota has been exhausted.
  try {
    const key = SESSION_KEY + sessionAccount;
    if (!state.track) clientStorage.removeItem(key);
    else {
      const indices = new Map<ListenTrack, number>();
      if (unshuffled) state.queue.forEach((track, i) => { if (!indices.has(track)) indices.set(track, i); });
      const saved: SavedSession = {
        version: 1, queue: [...state.queue], index: state.index, context: state.context, launch: listLaunch,
        position: state.position, autoplay: listenBusy(), shuffle: state.shuffle, smart: state.smart, repeat: state.repeat,
        originalOrder: unshuffled?.flatMap((t) => { const i = indices.get(t); return i === undefined ? [] : [i]; }) ?? null,
      };
      clientStorage.setItem(key, JSON.stringify(saved));
    }
  } catch { /* Playback remains available when storage is full or disabled. */ }
}

/** Restore only after /me confirms the account. Native Android playback owns its own session. */
export function restoreListening(account: number | null, preserveShared = false) {
  if (sessionAccount === account) return;
  if (sessionAccount !== null) stopListening();
  resetPlaybackDiagnostics();
  sessionAccount = account;
  if (account === null || canPlayAll() || (preserveShared && state.track?.public_stream)) return;
  try {
    const saved = JSON.parse(clientStorage.getItem(SESSION_KEY + account) ?? 'null') as SavedSession | null;
    const validTrack = (t: ListenTrack) => t && typeof t.ref === 'string' && !!t.ref && typeof t.title === 'string' && typeof t.artist === 'string';
    if (!saved || saved.version !== 1 || !Array.isArray(saved.queue) || !saved.queue.length || !saved.queue.every(validTrack)
      || !Number.isInteger(saved.index) || saved.index < 0 || saved.index >= saved.queue.length
      || typeof saved.context !== 'string' || !Number.isFinite(saved.position) || saved.position < 0) return;
    unshuffled = Array.isArray(saved.originalOrder) && saved.originalOrder.every((i) => Number.isInteger(i) && i >= 0 && i < saved.queue.length)
      ? saved.originalOrder.map((i) => saved.queue[i]) : null;
    listContext = saved.context;
    listLaunch = saved.launch && typeof saved.launch.id === 'string' && saved.launch.id
      ? { id: saved.launch.id, origin: typeof saved.launch.origin === 'string' ? saved.launch.origin : null }
      : newLaunch(saved.context);
    set({ shuffle: saved.shuffle === true, smart: saved.smart === true, repeat: saved.repeat === 'all' || saved.repeat === 'one' ? saved.repeat : 'off' });
    const current = saved.queue[saved.index];
    const history = listContext.startsWith('wave:')
      ? [...uniqueWaveTracks(saved.queue.slice(0, saved.index), [current]), current] : saved.queue.slice(0, saved.index + 1);
    const upcoming = listContext.startsWith('wave:') ? uniqueWaveTracks(saved.queue.slice(saved.index + 1), history)
      : saved.queue.slice(saved.index + 1);
    start([...history, ...upcoming], history.length - 1, saved.position, false, false, true);
    smartHooks?.restored();
  } catch { /* Ignore an incomplete or obsolete snapshot. */ }
}

const onWave = () => state.context.startsWith('wave:');

export function shuffled<T>(list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function setModes(patch: Partial<Pick<ListenState, 'shuffle' | 'repeat'>>) {
  set(patch);
  if (!state.shuffle) smartChosen = false;
  try {
    clientStorage.setItem(MODES_KEY, JSON.stringify({ shuffle: state.shuffle, smart: smartChosen, repeat: state.repeat }));
  } catch {
    /* the modes are just not remembered */
  }
}

/** On: the tracks after the current one go in random order; off: back to the list's own order (a smart shuffle ends:
 * its recommendations leave the queue). */
export function setShuffle(on: boolean) {
  const wasSmart = state.smart;
  if (!on) smartChosen = false;
  setModes({ shuffle: on });
  if (wasSmart && !on) {
    smartHooks?.end();
    set({ smart: false });
  }
  if (!state.track || onWave()) return;
  const current = state.queue[state.index];
  if (on) {
    if (wasSmart) return;
    unshuffled = state.queue;
    set({ queue: [current, ...shuffled(state.queue.filter((_, i) => i !== state.index))], index: 0 });
  } else {
    const base = unshuffled ?? state.queue;
    const own = state.queue.filter((t) => !t.rec);
    let queue: readonly ListenTrack[];
    if (current.rec) {
      // a recommendation plays now: what is left of the list goes on after it, in the list's own order
      const left = new Set(state.queue.slice(state.index + 1).filter((t) => !t.rec));
      queue = [current, ...base.filter((t) => left.has(t)), ...[...left].filter((t) => !base.includes(t))];
    } else {
      queue = [...base.filter((t) => own.includes(t)), ...own.filter((t) => !base.includes(t))];
    }
    unshuffled = null;
    set({ queue, index: Math.max(0, queue.indexOf(current)) });
  }
  prefetchNext();
}

/** The shuffle button: off → shuffle → smart shuffle (only where the playing list can have one: a playlist or
 * «Понравившиеся», and the setting on) → off. */
export function cycleShuffle() {
  if (onWave()) return;
  if (!state.shuffle) return setShuffle(true);
  if (state.smart) return setShuffle(false);
  if (state.track && smartHooks?.canStart()) {
    smartChosen = true;
    setModes({});
    set({ smart: true });
    smartHooks.begin((unshuffled ?? state.queue).filter((t) => !t.rec), state.queue[state.index]);
    return;
  }
  setShuffle(false);
}

/** The smart shuffle's own calls (`lib/smartShuffle.ts` registers them). */
export interface SmartHooks {
  /** a new list was started: its screen's smart context (a playlist, «Понравившиеся») is noted, an old session ends */
  listStarted(context: string): void;
  /** the playing list can have a smart shuffle (and the setting is on) */
  canStart(): boolean;
  /** asks the Hub for the order and the recommendations of `list` (its own order) with `current` playing */
  begin(list: readonly ListenTrack[], current: ListenTrack): void;
  /** the smart shuffle is over: the session is dropped (the caller deals with the queue) */
  end(): void;
  /** the page restored its queue: a session of its recommendations goes on */
  restored(): void;
}
let smartHooks: SmartHooks | null = null;
export function registerSmart(hooks: SmartHooks) {
  smartHooks = hooks;
}

/** The smart shuffle chosen (the last choice of the button); `smart` of the state is whether the playing list has it. */
export function useSmartChosen(): boolean {
  return useSyncExternalStore(subscribeListening, () => smartChosen);
}

/** The Hub did not answer or the session is over: the plain shuffle goes on. */
export function endSmart() {
  if (state.smart) set({ smart: false });
}

/** Recommendations into the queue, each right after the own song it names (not behind the player). */
export function insertAfterOwn(items: ReadonlyArray<{ after: string; track: ListenTrack }>) {
  if (!state.track || !items.length) return;
  const queue = [...state.queue];
  let added = 0;
  for (const { after, track } of items) {
    if (queue.some((t) => t.ref === track.ref)) continue;
    const i = queue.findIndex((t) => !t.rec && idOf(t) === after);
    if (i < 0 || i < state.index) continue;
    queue.splice(i + 1, 0, track);
    added++;
  }
  if (!added) return;
  set({ queue });
  if (state.phase === 'ended' && hasNext(state)) start(state.queue, state.index + 1);
  else if (state.phase !== 'error') prefetchNext();
}

/** «+»: the recommendation became the list's own song (no ✨ any more). */
export function markOwn(ref: string) {
  if (!state.queue.some((t) => t.ref === ref && t.rec)) return;
  const queue = state.queue.map((t) => (t.ref === ref && t.rec ? { ...t, rec: null } : t));
  set({ queue, track: queue[state.index] ?? state.track });
}

/** off → all → one → off. */
export function cycleRepeat() {
  setModes({ repeat: state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off' });
  prefetchNext();
}

/** «Играть следующим»: right after the current track (when nothing plays, they start now). */
export function playNext(tracks: readonly ListenTrack[]) {
  if (!tracks.length) return;
  if (!state.track) return listen(tracks[0], tracks);
  const added = tracks.map((t) => ({ ...t })); // own objects: the same track may be in the queue twice
  set({ queue: [...state.queue.slice(0, state.index + 1), ...added, ...state.queue.slice(state.index + 1)] });
  prefetchNext();
}

/** «Добавить в очередь»: after the last track (when nothing plays, they start now). */
export function addToQueue(tracks: readonly ListenTrack[]) {
  if (!tracks.length) return;
  if (!state.track) return listen(tracks[0], tracks);
  const ended = state.phase === 'ended';
  set({ queue: [...state.queue, ...tracks.map((t) => ({ ...t }))] });
  if (ended) start(state.queue, state.index + 1);
  else prefetchNext();
}

/** Takes a track that is not the current one out of the queue. */
export function removeFromQueue(index: number) {
  if (index === state.index || index < 0 || index >= state.queue.length) return;
  const { queue, context } = state;
  const launchId = listLaunch.id;
  const removed = queue[index];
  const before = queue[index - 1];
  const after = queue[index + 1];
  set({ queue: queue.filter((_, i) => i !== index), index: index < state.index ? state.index - 1 : state.index });
  prefetchNext();
  return () => {
    if (!state.track || state.context !== context || listLaunch.id !== launchId ||
      state.queue.includes(removed) || (onWave() && state.queue.some(t => t.ref === removed.ref))) return false;
    const nextIndex = after ? state.queue.indexOf(after) : -1;
    const prevIndex = before ? state.queue.indexOf(before) : -1;
    const insertAt = nextIndex >= 0 ? nextIndex : prevIndex >= 0 ? prevIndex + 1 : Math.min(index, state.queue.length);
    set({ queue: [...state.queue.slice(0, insertAt), removed, ...state.queue.slice(insertAt)],
      index: insertAt <= state.index ? state.index + 1 : state.index });
    prefetchNext();
    return true;
  };
}

/** Moves a track of the queue to another place (the current one too). */
export function moveInQueue(from: number, to: number) {
  const result=reorderQueue(state.queue,state.index,from,to);
  set({queue:result.queue,index:result.current});
  prefetchNext();
}

/** A tap on a track of the queue: it plays now, the queue stays as it is. */
export function playQueueAt(index: number) {
  if (index === state.index) return toggle();
  if (index >= 0 && index < state.queue.length) start(state.queue, index);
}

/** More tracks of a list were loaded (search results): if it is the list playing, it plays on through them too. */
export function extendQueue(list: readonly ListenTrack[]) {
  const q = state.queue;
  // the playing queue is the list as it was: the same refs in the same order
  if (!state.track || list.length <= q.length || q.some((t, i) => t.ref !== list[i].ref)) return;
  set({ queue: [...q, ...list.slice(q.length)] });
  if (state.phase !== 'error' && state.phase !== 'ended') prefetchNext();
}

/** The tracks after the current one are replaced (the Hub picked «Моя волна» anew, `lib/wave.ts`). A queue that ran
 * out meanwhile plays on. */
export function replaceUpcoming(list: readonly ListenTrack[], readiness?: ReadonlyMap<string, WaveReadiness>) {
  if (!state.track) return;
  const ended = state.phase === 'ended';
  const history = state.queue.slice(0, state.index + 1);
  if (onWave()) {
    if (readiness) waveReadiness = { context: state.context, tracks: readiness };
    const old = state.queue.slice(state.index + 1);
    const candidates = uniqueWaveTracks([...list, ...old], history);
    const upcoming = (readiness ? prioritizeWaveTracks(candidates, readiness) : candidates)
      .slice(0, Math.max(list.length, old.length));
    if (upcoming.length !== old.length || upcoming.some((track, i) => track !== old[i])) {
      set({ queue: [...history, ...upcoming] });
    } else if (!ended) return;
  } else {
    set({ queue: [...history, ...list] });
  }
  // Only resume an exhausted wave once the next track has passed the check.
  if (ended && hasNext(state) && (!readiness || readiness.get(state.queue[state.index + 1].ref) === 'ready')) {
    start(state.queue, state.index + 1);
  } else if (state.phase !== 'error') prefetchNext();
}

export const hasNext = (s: ListenState) => s.index + 1 < s.queue.length;
export const hasPrev = (s: ListenState) => s.index > 0;

/** Plays the next track of the queue; false at its end. */
export function next(): boolean {
  if (hasNext(state)) start(state.queue, state.index + 1);
  else if (state.repeat === 'all' && state.track && !onWave()) start(state.queue, 0);
  else return false;
  return true;
}

export function previousTrack(): boolean {
  if (!hasPrev(state)) return false;
  start(state.queue, state.index - 1);
  return true;
}

/** ⏮: back to the start of the track, or (near its start) the previous track. */
export function prev() {
  if ((state.position < RESTART_AFTER_S || state.phase === 'error') && previousTrack()) return;
  if (state.track) {
    seek(0);
    if (state.phase === 'ended' || state.phase === 'paused') resume();
  }
}

export function toggle() {
  if (state.phase === 'playing' || state.phase === 'loading' || state.phase === 'resolving') pause();
  else resume();
}

function resume() {
  const a = audio;
  const track = state.track;
  if (!a || !track) return;
  if (deferredResume) return start(state.queue, state.index, state.position);
  markResumeActivity();
  if (state.phase === 'error' || a.error) {
    consecutiveWaveSkips = 0;
    return start(state.queue, state.index, state.position);
  }
  if (state.phase === 'ended') return start(state.queue, state.index);
  lastAudioProgress = Date.now();
  if (!waveHasPlayed) beginStartup();
  set({ phase: state.info || state.position ? 'loading' : 'resolving' });
  armWaveStart(a);
  play(a);
}

export function pause() {
  const recovering = resumeOnConnection || recoveryTimer !== undefined;
  cancelRecovery();
  if (recovering && state.phase === 'error') { set({ phase: 'paused', error: null }); return; }
  finishFade();
  if (!audio || !state.track || state.phase === 'error' || state.phase === 'ended') return;
  recordBackgroundAudio(audio, 'pause-command');
  audio.pause();
  set({ phase: 'paused', recovering: false });
}

export function setVolume(volume: number) {
  if (!Number.isFinite(volume)) return;
  const value = Math.max(0, Math.min(1, volume));
  if (audio) audio.volume = value;
  if (fadingTail) fadingTail.volume = value;
  set({ volume: value });
  try { clientStorage.setItem(VOLUME_KEY, String(value)); } catch { /* storage is optional */ }
}

export function seek(seconds: number) {
  finishFade();
  if (!audio || !state.track || !Number.isFinite(seconds)) return;
  markResumeActivity();
  if (audio.readyState === HTMLMediaElement.HAVE_NOTHING) pendingSeek = Math.max(0, seconds);
  else { pendingSeek = 0; audio.currentTime = seconds; }
  set({ position: seconds });
  persistListening(true);
}

/** Stops and hides the player. */
export function stopListening() {
  resumeGeneration++;
  deferredResume = false;
  sharedResume = false;
  cancelRecovery();
  finishFade();
  void request('POST','/api/listen/prepare',{json:{refs:[]}}).catch(()=>{});
  reportEnd();
  resolving?.abort();
  resolving = null;
  window.clearTimeout(prepareTimer);
  pendingSeek = 0;
  if (audio) {
    recordBackgroundAudio(audio, 'stop-command');
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  releaseBackgroundAudio();
  unshuffled = null;
  smartHooks?.end();
  set({ track: null, queue: [], index: 0, info: null, error: null, phase: 'paused', position: 0, duration: 0, smart: false });
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  if (titleBeforePlayback !== undefined) {
    document.title = titleBeforePlayback;
    titleBeforePlayback = undefined;
  }
}

/** Queues one catalog track (the Hub downloads the file that was listened to, if any). */
export async function downloadRef(ref: string): Promise<boolean> {
  const r = await startDownload({ track_refs: [ref] });
  if (r) markQueued(ref);
  return !!r;
}

/** A download of this catalog track was queued elsewhere: rows show «качается». */
export function markQueued(ref: string) {
  set({ downloads: new Map(state.downloads).set(ref, 'queued') });
}

/** The app's player queued a download of a catalog track: «Скачать в библиотеку» — rows show «качается»; its ♥
 * (`star`) — only the ♥ shows it (`lib/stars.ts`). */
export const HUB_DOWNLOAD_EVENT = 'qqmusic:hub-download';

window.addEventListener(HUB_DOWNLOAD_EVENT, (e) => {
  const d = (e as CustomEvent<{ ref?: string; star?: boolean }>).detail;
  if (d?.ref && !d.star) markQueued(d.ref);
});

hubEvents.on('download', (d) => {
  const ref = d.track_ref;
  // a download queued only for ♥ is never «качается», but once imported the track is in the library
  if (ref && d.star && d.status === 'done' && state.downloads.get(ref) !== 'done') {
    set({ downloads: new Map(state.downloads).set(ref, 'done') });
    return;
  }
  if (!ref || state.downloads.get(ref) !== 'queued') return;
  const next = new Map(state.downloads);
  if (d.status === 'done') next.set(ref, 'done');
  else if (d.status === 'failed' || d.status === 'cancelled' || d.status === 'needs_review') next.delete(ref);
  else return;
  set({ downloads: next });
});

let titleBeforePlayback: string | undefined;

function publishNowPlaying(track: ListenTrack) {
  // Some Safari versions show the document title while the system media card is being activated.
  if (usesNativeAudio()) {
    titleBeforePlayback ??= document.title;
    document.title = [track.title, track.artist].filter(Boolean).join(' — ') || titleBeforePlayback;
  }
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;

  const artwork: MediaImage[] = [];
  for (const src of new Set([track.cover_url, track.cover_small_url])) {
    if (!src) continue;
    try {
      const url = new URL(src, location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') artwork.push({ src: url.href });
    } catch { /* an invalid cover must not block title and artist */ }
  }
  artwork.push({ src: new URL('/icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' });
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: track.album, artwork });
  } catch { /* a Media Session implementation can reject metadata; playback still works */ }
}

/** Lock screen / headset controls in a phone browser (the app's WebView ignores them). */
function mediaSession(track: ListenTrack) {
  publishNowPlaying(track);
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const action = (name: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try { ms.setActionHandler(name, handler); } catch { /* Unsupported actions must not disable other controls. */ }
  };
  action('play', resume);
  action('pause', pause);
  action('seekbackward', null);
  action('seekforward', null);
  action('seekto', (d) => d.seekTime !== undefined && seek(d.seekTime));
  action('nexttrack', hasNext(state) || state.repeat === 'all' ? () => void next() : null);
  action('previoustrack', prev);
}


/** Explicitly continue a saved device queue, preserving its order and selected position. */
export function resumeRemote(queue: readonly ListenTrack[], index: number, position: number,
  { autoplay = true, context = 'other' }: { autoplay?: boolean; context?: string } = {}) {
  if (!queue.length || index < 0 || index >= queue.length) return;
  listContext = context;
  listLaunch = newLaunch(context);
  unshuffled = null;
  smartHooks?.listStarted(context);
  set({ smart: false });
  start(queue, index, position, autoplay, false, !autoplay);
}
export const listeningDevice = () => deviceId;
