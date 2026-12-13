import { useState } from 'react';
import { api } from '../api/client';
import { enc } from '../lib/router';
import { attempt, toast } from '../lib/ui';
import { PlaylistPicker, type PlaylistPick } from './pickers';

export type CollectionTrack = { ref: string; nd_song_id?: string | null };

export function SaveCollection({ tracks, title, onClose, onSaved }: {
  tracks: readonly CollectionTrack[];
  title: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const save = async (choice: PlaylistPick) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await attempt(() => api.saveCollection(
        tracks.map(track => track.nd_song_id ? `nd:${track.nd_song_id}` : track.ref),
        choice.kind === 'new' ? { name: choice.name } : { playlist_id: choice.playlist.id },
      ));
      if (!result) return;
      toast(result.queued ? 'Треки добавятся по мере загрузки' : 'Треки сохранены в плейлист',
        'success', { label: 'Открыть', to: '/playlist/' + enc(result.playlist_id) });
      onSaved();
    } finally { setBusy(false); }
  };
  return <PlaylistPicker open title={title} busy={busy} onClose={() => { if (!busy) onClose(); }} onPick={save} />;
}
