import { tabStorage } from './storage';

type PlaybackAudioSession = EventTarget & { type: string; state?: string };
const REPORT_KEY = 'qqmusic-ios-audio-report';
const MAX_EVENTS = 32;
let events: string[] | undefined;
let previousSession: { session: PlaybackAudioSession; type: string } | undefined;

const getSession = () => (navigator as Navigator & { audioSession?: PlaybackAudioSession }).audioSession;

function history(): string[] {
  if (events) return events;
  try {
    const saved: unknown = JSON.parse(tabStorage.getItem(REPORT_KEY) ?? '[]');
    events = Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === 'string').slice(-MAX_EVENTS) : [];
  } catch {
    events = [];
  }
  return events;
}

/** A bounded report kept in the current tab. Never records track details, URLs or account data. */
export function recordBackgroundAudio(audio: HTMLAudioElement | null, event: string) {
  if (!audio || !audio.dataset.qqmusicSystemAudio) return;
  const session = getSession();
  const entries = history();
  entries.push([
    new Date().toISOString(), event, document.visibilityState,
    audio.paused ? 'paused' : 'active',
    `time=${Math.round(audio.currentTime * 10) / 10}`,
    `ready=${audio.readyState}`, `error=${audio.error?.code ?? 0}`,
    `session=${session?.type ?? 'unsupported'}/${session?.state ?? '-'}`,
  ].join(' '));
  if (entries.length > MAX_EVENTS) entries.shift();
  try { tabStorage.setItem(REPORT_KEY, JSON.stringify(entries)); } catch { /* keep the in-memory report */ }
}

export function backgroundAudioReport(): string {
  const entries = history();
  return entries.length ? [navigator.userAgent, ...entries].join('\n') : '';
}

/** One regular audio element stays attached even when the router changes the contents of the app. */
export function installBackgroundAudio(audio: HTMLAudioElement) {
  audio.dataset.qqmusicSystemAudio = '1';
  audio.setAttribute('aria-hidden', 'true');
  document.body.append(audio);
  const record = (event: Event) => recordBackgroundAudio(audio, event.type);
  const recordVisibility = () => {
    if (audio.getAttribute('src')) recordBackgroundAudio(audio, 'visibilitychange');
  };
  for (const event of ['playing', 'pause', 'waiting', 'stalled', 'ended', 'error']) audio.addEventListener(event, record);
  document.addEventListener('visibilitychange', recordVisibility);
  getSession()?.addEventListener('statechange', () => { 
    if (audio.getAttribute('src')) recordBackgroundAudio(audio, 'session-statechange');
  });
}

/** Call inside the same tap as HTMLMediaElement.play(). Safari chooses the system category here. */
export function claimBackgroundAudio(audio: HTMLAudioElement) {
  if (!audio.dataset.qqmusicSystemAudio) return;
  const session = getSession();
  try {
    if (session && session.type !== 'playback') {
      const type = session.type;
      session.type = 'playback';
      previousSession = { session, type };
    }
    recordBackgroundAudio(audio, 'play-request');
  } catch {
    recordBackgroundAudio(audio, 'audio-session-rejected');
  }
}

export function releaseBackgroundAudio() {
  const previous = previousSession;
  previousSession = undefined;
  try {
    if (previous?.session.type === 'playback') previous.session.type = previous.type;
  } catch { /* browsers may refuse a category change during interruption */ }
}
