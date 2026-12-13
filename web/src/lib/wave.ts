import { clientStorage } from './storage';
import { uniqueWaveTracks, type WaveReadiness } from './waveQueue';
import { useSyncExternalStore } from 'react';
import { ApiError, api, request } from '../api/client';
import type { PlayEventIn, WaveOrigin, WaveOut, WaveSeedIn, WaveTrackOut } from '../api/types';
import { EMBEDDED } from './embedded';
import { isResumeDeferred, getListenState, listenAll, replaceUpcoming, subscribeListening, type ListenTrack } from './listen';
import { canPlayAll, canPlayWave, playWave } from './player';
import { onPlayEvent } from './plays';
import { toast, toastError } from './ui';
import { musicSettings, type RadioMode } from './music';

/** «Моя волна» (MIXES.md 7): an endless stream the Hub picks for the user, 5 tracks at a time
 * (`POST /api/wave/start`, then `POST /api/wave/{id}/next`).
 *
 * In a browser (and app versions whose player doesn't play catalog tracks) the page's own mini player plays it
 * (`lib/listen.ts`, context `wave:<id>`): each time a wave track starts, and after a ♥ of one, the events since the
 * last call go to the Hub with the refs still ahead, and the answer replaces them (`replaceUpcoming`) — so the
 * stream is picked again after every action. The same events go to /api/plays/events as always (the Hub stores an
 * event_id once).
 *
 * Inside the app (1.2.0+) one player plays, the native one: the wave is handed to it whole through the bridge
 * `playWave(waveJson)` (app 1.6.0+, `lib/player.ts`): the answer of /start; the app plays it and asks `next`
 * itself (`HubWave.kt`), with the same events. An app with `playQueue` but without `playWave` gets no wave
 * buttons (5 tracks without a continuation would be worse). Another list started in the page player ends the wave. */

/** The wave can play here: the page's own player, or the app's player that knows waves. */
export function canWave(): boolean {
  return !canPlayAll() || canPlayWave();
}

const RETRY_MS = 4000;

interface Session {
  id: string;
  title: string;
  mode?: RadioMode;
  requestedMode?: RadioMode;
  context: string;
  refs: Set<string>;
  songs: Set<string>;
  /** events of the wave's tracks not yet handed to the Hub */
  pending: PlayEventIn[];
  inFlight: PlayEventIn[];
  busy: boolean;
  again: boolean;
}

let session: Session | null = null;
let sessionAccount: number | null = null;
const SESSION_KEY = 'qqmusic-wave-session:';
let readinessTimer: number | undefined;
let refillTimer: number | undefined;
let checking: AbortController | undefined;
let refilling: AbortController | undefined;
let queueKey = '';
const waveReadiness = new Map<string, WaveReadiness>();
const unavailable = new Set<string>();
let starting: string | null = null; // the seed being started ('' — the user's own wave)
const subscribers = new Set<() => void>();
let snapshot: { title: string | null; starting: string | null; mode?: RadioMode; pendingMode?: RadioMode } = { title: null, starting: null };

function emit() {
  persistWave();
  snapshot = { title: session?.title ?? null, starting, mode: session?.mode, pendingMode: session?.requestedMode };
  for (const fn of subscribers) fn();
}

function persistWave() {
  if (sessionAccount === null) return;
  try {
    const key = SESSION_KEY + sessionAccount;
    if (!session) clientStorage.removeItem(key);
    else clientStorage.setItem(key, JSON.stringify({ id: session.id, title: session.title, mode: session.mode, requestedMode: session.requestedMode,
      refs: [...session.refs], songs: [...session.songs], pending: [...session.inFlight, ...session.pending] }));
  } catch { /* The current wave can still play without storage. */ }
}

