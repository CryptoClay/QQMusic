import { useEffect, useRef } from 'react';
import { request } from '../api/client';
import { hubEvents, useHubEvent } from './events';
import { getListenState, hasLocalResumeActivity, listenBusy, listeningDevice, resumeActivity, resumeRemote, subscribeListening } from './listen';
import { canPlayAll } from './player';
import { restoreWave } from './wave';
import { listeningAccount } from './plays';
import { useSession } from './session';
import { toast } from './ui';

export interface Song {
  ref: string;
  title: string;
  artist: string;
  duration_s?: number | null;
}
export const playlistCategories = {
  general: 'Разное', rock: 'Рок', rap: 'Рэп и хип-хоп', pop: 'Поп',
  electronic: 'Электроника', mood: 'По настроению',
};
export type PlaylistCategory = keyof typeof playlistCategories;
export interface PublishedPlaylists {
  items: { id: number; name: string; description: string; track_count: number; category?: PlaylistCategory }[];
  next: number | null;
}

export interface Collection {
  id: number;
  name: string;
  owner_id: number | null;
  published?: boolean;
  description?: string;
  category?: PlaylistCategory;
  public_view?: boolean;
  revision: number;
  archived: boolean;
  role: 'owner' | 'editor' | 'listener';
  items: Song[];
  members: { id: number; username: string; role: 'owner' | 'editor' | 'listener' }[];
}
export interface MusicRequest {
  id: number;
  user_id: number;
  username: string;
  kind: 'track' | 'album';
  artist: string;
  title: string;
  ref: string | null;
  status: string;
  note: string;
  batch_id: number | null;
}
export interface Inbox {
  unread: number;
  messages: { id: number; text: string; target: string; created_at: string; read: boolean }[];
}
export interface Snapshot {
  device: string;
  label: string;
  queue: Song[];
  index: number;
  position: number;
  updated_at: string;
  context?: string | null;
}
export interface Policy {
  max_queue: number;
  storage_mb: number;
  upload_mb: number;
  parallel: number;
  queued: number;
  used_bytes: number;
}
export interface Group {
  id: number;
  name: string;
  revision: number;
  preferred_track_id: number | null;
  members: {
    track_id: number;
    kind: string;
    ref: string | null;
    title: string;
    artist: string;
    codec: string | null;
    bitrate_kbps: number | null;
    duration_s: number | null;
  }[];
}
export interface LibrarySong extends Song {
  id: number;
  codec?: string | null;
  bitrate_kbps?: number | null;
}
export interface SharedLink {
  id: number;
  name: string;
  url: string | null;
  access: string;
  expires_at: string;
  expired: boolean;
  revoked: boolean;
  track_count: number;
}
export const community = <T,>(path: string, signal?: AbortSignal) =>
  request<T>('GET', '/api/community' + path, { signal });

/** Save only this account's active browser player, never an empty state on another device. */
export function CommunitySync() {
  const { me } = useSession();
  const lastMessage = useRef<number | null>(null);
  const refresh = async () => {
    try {
      const inbox = await community<Inbox>('/inbox');
      if (listeningAccount() !== me.id) return;
      const newest = inbox.messages[0]?.id ?? 0;
      if (lastMessage.current !== null && newest > lastMessage.current) {
        const incoming = inbox.messages.find((m) => m.id > lastMessage.current! && !m.read);
        if (incoming) toast(incoming.text, 'info', { label: 'Открыть', to: incoming.target });
      }
      lastMessage.current = newest;
    } catch {
      /* an inbox failure must never interrupt playback */
    }
  };
  useHubEvent('community', () => void refresh());
  useEffect(() => {
    lastMessage.current = null;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30000);
    return () => window.clearInterval(timer);
  }, [me.id]);
  useResumeSync(me.id);
  return null;
}

const SNAPSHOT_PERIOD = 15000;
const snapshotContext = /^(?:wave:[\w-]{1,120}|album|artist|playlist|liked|search|queue|other)$/;

