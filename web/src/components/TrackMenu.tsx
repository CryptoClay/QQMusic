import { useState } from 'react';
import { createPortal } from 'react-dom';
import { request, withRequestTimeout } from '../api/client';
import { setPlaybackDislike, useDisliked, type DislikeTarget } from '../lib/dislikes';
import { STANDALONE } from '../lib/embedded';
import { addToQueue, playNext, playPreview, useListen, usePreview, type ListenTrack } from '../lib/listen';
import { canPlayAll } from '../lib/player';
import { enc, navigate } from '../lib/router';
import { copyText } from '../lib/share';
import { toast } from '../lib/ui';
import { artistSeed, canWave, startWave, trackSeed } from '../lib/wave';
import { CommunityPicker } from './CommunityPicker';
import { Icon, type IconName } from './Icon';
import { TrackPlaylistPicker } from './TrackPlaylistPicker';
import { Button, Field, IconButton, Sheet, cx } from './ui';

export interface MenuTrack {
  title: string;
  artist: string;
  ref?: string | null;
  nd_song_id?: string | null;
  artist_ref?: string | null;
  album_ref?: string | null;
  /** the song's Navidrome album and artist (the library pages of a browser) */
  nd_album_id?: string | null;
  nd_artist_id?: string | null;
  /** the track for the page player's queue («Играть следующим», «В очередь»); none — not offered */
  listen?: ListenTrack;
}

/** An action a screen adds to the menu (a playlist's «Убрать из плейлиста»). */
export interface MenuExtra {
  icon: IconName;
  label: string;
  hint?: string;
  onClick: () => void;
}

/** ⋯ of a track row (catalog or library): «Играть следующим» / «В очередь» where the page's own player plays (a
 * browser; inside the app its player has them), «В плейлист», «К альбому» / «К исполнителю», «Волна по треку» /
 * «по исполнителю» (MIXES.md 7) where the wave can play, and «Не нравится» for the track and for its artist
 * (MIXES.md 3.2) — it keeps them out of mixes and «Моя волна»; set again, it is taken off. A track disliked while
 * the page's player plays it is skipped. */
type TrackMenuView = 'actions' | 'playlist';

export function TrackMenuButton({ track, extra, className, inPlayer, shortcuts }: {
  track: MenuTrack; extra?: MenuExtra[]; className?: string; inPlayer?: boolean;
  shortcuts?: { menu?: TrackMenuView; setMenu: (view?: TrackMenuView) => void };
}) {
  const [local, setLocal] = useState<TrackMenuView>();
  const menu = shortcuts ? shortcuts.menu : local;
  const setMenu = shortcuts ? shortcuts.setMenu : setLocal;
  const current = useListen((state) => !!track.ref && state.track?.ref === track.ref);
  const queuedTrack = track.listen;
  const playlist = playlistRef(track);
  return (
    <>
      {shortcuts && <span className="track-hover-actions">
        {queuedTrack && !canPlayAll() && !current && <IconButton icon="queue" label="Играть следующим"
          size={18} onClick={() => playNext([queuedTrack])} />}
        {playlist && <IconButton icon="playlist" label="Добавить в плейлист" size={18} onClick={() => setMenu('playlist')} />}
      </span>}
      <IconButton icon="more" label={`Ещё: «${track.title}»`} onClick={() => setMenu('actions')} className={cx('text-muted hover:text-fg', className)} />
      {menu && createPortal(<TrackMenu track={track} extra={extra} inPlayer={inPlayer}
        startInPlaylist={menu === 'playlist'} onClose={() => setMenu(undefined)} />, document.body)}
    </>
  );
}

/** `inPlayer`: opened from a player (the mini player, `/player` and its queue): a wave started here is the player's. */
function playlistRef(track: MenuTrack) {
  const ref = track.nd_song_id ? 'nd:' + track.nd_song_id : track.ref;
  return ref && /^(nd|dz|file):/.test(ref) ? ref : null;
}