/** Continue the same server session, including events that were still awaiting acknowledgement. */
export function restoreWave(account: number | null) {
  const st = getListenState();
  const context = st.track && st.context.startsWith('wave:') ? st.context : null;
  if (sessionAccount === account && (session?.context ?? null) === context) return;
  resetReadiness();
  session = null;
  sessionAccount = account;
  if (account !== null && !canPlayAll() && st.track && st.context.startsWith('wave:')) {
    const id = st.context.slice('wave:'.length);
    let saved: { id?: string; title?: string; mode?: RadioMode; requestedMode?: RadioMode; refs?: string[]; songs?: string[]; pending?: PlayEventIn[] } | null = null;
    try { saved = JSON.parse(clientStorage.getItem(SESSION_KEY + account) ?? 'null'); } catch { /* rebuild from the queue */ }
    if (saved?.id !== id) saved = null;
    session = { id, title: typeof saved?.title === 'string' ? saved.title : 'Моя волна', context: st.context, mode: saved?.mode, requestedMode: saved?.requestedMode,
      refs: new Set([...(Array.isArray(saved?.refs) ? saved.refs.filter((r) => typeof r === 'string') : []), ...st.queue.map((t) => t.ref)]),
      songs: new Set(Array.isArray(saved?.songs) ? saved.songs.filter((r) => typeof r === 'string') : []),
      pending: Array.isArray(saved?.pending) ? saved.pending.filter((e) => e && typeof e.event_id === 'string') : [],
      inFlight: [], busy: false, again: false };
    watchUpcoming();
  }
  emit();
}

window.addEventListener('pagehide', persistWave);

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

/** The playing wave's title (null — none) and the seed being started. */
export function useWave() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export const seedKey = (seed?: WaveSeedIn | null) => (seed?.by_artist ? 'artist:' : '') + (seed?.ref ?? seed?.nd_song_id ?? seed?.artist_ref ?? seed?.nd_artist_id ?? '');

type SeedTrack = { ref?: string | null; nd_song_id?: string | null; artist_ref?: string | null };
export function trackSeed(t: SeedTrack): WaveSeedIn | null {
  const ref = t.ref?.trim();
  if (ref && /^(dz|nd):.+/.test(ref)) return { ref };
  const id = t.nd_song_id?.trim();
  if (id) return { nd_song_id: id };
  return ref && /^file:[^:]+:.+/.test(ref) ? { ref } : null;
}
export function artistSeed(t: SeedTrack): WaveSeedIn | null {
  const ref = t.artist_ref?.trim();
  if (ref && /^dz:.+/.test(ref)) return { artist_ref: ref };
  const track = trackSeed(t);
  return track && !track.ref?.startsWith('file:') ? { ...track, by_artist: true } : null;
}

const listenTrack = (t: WaveTrackOut): ListenTrack => ({
  ref: t.ref,
  nd_song_id: t.nd_song_id,
  title: t.title,
  artist: t.artists?.length ? t.artists.join(', ') : t.artist,
  cover_url: t.cover_url,
  cover_small_url: t.cover_small_url,
  album_ref: t.album_ref,
  artist_ref: t.artist_ref,
  artists: (t.artists?.length ? t.artists : [t.artist]).map((name) =>
    ({ name, ...(t.artists?.length && name === t.artist && t.artist_ref ? { ref: t.artist_ref } : {}) })),
  album: t.album_title ?? undefined, isrc: t.isrc ?? undefined,
  year: t.release_date ? Number(t.release_date.slice(0, 4)) || undefined : undefined,
  duration_s: t.duration_s,
});

function remember(s: Session, w: WaveOut) {
  for (const t of w.tracks) {
    s.refs.add(t.ref);
    if (t.nd_song_id) s.songs.add(t.nd_song_id);
  }
}

/** Starts the user's own wave, or one from a track or an artist («Волна по треку»). `origin` — where it was started
 * (INSIGHTS.md 6.3: analytics only, the Hub keeps it with the session). */