function useResumeSync(account: number) {
  useEffect(() => {
    if (canPlayAll()) return;
    const device = listeningDevice();
    const path = '/api/community/resume/' + device;
    const lifetime = new AbortController();
    const valid = () => !lifetime.signal.aborted && listeningAccount() === account;
    let lastSeen = '';
    let saved = '';
    let saving = false;
    let savingAgain = false;
    let reading = false;
    let readAgain = false;
    let saveTimer: number | undefined;

    const pull = async () => {
      if (!valid() || document.visibilityState === 'hidden' || listenBusy()) return;
      if (reading || saving) { readAgain = true; return; }
      reading = true;
      const activity = resumeActivity();
      try {
        const [latest] = await request<Snapshot[]>('GET', '/api/community/resume?limit=1', { signal: lifetime.signal });
        if (!valid() || !latest?.queue?.[latest.index] || !Number.isFinite(latest.position)
          || latest.updated_at <= lastSeen || activity !== resumeActivity() || listenBusy() || saving) return;
        lastSeen = latest.updated_at;
        if (latest.device === device && hasLocalResumeActivity()) return;
        const queue = latest.queue.map(t => t.ref.startsWith('nd:')
          ? { ...t, cover_small_url: '/api/nd/cover/' + encodeURIComponent('mf-' + t.ref.slice(3)) + '?size=160' }
          : t);
        resumeRemote(queue, latest.index, latest.position, { autoplay: false, context: latest.context ?? undefined });
        restoreWave(account);
      } catch {
        /* Keep the local queue available when the network is down. */
      } finally {
        reading = false;
        if (readAgain && !saving) { readAgain = false; void pull(); }
      }
    };

    const save = async (leaving = false) => {
      if (!valid() || !hasLocalResumeActivity()) return;
      if (saving) { savingAgain = true; return; }
      const state = getListenState();
      if (!state.track || !['playing', 'paused', 'loading', 'ended'].includes(state.phase)) return;
      const from = Math.max(0, state.index - 25);
      const queue = state.queue.slice(from, from + 200).map((t) => ({
        ref: t.ref,
        title: t.title.slice(0, 512),
        artist: t.artist.slice(0, 512),
        duration_s: typeof t.duration_s === 'number' && Number.isFinite(t.duration_s)
          ? Math.min(86400, Math.max(0, Math.round(t.duration_s))) : null,
      }));
      if (queue.some((t) => !/^(nd|dz|hm|mb|file):\S+$/.test(t.ref) || t.ref.length > 4096)) return;
      const body = {
        account,
        label: window.matchMedia('(pointer: coarse)').matches ? 'Телефон · браузер' : 'Компьютер · браузер',
        queue,
        index: state.index - from,
        position: state.phase === 'ended' ? 0 : Math.min(86400, Math.max(0, Math.floor(state.position))),
        context: snapshotContext.test(state.context) ? state.context : 'other',
      };
      let json = JSON.stringify(body);
      if (new TextEncoder().encode(json).byteLength >= 60000) {
        // Retain the current track even if a very large queue cannot use a keepalive request.
        const before = Math.max(0, body.index - 4);
        body.queue = queue.slice(before, body.index + 15);
        body.index -= before;
        json = JSON.stringify(body);
      }
      if (saved === json) return;
      saving = true;
      try {
        if (leaving && new TextEncoder().encode(json).byteLength < 60000) {
          const response = await fetch(path, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin', body: json, keepalive: true,
          });
          if (!response.ok) return;
        } else await request('PUT', path, { json: body, signal: lifetime.signal });
        saved = json;
      } catch {
        /* The next progress save or reconnect will retry. */
      } finally {
        saving = false;
        if (savingAgain) { savingAgain = false; void save(document.visibilityState === 'hidden'); }
        if (readAgain && !saving) { readAgain = false; void pull(); }
      }
    };

    let previous = getListenState();
    let generation = resumeActivity();
    const onPlayback = () => {
      const current = getListenState();
      const activity = resumeActivity();
      if (activity !== generation || current.phase !== previous.phase || current.queue !== previous.queue || current.index !== previous.index) {
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => void save(), 120);
      }
      generation = activity;
      previous = current;
    };
    const unsubscribers = [
      subscribeListening(onPlayback),
      hubEvents.on('resume', (event) => { if (event.device !== device) void pull(); }),
      hubEvents.on('reconnect', () => void pull()),
    ];
    const onHide = () => void save(true);
    const onFocus = () => void pull();
    const onVisibility = () => document.visibilityState === 'hidden' ? onHide() : onFocus();
    const onOnline = () => { if (hasLocalResumeActivity() && listenBusy()) void save(); else onFocus(); };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(() => {
      if (listenBusy()) void save();
      else if (!hubEvents.connected) void pull();
    }, SNAPSHOT_PERIOD);
    const boot = window.setTimeout(() => void pull(), 0);
    return () => {
      lifetime.abort();
      unsubscribers.forEach(off => off());
      window.clearTimeout(saveTimer);
      window.clearTimeout(boot);
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [account]);
}
