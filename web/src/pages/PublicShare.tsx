import { useEffect, useRef } from 'react';
import { ApiError, request } from '../api/client';
import { Button, Empty, ErrorState, Loading } from '../components/ui';
import { useAsync } from '../lib/hooks';
import { getListenState, startSharedListening, type ListenTrack } from '../lib/listen';

interface SharedTrack {
  uid: string;
  title: string;
  artist: string;
  duration_s: number | null;
  available: boolean;
  stream_url: string;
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
    if (reason === 'share_members') return <Empty icon="lock" title="Ссылка для участников плейлиста"
      text={onSignIn ? 'Войдите в аккаунт, которому открыт доступ.' : 'Текущему аккаунту не открыт доступ к плейлисту.'}>
      {onSignIn && <Button onClick={onSignIn}>Войти в аккаунт</Button>}
    </Empty>;
    return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  }
  if (res.data && !res.data.tracks.some(track => track.available)) {
    return <p role="status" className="px-4 py-4 text-sm text-muted">Файлы по этой ссылке недоступны</p>;
  }
  return null;
}