export async function startWave(seed: WaveSeedIn | null | undefined, origin: WaveOrigin, mode: RadioMode = musicSettings().radio_mode): Promise<boolean> {
  if (starting !== null) return false;
  starting = seedKey(seed);
  emit();
  try {
    const w = await api.waveStart({ seed: seed ?? null, mode, origin, client: EMBEDDED ? 'pwa-app' : 'pwa' });
    if (!w.tracks.length) {
      toast('Волна пока пустая. Попробуйте чуть позже.', 'error');
      return false;
    }
    if (canPlayWave()) {
      end(); // a wave the page's own player had is over: the app's player plays now
      playWave(w);
      return true;
    }
    const s: Session = { id: w.session_id, title: w.title, mode: w.mode, context: `wave:${w.session_id}`, refs: new Set(), songs: new Set(), pending: [], inFlight: [], busy: false, again: false };
    remember(s, w);
    const tracks = uniqueWaveTracks(w.tracks.map(listenTrack));
    // A wave is a new list even when its seed is already playing; listen() would only toggle pause.
    listenAll(tracks, { shuffle: false, context: s.context });
    resetReadiness();
    session = s;
    watchUpcoming();
    return true;
  } catch (e) {
    toastError(e);
    return false;
  } finally {
    starting = null;
    emit();
  }
}

function resetReadiness() {
  window.clearTimeout(readinessTimer);
  window.clearTimeout(refillTimer);
  checking?.abort();
  checking = undefined;
  refilling?.abort();
  refilling = undefined;
  queueKey = '';
  waveReadiness.clear();
  unavailable.clear();
}

function watchUpcoming() {
  const s = session;
  const st = getListenState();
  if (!s || st.context !== s.context || !st.track || isResumeDeferred()) return;
  const refs = st.queue.slice(st.index + 1, st.index + 5).map((t) => t.ref);
  const key = JSON.stringify([st.index, refs]);
  if (key === queueKey) return;
  queueKey = key;
  const upcoming = new Set(st.queue.slice(st.index + 1).map((track) => track.ref));
  for (const ref of waveReadiness.keys()) if (!upcoming.has(ref)) waveReadiness.delete(ref);
  window.clearTimeout(readinessTimer);
  checking?.abort();
  checking = undefined;
  if (refs.length) readinessTimer = window.setTimeout(() => void checkUpcoming(s, refs), 250);
  else scheduleRefill(s);
}

async function checkUpcoming(s: Session, refs: string[]) {
  if (session !== s || getListenState().context !== s.context || !navigator.onLine) return;
  const ctl = new AbortController();
  checking = ctl;
  let delay: number | undefined = 2000;
  const timeout = window.setTimeout(() => ctl.abort(), 8000);
  try {
    const result = await request<Record<string, WaveReadiness>>('POST', '/api/listen/wave-ready', {
      json: { refs }, signal: ctl.signal,
    });
    if (checking !== ctl || session !== s || getListenState().context !== s.context) return;
    let replaced = false;
    for (const ref of refs) {
      const status = result[ref];
      if (status === 'ready') waveReadiness.set(ref, status);
      else if (status === 'unavailable') {
        waveReadiness.delete(ref);
        unavailable.add(ref);
        replaced = true;
      } else waveReadiness.delete(ref);
    }
    // Keep only a finite history of unavailable candidates for this wave.
    while (unavailable.size > 18) unavailable.delete(unavailable.values().next().value!);
    replaceUpcoming([], readinessForQueue());
    if (replaced) scheduleRefill(s, 350);
    if (refs.every((ref) => result[ref] === 'ready')) delay = 12000;
  } catch (e) {
    delay = e instanceof ApiError && [401, 403, 404, 405].includes(e.status) ? undefined : RETRY_MS;
  } finally {
    window.clearTimeout(timeout);
    if (checking === ctl) {
      checking = undefined;
      if (delay !== undefined && session === s && getListenState().context === s.context && navigator.onLine) {
        readinessTimer = window.setTimeout(() => void checkUpcoming(s, refs), delay);
      }
    }
  }
}

