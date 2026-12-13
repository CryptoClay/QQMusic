import { api } from '../api/client';
import { tracksWord } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { usePlaylistPins } from '../lib/playlistPins';
import { enc } from '../lib/router';
import { useSession } from '../lib/session';
import { playlistArtwork } from '../pages/Playlists';
import { CollectionStrip } from './CollectionStrip';

export function PinnedCollections() {
  const { me } = useSession();
  const { pins } = usePlaylistPins(me.id);
  const playlists = useAsync(api.playlists, [], pins.length > 0);
  const items = pins.flatMap(id => {
    const playlist = playlists.data?.find(p => p.id === id);
    return playlist ? [{
      to: '/playlist/' + enc(id), title: playlist.name, kind: 'playlist' as const,
      cover: playlistArtwork(playlist), subtitle: tracksWord(playlist.song_count),
    }] : [];
  });
  return <CollectionStrip title="Закреплённые плейлисты" rowKey={'library:pinned:' + me.id} items={items} />;
}
