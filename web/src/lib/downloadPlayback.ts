import type { DownloadItemOut } from '../api/types';
import { listen, type ListenTrack } from './listen';
import { canPlay, playList } from './player';

function trackFor(item: DownloadItemOut): ListenTrack | null {
  const ref = item.nd_song_id ? `nd:${item.nd_song_id}` : item.track_ref;
  if (item.status !== 'done' || !ref) return null;
  return { ref, title: item.title, artist: item.artist, album: item.album ?? undefined,
    nd_song_id: item.nd_song_id, cover_url: item.chosen?.cover_url, duration_s: item.chosen?.duration_s };
}

export function canPlayDownload(item: DownloadItemOut) {
  return item.status === 'done' && (canPlay() ? !!item.nd_song_id : !!trackFor(item));
}

export function playDownload(item: DownloadItemOut, list: DownloadItemOut[]) {
  if (canPlay()) return playList(list.filter(canPlayDownload), entry => entry.nd_song_id, item);
  const current = trackFor(item);
  if (current) listen(current, list.map(trackFor).filter((t): t is ListenTrack => !!t), 'downloads');
}
