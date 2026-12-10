import type { ListenTrack } from './listen';

type TrackIdentity = Pick<ListenTrack, 'ref' | 'nd_song_id' | 'isrc' | 'artist' | 'title'>;

function keys(track: TrackIdentity): string[] {
  const values = [track.ref];
  if (track.nd_song_id) values.push(`nd:${track.nd_song_id}`);
  if (track.isrc) values.push(`isrc:${track.isrc.toUpperCase()}`);
  const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (track.artist && track.title) values.push(JSON.stringify([normalize(track.artist), normalize(track.title)]));
  return values;
}

export function uniqueWaveTracks<T extends TrackIdentity>(tracks: readonly T[], history: readonly TrackIdentity[] = []): T[] {
  const seen = new Set(history.flatMap(keys));
  return tracks.filter((track) => {
    const identity = keys(track);
    if (identity.some((key) => seen.has(key))) return false;
    identity.forEach((key) => seen.add(key));
    return true;
  });
}