function readinessForQueue(): ReadonlyMap<string, WaveReadiness> {
  const result = new Map(waveReadiness);
  for (const ref of unavailable) result.set(ref, 'unavailable');
  return result;
}

function scheduleRefill(s: Session, delay = RETRY_MS) {
  window.clearTimeout(refillTimer);
  refillTimer = window.setTimeout(() => {
    if (session === s && getListenState().context === s.context && navigator.onLine) void ask();
  }, delay);
}

subscribeListening(() => {
  if (session && (!getListenState().track || getListenState().context !== session.context)) end();
  else watchUpcoming();
});
window.addEventListener('online', () => {
  queueKey = '';
  watchUpcoming();
  if (session?.requestedMode) void ask();
});

/** The events since the last call and the refs still ahead go to the Hub; its picks replace them. */
export function changeWaveMode(mode: RadioMode) {
  const active = session;
  if (!active || active.requestedMode === mode || (!active.requestedMode && active.mode === mode)) return;
  active.requestedMode = mode;
  emit();
  void ask();
}

async function ask() {
  const s = session;
  if (!s) return;
  if (s.busy) {
    s.again = true;
    return;
  }
  s.busy = true;
  window.clearTimeout(refillTimer);
  const ctl = new AbortController();
  refilling = ctl;
  const timeout = window.setTimeout(() => ctl.abort(), 15000);
  const played = s.pending.splice(0);
  s.inFlight = played;
  persistWave();
  const st = getListenState();
  const mode = s.requestedMode;
  const queued = mode ? [] : st.queue.slice(st.index + 1).map((t) => t.ref);
  try {
    const recent = [...new Set([
      ...st.queue.slice(Math.max(0, st.index - 31), st.index + 1).map((t) => t.ref),
      ...unavailable,
    ])];
    const w = await api.waveNext(s.id, { played, queued, recent, mode }, ctl.signal);
    if (session !== s || getListenState().context !== s.context) return;
    remember(s, w);
    s.mode = w.mode;
    if (s.requestedMode && s.requestedMode !== mode) return;
    if (w.tracks.length) {
      if (mode) s.requestedMode = undefined;
      replaceUpcoming(w.tracks.map(listenTrack), readinessForQueue(), !mode);
    } else if (w.pending) scheduleRefill(s);
    else if (mode) s.requestedMode = undefined;
    emit();
  } catch (e) {
    if (session !== s || getListenState().context !== s.context) return;
    if (e instanceof ApiError && e.status === 404) {
      end(); // the session is over (a day without it): the queue plays out
    } else {
      s.pending.unshift(...played);
      if (mode && s.requestedMode === mode && navigator.onLine) {
        s.requestedMode = undefined;
        emit();
        toastError(e);
      }
      if (navigator.onLine && (ctl.signal.aborted || (e instanceof ApiError && e.status >= 500))) scheduleRefill(s);
    }
  } finally {
    window.clearTimeout(timeout);
    if (refilling === ctl) refilling = undefined;
    s.inFlight = [];
    persistWave();
    s.busy = false;
    if (s.again && session === s) {
      s.again = false;
      void ask();
    }
  }
}

function end() {
  resetReadiness();
  session = null;
  emit();
}

onPlayEvent((e) => {
  if (e.kind === 'progress' || e.kind === 'interrupted' || e.kind === 'error') return;
  if ((e.target_type && e.target_type !== 'track') || e.reverts_event_id) return;
  const s = session;
  if (!s) return;
  if (getListenState().context !== s.context) return end(); // another list plays now
  if (!(e.ref && s.refs.has(e.ref)) && !(e.nd_song_id && s.songs.has(e.nd_song_id))) return;
  s.pending.push(e);
  persistWave();
  if (e.kind === 'start' || e.kind === 'like' || e.kind === 'dislike') void ask();
});