function TrackMenu({ track, extra, inPlayer, startInPlaylist, onClose }: {
  track: MenuTrack; extra?: MenuExtra[]; inPlayer?: boolean; startInPlaylist: boolean; onClose: () => void;
}) {
  const [communityPicking,setCommunityPicking]=useState(false);
  const [picking, setPicking] = useState(startInPlaylist);
  const [sharing, setSharing] = useState(false);
  const [linkToCopy, setLinkToCopy] = useState<string>();
  const trackWave = trackSeed(track);
  const artistWave = artistSeed(track);
  const target: DislikeTarget = { ref: track.ref, nd_song_id: track.nd_song_id, artist: track.artist, title: track.title };
  const artist: DislikeTarget | null = track.artist_ref ? { artist_ref: track.artist_ref, artist: track.artist } : null;
  const disliked = useDisliked(target);
  const artistDisliked = useDisliked(artist ?? { artist_ref: '\u0000' });
  const playing = useListen((s) => !!track.ref && s.track?.ref === track.ref);
  const previewing = usePreview(track.ref);
  const hasQueue = useListen((s) => !!s.track);
  // the page's own player plays here (a browser, an app without `playQueue`)
  const queueable = !!track.listen && !canPlayAll() && !playing;
  const albumTo = track.album_ref ? `/album/${enc(track.album_ref)}` : STANDALONE && track.nd_album_id ? `/lib/album/${enc(track.nd_album_id)}` : null;
  const artistTo = track.artist_ref ? `/artist/${enc(track.artist_ref)}` : STANDALONE && track.nd_artist_id ? `/lib/artist/${enc(track.nd_artist_id)}` : null;
  const go = (to: string) => {
    onClose();
    navigate(to);
  };

  const toggle = (t: DislikeTarget, on: boolean) => {
    onClose();
    void setPlaybackDislike(t, !on, track.ref);
  };

  const communityRef=track.nd_song_id?`nd:${track.nd_song_id}`:track.ref;
  const shareRef = track.ref?.startsWith('dz:') || track.ref?.startsWith('hm:') ? track.ref : communityRef;
  const canLink = !!shareRef && /^(nd|dz|hm):[A-Za-z0-9_.-]+$/.test(shareRef);
  const copyLink = async (url: string, requiresAccount = false) => {
    if (await copyText(url)) {
      onClose();
      toast('Ссылка скопирована', 'success');
      if (requiresAccount) toast('По этой ссылке трек доступен после входа');
    } else {
      setLinkToCopy(url);
    }
  };
  const share = async () => {
    if (!shareRef || sharing) return;
    const params = new URLSearchParams({ track: shareRef, title: track.title, artist: track.artist });
    const duration = track.listen?.duration_s;
    if (duration) params.set('duration', String(duration));
    let url = '/#/home?' + params;
    const publicRef = track.nd_song_id ? `nd:${track.nd_song_id}` : /^(nd|dz):/.test(shareRef) ? shareRef : null;
    setSharing(true);
    try {
      if (publicRef) {
        const shared = await withRequestTimeout(5000, signal => request<{ url: string; preview_url?: string | null }>('POST', '/api/community/shares', {
          json: { kind: 'track', id: publicRef },
          signal,
        }));
        url = shared.preview_url ?? shared.url;
      }
    } catch {
      // A plain track link is still usable after the recipient signs in.
    } finally {
      setSharing(false);
    }
    await copyLink(new URL(url, window.location.origin).href, url.startsWith('/#/home?track='));
  };
  if (linkToCopy) return (
    <Sheet open onClose={onClose} title="Ссылка на трек"
      footer={<Button variant="primary" block onClick={() => void copyLink(linkToCopy)}>Скопировать ссылку</Button>}>
      <Field label="Ссылка">
        <input className="input" type="url" readOnly value={linkToCopy} onFocus={event => event.currentTarget.select()} />
      </Field>
    </Sheet>
  );
  if(communityPicking&&communityRef)return <CommunityPicker song={{ref:communityRef,title:track.title,artist:track.artist,duration_s:track.listen?.duration_s}} onClose={onClose}/>;
  const playlist = playlistRef(track);
  if (picking && playlist) return <TrackPlaylistPicker trackRef={playlist} onClose={onClose} />;

  return (
    <Sheet open onClose={onClose} title={`${track.artist} — ${track.title}`}>
      <div className="-mx-4 -my-3 flex flex-col py-1">
        {queueable && <MenuItem icon="queue" label="Играть следующим" onClick={() => {
          onClose();
          playNext([track.listen as ListenTrack]);
        }} />}
        {playlist && <MenuItem icon="playlist" label="Добавить в плейлист"
          hint={track.nd_song_id ? undefined : 'Трек скачается в библиотеку'} onClick={() => setPicking(true)} />}
        {(track.ref || track.nd_song_id) && <MenuItem icon="note" label="Текст, версия и заметки" onClick={()=>go(`/track/${enc(track.ref??`nd:${track.nd_song_id}`)}?title=${enc(track.title)}&artist=${enc(track.artist)}`)}/>}
        {canWave() && trackWave && (
          <MenuItem
            icon="wave"
            label="Моя волна по треку"
            hint="Бесконечный поток похожего, начиная с этого трека"
            onClick={() => {
              onClose();
              void startWave(trackWave, inPlayer ? 'player' : trackWave.ref?.startsWith('file:') ? 'search_file' : 'track_menu');
            }}
          />
        )}
        {track.ref?.startsWith('dz:') && (
          <MenuItem icon={previewing ? 'pause' : 'play'} label={previewing ? 'Остановить превью' : 'Послушать превью · 30 сек'} hint="Отдельно от очереди воспроизведения" onClick={() => { playPreview(track.ref as string); onClose(); }} />
        )}
        {queueable && (
          <>
            <MenuItem
              icon="plus"
              label="Добавить в очередь"
              hint={hasQueue ? undefined : 'Сейчас ничего не играет — начнёт играть'}
              onClick={() => {
                onClose();
                addToQueue([track.listen as ListenTrack]);
              }}
            />
          </>
        )}
        {communityRef&&/^(nd|dz|hm|mb):/.test(communityRef)&&<MenuItem icon="playlist" label="В совместный плейлист" onClick={()=>setCommunityPicking(true)}/>}
        {canLink && <MenuItem icon="external" label={sharing ? 'Готовим ссылку…' : 'Поделиться треком'} onClick={() => void share()} />}
        <MenuItem icon="note" label="Попросить добавить музыку" onClick={()=>go(`/requests?artist=${enc(track.artist)}&title=${enc(track.title)}${track.ref&&/^(nd|dz|hm|mb):/.test(track.ref)?`&ref=${enc(track.ref)}`:''}`)}/>
        {communityRef && /^(nd|dz|hm|mb):/.test(communityRef) && (
          <MenuItem icon="note" label="Сообщить о треке"
            onClick={() => go(`/report-track?ref=${enc(communityRef)}&artist=${enc(track.artist)}&title=${enc(track.title)}`)} />
        )}
        {extra?.map((x) => (
          <MenuItem
            key={x.label}
            icon={x.icon}
            label={x.label}
            hint={x.hint}
            onClick={() => {
              onClose();
              x.onClick();
            }}
          />
        ))}
        {albumTo && <MenuItem icon="disc" label="Перейти к альбому" onClick={() => go(albumTo)} />}
        {artistTo && <MenuItem icon="user" label="Перейти к исполнителю" hint={track.artist} onClick={() => go(artistTo)} />}
        {canWave() && artistWave && (
          <MenuItem
            icon="wave"
            label="Волна по исполнителю"
            hint={track.artist}
            onClick={() => {
              onClose();
              void startWave(artistWave, inPlayer ? 'player' : 'artist_menu');
            }}
          />
        )}
        <MenuItem
          icon="ban"
          active={disliked}
          label={disliked ? 'Убрать «Не нравится»' : 'Не нравится'}
          hint={disliked ? 'Трек снова может попадать в миксы' : 'Трек не будет попадать в миксы и «Мою волну»'}
          onClick={() => toggle(target, disliked)}
        />
        {artist && (
          <MenuItem
            icon="user"
            active={artistDisliked}
            label={artistDisliked ? `Убрать «Не нравится» с исполнителя` : 'Не нравится исполнитель'}
            hint={track.artist}
            onClick={() => toggle(artist, artistDisliked)}
          />
        )}
      </div>
    </Sheet>
  );
}

function MenuItem({ icon, label, hint, active, onClick }: { icon: IconName; label: string; hint?: string; active?: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-14 items-center gap-4 px-4 py-2 text-left transition hover:bg-fg/5 active:bg-fg/10">
      <Icon name={icon} size={22} className={cx('shrink-0', active ? 'text-accent' : 'text-muted')} />
      <span className="min-w-0 flex-1">
        <span className="block text-[15px]">{label}</span>
        {hint && <span className="block text-[13px] text-muted">{hint}</span>}
      </span>
    </button>
  );
}
