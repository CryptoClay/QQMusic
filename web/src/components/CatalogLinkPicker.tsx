import { useState } from 'react';
import { api } from '../api/client';
import type { TrackOut } from '../api/types';
import { fmtDuration } from '../lib/format';
import { useAsync, useDebounced } from '../lib/hooks';
import { Button, ErrorState, Field, Loading } from './ui';

export function CatalogLinkPicker({ artist, title, onPick, onClose }: {
  artist: string;
  title: string;
  onPick: (track: TrackOut) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(`${artist} ${title}`.trim());
  const needle = useDebounced(query.trim(), 300);
  const results = useAsync(signal => api.search(needle, signal), [needle], needle.length > 1);
  const tracks = results.data?.tracks.filter(track => /^dz:\d+$/.test(track.ref)).slice(0, 8) ?? [];
  return (
    <div className="space-y-2 rounded-xl border border-line p-3">
      <Field label="Запись в каталоге">
        <input type="search" className="input" value={query} onChange={event => setQuery(event.target.value)} />
      </Field>
      {results.loading ? <Loading /> : results.error ? <ErrorState text={results.error} onRetry={() => results.reload()} /> :
        tracks.length ? <ul className="divide-y divide-line">
          {tracks.map(track => <li key={track.ref}>
            <button type="button" className="min-h-11 w-full rounded-lg px-2 py-2 text-start hover:bg-hover"
              onClick={() => onPick(track)}>
              <span className="block font-medium">{track.artist} — {track.title}</span>
              <span className="block text-xs text-muted">
                {[track.album_title, track.duration_s && fmtDuration(track.duration_s)].filter(Boolean).join(' · ')}
              </span>
            </button>
          </li>)}
        </ul> : needle.length > 1 && <p className="text-sm text-muted">Совпадений в каталоге Deezer нет</p>}
      <Button small onClick={onClose}>Закрыть поиск</Button>
    </div>
  );
}
