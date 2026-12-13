import { useState } from 'react';
import { api, request, withQuery } from '../api/client';
import type { PlaylistOut } from '../api/types';
import { tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { attempt, toast } from '../lib/ui';
import { Button, ErrorState, Field, Loading, Sheet } from './ui';

type Membership = PlaylistOut & { contains: boolean | null; pending: boolean };
type SaveResult = { added: number; queued: number; failed: string[]; undo: string | null };

function offerUndo(result: SaveResult) {
  const token = result.undo;
  if (!token) return;
  const message = result.queued
    ? 'Трек появится после загрузки. Выбрано: ' + result.queued
    : 'Трек добавлен. Плейлистов: ' + result.added;
  toast(message, 'success', {
    label: 'Отменить',
    run: () => void attempt(async () => {
      const undone = await request<{ undone: number; failed: number }>('POST', '/api/playlists/undo-save', {
        json: { token },
      });
      if (undone.failed) {
        toast(undone.undone ? 'Часть добавлений отменена. Остальные плейлисты изменились.'
          : 'Не удалось отменить добавление. Проверьте плейлисты.', 'error');
      } else {
        toast('Добавление отменено', 'success');
      }
    }),
  });
}

export function TrackPlaylistPicker({ trackRef, onClose }: { trackRef: string; onClose: () => void }) {
  const lists = useAsync(
    (signal) => request<Membership[]>('GET', withQuery('/api/playlists/track-memberships', { ref: trackRef }), { signal }),
    [trackRef],
  );
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);

  const toggle = (id: string) => setSelected((value) =>
    value.includes(id) ? value.filter((other) => other !== id) : [...value, id]);

  const save = async () => {
    setBusy(true);
    setFailed([]);
    // Keep an empty playlist visible if it was created but the subsequent add fails.
    const newPlaylist = creating && name.trim() ? await attempt(() => api.createPlaylist(name.trim())) : undefined;
    if (creating && name.trim() && !newPlaylist) {
      setBusy(false);
      return;
    }
    const ids = newPlaylist ? [...selected, newPlaylist.id] : selected;
    if (newPlaylist) {
      setName('');
      setCreating(false);
      setSelected(ids);
    }
    const result = await attempt(() => request<SaveResult>('POST', '/api/playlists/save-track', {
      json: { ref: trackRef, playlist_ids: ids },
    }));
    setBusy(false);
    if (!result) {
      lists.reload(true);
      return;
    }
    offerUndo(result);
    if (result.failed.length) {
      setSelected(result.failed);
      setFailed(result.failed);
      lists.reload(true);
    } else {
      if (!result.added && !result.queued) toast('Трек уже сохранён или добавляется');
      onClose();
    }
  };

  return (
    <Sheet open onClose={() => { if (!busy) onClose(); }} title="Добавить в плейлисты"
      footer={<Button variant="primary" block busy={busy} disabled={!selected.length && !(creating && name.trim())}
        onClick={() => void save()}>Добавить</Button>}>
      {creating ? (
        <Field label="Название нового плейлиста">
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} disabled={busy} />
        </Field>
      ) : (
        <Button small icon="plus" onClick={() => setCreating(true)} disabled={busy}>Новый плейлист</Button>
      )}
      {failed.length > 0 && <p className="py-2 text-sm text-danger" role="alert">Не удалось добавить в отмеченные плейлисты. Можно повторить.</p>}
      {lists.loading && !lists.data ? <Loading /> : lists.error ? (
        <ErrorState text={lists.error} onRetry={() => lists.reload()} />
      ) : lists.data?.length ? (
        <ul className="-mx-4 mt-2">
          {lists.data.map((playlist) => {
            const saved = playlist.contains === true || playlist.pending;
            return (
              <li key={playlist.id}>
                <label className="flex min-h-14 items-center gap-3 px-4 py-2 hover:bg-fg/5">
                  <input type="checkbox" className="size-4 shrink-0 accent-accent"
                    checked={saved || selected.includes(playlist.id)} disabled={saved || busy}
                    onChange={() => toggle(playlist.id)} />
                  <span className="min-w-0">
                    <span className="block truncate">{playlist.name}</span>
                    <span className="block text-xs text-muted">
                      {playlist.contains ? 'Уже в плейлисте' : playlist.pending ? 'Добавляется' :
                        playlist.contains === null ? 'Проверка состава недоступна' : tracksWord(playlist.song_count)}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      ) : <p className="py-6 text-center text-sm text-muted">Плейлистов пока нет</p>}
    </Sheet>
  );
}
