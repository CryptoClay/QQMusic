import type { ListenTrack } from './listen';

export type WaveReadiness = 'checking' | 'ready' | 'unavailable';

export function prioritizeWaveTracks<T extends { ref: string }>(
  tracks: readonly T[], statuses: ReadonlyMap<string, WaveReadiness>,
): T[] {
  const ready: T[] = [];
  const waiting: T[] = [];
  for (const track of tracks) {
    const status = statuses.get(track.ref);
    if (status === 'ready') ready.push(track);
    else if (status !== 'unavailable') waiting.push(track);
  }
  return [...ready, ...waiting];
}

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
