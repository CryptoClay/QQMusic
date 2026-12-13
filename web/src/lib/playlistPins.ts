import { useEffect, useState } from 'react';
import { request } from '../api/client';
import { useAsync } from './hooks';
import { clientStorage } from './storage';
import { attempt } from './ui';

type PinState = { ids: string[]; initialized: boolean };
const pinUrl = '/api/experience/profile/pins';

export function usePlaylistPins(accountId: number) {
  const [busy, setBusy] = useState(false);
  const state = useAsync(async (signal) => {
    const saved = await request<PinState>('GET', pinUrl, { signal });
    if (saved.initialized) return saved;
    let legacy: unknown;
    try { legacy = JSON.parse(clientStorage.getItem('qqmusic-profile-pins:' + accountId) ?? '[]'); }
    catch { return saved; }
    const initial = Array.isArray(legacy) ? legacy.filter((id): id is string =>
      typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, 200) : [];
    return initial.length ? request<PinState>('PUT', pinUrl, { signal, json: { initial } }) : saved;
  }, [accountId]);
  const { reload } = state;
  useEffect(() => {
    const refresh = () => reload(true);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [reload]);
  const pins = state.data?.ids ?? [];
  const togglePin = async (id: string) => {
    setBusy(true);
    try {
      const updated = await attempt(() => request<PinState>('PUT', pinUrl, { json: { playlist_id: id, pinned: !pins.includes(id) } }));
      if (updated) state.setData(updated);
    } finally { setBusy(false); }
  };
  return { pins, busy, togglePin, loading: state.loading, error: state.error, reload };
}
