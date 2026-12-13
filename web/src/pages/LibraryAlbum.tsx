import { CollectionHeading } from '../components/CollectionHeading';
import { useOpenedCollection } from '../lib/collectionHistory';
import { CatalogLinkPicker } from '../components/CatalogLinkPicker';
import { request } from '../api/client';
import { Fragment, useEffect, useRef, useState } from 'react';
import { api, libraryCoverUrl } from '../api/client';
import type { LibAlbumOut, LibTrackOut, ReleaseType } from '../api/types';
import { Icon } from '../components/Icon';
import { AlbumPicker } from '../components/pickers';
import { Button, Checkbox, Cover, ErrorState, ExplicitBadge, Field, IconButton, Loading, PageHeader, SectionTitle, Sheet, cx } from '../components/ui';
import { fmtDuration, fmtLength, providerLabel, toIntOrNull, tracksWord, warningText } from '../lib/format';
import { useLibraryReview } from '../lib/libraryCare';
import { useSession } from '../lib/session';
import { useAsync } from '../lib/hooks';
import { LikeButton } from '../components/LikeButton';
import { useTrackPress } from '../lib/trackPress';
import { TrackMenuButton } from '../components/TrackMenu';
import { listen, listenAll, type ListenTrack } from '../lib/listen';
import { canPlay, playList } from '../lib/player';
import { goBack, navigate } from '../lib/router';
import { attempt, confirmDialog, toast } from '../lib/ui';
import { ReleaseTypeSelect } from './Library';

const RELEASE_TYPES: ReleaseType[] = ['album', 'single', 'ep', 'compilation'];

export function LibraryAlbumPage({ id }: { id: number }) {
  const { me } = useSession();
  const canEdit = me.is_admin;
  const { review, sheet } = useLibraryReview();
  const res = useAsync((s) => api.libAlbum(id, s), [id]);
  const [coverRev, setCoverRev] = useState(() => Date.now());
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [picker, setPicker] = useState<'move' | 'merge' | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [editTrack, setEditTrack] = useState<LibTrackOut | null>(null);
  useOpenedCollection(res.data && {
    kind: 'album', to: '/library/album/' + id, title: res.data.title, subtitle: res.data.album_artist,
    cover: res.data.has_cover ? libraryCoverUrl(id, 180) : null,
  });

  if (res.loading)
    return (
      <>
        <PageHeader title="Альбом" back="/library" />
        <Loading />
      </>
    );
  if (res.error || !res.data)
    return (
      <>
        <PageHeader title="Альбом" back="/library" />
        <ErrorState text={res.error ?? 'Альбом не найден'} onRetry={() => res.reload()} />
      </>
    );

  const album = res.data;
  const tracks = [...(album.tracks ?? [])].sort((a, b) => (a.disc_no ?? 1) - (b.disc_no ?? 1) || (a.track_no ?? 0) - (b.track_no ?? 0));
  const total = tracks.reduce((s, t) => s + (t.duration_s ?? 0), 0);
  const multiDisc = new Set(tracks.map(track => track.disc_no || 1)).size > 1;
  const allSelected = tracks.length > 0 && selected.size === tracks.length;
  // Tracks Navidrome has scanned play in album order: in the app's player, in a browser in the page's own one.
  const playable = tracks.filter((t) => t.nd_song_id);
  const asListen = (t: LibTrackOut): ListenTrack => ({
    ref: `nd:${t.nd_song_id}`, title: t.title, artist: t.artist, album: t.album ?? undefined, duration_s: t.duration_s,
    cover_url: album.has_cover ? libraryCoverUrl(album.id, 600, coverRev) : null,
    cover_small_url: album.has_cover ? libraryCoverUrl(album.id, 120, coverRev) : null,
  });
  const playFrom = (from?: LibTrackOut) => {
    if (canPlay()) return playList(playable, (x) => x.nd_song_id, from);
    const list = playable.map(asListen);
    if (from) listen(list[playable.indexOf(from)], list, 'album');
    else listenAll(list, { context: 'album' });
  };

  const toggle = (tid: number, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(tid);
      else next.delete(tid);
      return next;
    });

  const onPick = async (target: LibAlbumOut) => {
    if (picker === 'move') {
      const ids = [...selected];
      setPickBusy(true);
      const r = await attempt(() => review({ action: 'move', id: target.id, ids }), `Перенесено в «${target.title}»: ${tracksWord(ids.length)}`);
      setPickBusy(false);
      if (r) {
        setPicker(null);
        setSelected(new Set());
        res.reload(true);
      }
    } else if (picker === 'merge') {
      setPickBusy(true);
      const r = await attempt(() => review({ action: 'merge', id: target.id, ids: [album.id] }), 'Альбомы объединены');
      setPickBusy(false);
      if (r) {
        setPicker(null);
        navigate(`/library/album/${r.album_id}`, { replace: true });
      }
    }
  };

  const deleteTrack = async (t: LibTrackOut) => {
    const ok = await confirmDialog({
      title: 'Удалить трек?',
      body: `«${t.title}» — ${t.artist}\nФайл переместится в корзину и будет удалён через 30 дней.`,
      okLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return;
    const r = await attempt(() => api.deleteTrack(t.id), 'Трек удалён');
    if (r) {
      res.setData((prev) => (prev ? { ...prev, track_count: prev.track_count - 1, tracks: (prev.tracks ?? []).filter((x) => x.id !== t.id) } : prev));
      toggle(t.id, false);
    }
  };

  return (
    <div className={selected.size ? 'pb-20' : ''}>
      <div className="pt-safe px-2"><IconButton icon="back" label="Назад" onClick={() => goBack('/library')} /></div>
      <CollectionHeading title={album.title} cover={album.has_cover ? libraryCoverUrl(album.id, 600, coverRev) : null}
        details={[album.album_artist, album.year, tracksWord(tracks.length), total ? fmtLength(total) : null].filter(Boolean).join(' · ')}
        actions={<>
            {playable.length > 0 && <Button variant="primary" icon="play" onClick={() => playFrom()}>Слушать</Button>}
            <LikeButton targetType="album" ndId={album.nd_album_id}
              refId={album.deezer_album_id ? `dz:${album.deezer_album_id}` : null}
              title={album.title} data={{ name: album.title, artist: album.album_artist }} />
            {canEdit && <IconButton icon="merge" label="Объединить с другим альбомом" onClick={() => setPicker('merge')} />}
        </>} />

      {canEdit && <details className="mx-4 mb-2 rounded-lg border border-line py-2">
        <summary className="min-h-8 cursor-pointer px-4 text-sm font-semibold">Изменить альбом</summary>
      <AlbumForm
        album={album}
        coverSrc={album.has_cover ? libraryCoverUrl(album.id, 600, coverRev) : null}
        onSaved={(a) => res.setData((prev) => ({ ...a, tracks: a.tracks ?? prev?.tracks }))}
        onCover={(a) => {
          res.setData((prev) => ({ ...a, tracks: a.tracks ?? prev?.tracks }));
          setCoverRev(Date.now());
        }}
      />
      </details>}

      <SectionTitle
        right={
          canEdit && tracks.length > 0 && (
            <Button small variant="ghost" onClick={() => setSelected(allSelected ? new Set() : new Set(tracks.map((t) => t.id)))}>
              {allSelected ? 'Снять выбор' : 'Выбрать все'}
            </Button>
          )
        }
      >
        Треки <span className="text-base font-normal text-dim">{tracks.length ? `${tracks.length} · ${fmtLength(total)}` : ''}</span>
      </SectionTitle>

      {tracks.length === 0 ? (
        <p className="px-4 py-6 text-center text-muted">В альбоме нет треков. Перенесите их сюда из других альбомов или загрузите файлы.</p>
      ) : (
        <ul>
          {tracks.map((t, i) => (
            <Fragment key={t.id}>
            {multiDisc && (i === 0 || (t.disc_no || 1) !== (tracks[i - 1].disc_no || 1)) &&
              <li><h3 className="px-4 pb-1 pt-3 text-sm font-semibold text-muted">Диск {t.disc_no || 1}</h3></li>}
            <LibraryAlbumTrackRow track={t} albumArtist={album.album_artist}
              canEdit={canEdit} selected={selected.has(t.id)} onSelect={value => toggle(t.id, value)}
              playback={t.nd_song_id ? asListen(t) : undefined} onPlay={() => playFrom(t)}
              onEdit={() => setEditTrack(t)} onDelete={() => void deleteTrack(t)} />
            </Fragment>
          ))}
        </ul>
      )}

      {selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-[calc(var(--tabbar-h)+var(--player-h,0px)+env(safe-area-inset-bottom))] z-30 mx-auto flex max-w-2xl items-center gap-2 border-t border-line bg-surface px-4 py-2.5">
          <IconButton icon="x" label="Снять выбор" onClick={() => setSelected(new Set())} className="-ml-2" />
          <span className="flex-1 whitespace-nowrap text-sm">Выбрано {selected.size}</span>
          <Button small variant="primary" icon="move" className="whitespace-nowrap" onClick={() => setPicker('move')}>
            Перенести в альбом…
          </Button>
        </div>
      )}

      {sheet}
      <AlbumPicker
        open={picker !== null}
        onClose={() => setPicker(null)}
        title={picker === 'merge' ? 'Объединить с…' : `Перенести ${tracksWord(selected.size)} в…`}
        excludeIds={[album.id]}
        allowCreate={picker === 'move'}
        busy={pickBusy}
        onPick={onPick}
      />

      <TrackEditSheet
        track={editTrack}
        onClose={() => setEditTrack(null)}
        onSaved={(t) => {
          setEditTrack(null);
          res.setData((prev) => (prev ? { ...prev, tracks: (prev.tracks ?? []).map((x) => (x.id === t.id ? t : x)) } : prev));
        }}
      />
    </div>
  );
}

function LibraryAlbumTrackRow({ track: t, albumArtist, playback, canEdit, selected, onSelect, onPlay, onEdit, onDelete }: {
  track: LibTrackOut;
  albumArtist: string;
  playback?: ListenTrack;
  canEdit: boolean;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onPlay: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { press, menu, setMenu } = useTrackPress('library:' + t.id);
  return (
    <li className={cx('track-interactive flex items-center pr-1', selected && 'bg-accent/5')}>
      {canEdit && <Checkbox checked={selected} onChange={onSelect} label={`Выбрать «${t.title}»`} />}
      <button {...press} type="button" className="track-press flex min-w-0 flex-1 items-center gap-2 py-2 text-left" onClick={onPlay} disabled={!t.nd_song_id} aria-label={`Слушать «${t.title}»`}>
        <span className="w-6 shrink-0 text-center text-sm tabular-nums text-dim">{t.track_no ?? '–'}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[15px]">{t.title}</span>
            {t.locked && (
              <span className="shrink-0 text-dim" title="Ранняя (оригинальная) копия: повторная загрузка её не заменит" aria-label="Оригинальная копия">
                <Icon name="lock" size={13} />
              </span>
            )}
          </span>
          <span className="flex items-center gap-1.5 text-[13px] text-muted">
            {t.explicit && <ExplicitBadge />}
            <span className="truncate">
              {[t.artist !== albumArtist ? t.artist : null, t.codec?.toUpperCase(), t.bitrate_kbps ? `${t.bitrate_kbps} kbps` : null, providerLabel(t.source)]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          {(t.warnings ?? []).map((w, i) => (
            <span key={i} className="flex items-center gap-1 text-xs text-warn">
              <Icon name="alert" size={12} /> {warningText(w)}
            </span>
          ))}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-dim">{fmtDuration(t.duration_s)}</span>
      </button>
      <LikeButton songId={t.nd_song_id} title={t.title} className="w-10" />
      {canEdit && <IconButton icon="edit" label={`Изменить теги «${t.title}»`} size={20} onClick={onEdit} />}
      {canEdit && <IconButton icon="trash" label={`Удалить «${t.title}»`} className="text-dim hover:text-danger" size={20} onClick={onDelete} />}
      {t.nd_song_id && <TrackMenuButton shortcuts={{ menu, setMenu }}
        track={{ title: t.title, artist: t.artist, nd_song_id: t.nd_song_id, ref: playback?.ref, listen: playback }} className="-ml-2 w-8" />}
    </li>
  );
}

function AlbumForm({
  album,
  coverSrc,
  onSaved,
  onCover,
}: {
  album: LibAlbumOut;
  coverSrc: string | null;
  onSaved: (a: LibAlbumOut) => void;
  onCover: (a: LibAlbumOut) => void;
}) {
  const { me } = useSession();
  const { review, sheet } = useLibraryReview();
  const [title, setTitle] = useState(album.title);
  const [artist, setArtist] = useState(album.album_artist);
  const [year, setYear] = useState(album.year ? String(album.year) : '');
  const [releaseDate, setReleaseDate] = useState(album.release_date ?? '');
  const [genre, setGenre] = useState(album.genre ?? '');
  const [type, setType] = useState<ReleaseType>(RELEASE_TYPES.includes(album.release_type as ReleaseType) ? (album.release_type as ReleaseType) : 'album');
  const [busy, setBusy] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTitle(album.title);
    setArtist(album.album_artist);
    setYear(album.year ? String(album.year) : '');
    setReleaseDate(album.release_date ?? '');
    setGenre(album.genre ?? '');
    setType(RELEASE_TYPES.includes(album.release_type as ReleaseType) ? album.release_type as ReleaseType : 'album');
  }, [album.id, album.title, album.album_artist, album.year, album.release_date, album.genre, album.release_type]);

  const dirty =
    releaseDate !== (album.release_date ?? '') ||
    title.trim() !== album.title ||
    artist.trim() !== album.album_artist ||
    toIntOrNull(year) !== (album.year ?? null) ||
    (genre.trim() || null) !== (album.genre || null) ||
    type !== (album.release_type ?? 'album');

  const save = async () => {
    setBusy(true);
    const r = await attempt(
      async () => { const applied = await review({ action: 'album', id: album.id, fields: { title: title.trim(), album_artist: artist.trim(), year: toIntOrNull(year), ...(releaseDate !== (album.release_date ?? '') ? { release_date: releaseDate || null } : {}), genre: genre.trim() || null, release_type: type } }); return applied ? api.libAlbum(album.id) : null; },
      'Сохранено',
    );
    setBusy(false);
    if (r) onSaved(r);
  };

  const pickCover = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Нужна картинка (JPEG или PNG)', 'error');
      return;
    }
    setCoverBusy(true);
    const r = await attempt(async () => {
      if (file.size > 15 * 1024 * 1024) throw new Error('Выберите изображение до 15 МБ');
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 768 / Math.max(bitmap.width,bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) { bitmap.close(); throw new Error('Не удалось подготовить обложку'); }
      context.drawImage(bitmap,0,0,canvas.width,canvas.height); bitmap.close();
      const cover_data = canvas.toDataURL('image/jpeg',.82).split(',')[1];
      const result = await review({ action:'cover', id:album.id, fields:{cover_data} });
      return result ? api.libAlbum(album.id) : null;
    }, 'Обложка обновлена');
    setCoverBusy(false);
    if (r) onCover(r);
  };

  if (!me.is_admin) return <div className="flex items-center gap-4 px-4 pb-4"><Cover src={coverSrc} alt="Обложка" className="h-28 w-28 shrink-0" icon="disc" /><p className="text-sm text-muted">{[album.year, album.genre, album.release_type].filter(Boolean).join(' · ')}</p></div>;

  return (
    <div className="px-4">
      {sheet}
      <div className="flex gap-4">
        <div className="relative w-32 shrink-0">
          <Cover src={coverSrc} alt="Обложка" className="aspect-square w-full" icon="disc" />
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => void pickCover(e.target.files?.[0]).finally(() => (e.target.value = ''))} />
          <Button small className="mt-2 w-full" icon="image" busy={coverBusy} onClick={() => fileRef.current?.click()}>
            Обложка
          </Button>
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <Field label="Название">
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Исполнитель альбома">
            <input className="input" value={artist} onChange={(e) => setArtist(e.target.value)} />
          </Field>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-3">
        <Field label="Год">
          <input className="input" inputMode="numeric" value={year} onChange={(e) => { const value=e.target.value.replace(/\D/g, '').slice(0,4);setYear(value);if(releaseDate && releaseDate.slice(0,4)!==value)setReleaseDate(''); }} />
        </Field>
        <Field label="Жанр">
          <input className="input" value={genre} onChange={(e) => setGenre(e.target.value)} />
        </Field>
        <Field label="Тип">
          <ReleaseTypeSelect value={type} onChange={setType} />
        </Field>
      </div>
      <div className="mt-3"><Field label="Дата релиза (необязательно)"><input type="date" className="input" value={releaseDate} onChange={e => { setReleaseDate(e.target.value); if(e.target.value)setYear(e.target.value.slice(0,4)); }} /></Field></div>
      {dirty && (
        <div className="mt-3 flex justify-end">
          <Button variant="primary" small icon="check" busy={busy} disabled={!title.trim() || !artist.trim()} onClick={save}>
            Проверить изменения
          </Button>
        </div>
      )}
    </div>
  );
}

function TrackEditSheet({ track, onClose, onSaved }: { track: LibTrackOut | null; onClose: () => void; onSaved: (t: LibTrackOut) => void }) {
  const { review, sheet } = useLibraryReview();
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [trackNo, setTrackNo] = useState('');
  const [discNo, setDiscNo] = useState('');
  const [genre, setGenre] = useState('');
  const [explicit, setExplicit] = useState('unknown');
  const [busy, setBusy] = useState(false);
  const [linking, setLinking] = useState(false);
  useEffect(() => setLinking(false), [track?.id]);

  const bind = async (catalog_ref: string | null) => {
    if (!track) return;
    setBusy(true);
    const saved = await attempt(() => request<LibTrackOut>('PUT', `/api/library/tracks/${track.id}/catalog-link`, {
      json: { catalog_ref },
    }), catalog_ref ? 'Привязка сохранена' : 'Привязка снята');
    setBusy(false);
    if (saved) onSaved(saved);
  };

  useEffect(() => {
    if (!track) return;
    setTitle(track.title);
    setArtist(track.artist);
    setTrackNo(track.track_no ? String(track.track_no) : '');
    setDiscNo(track.disc_no ? String(track.disc_no) : '');
    setGenre(track.genre ?? '');
    setExplicit(track.explicit == null ? 'unknown' : String(track.explicit));
  }, [track]);

  const save = async () => {
    if (!track) return;
    setBusy(true);
    const r = await attempt(
      () =>
        review({ action: 'track', id: track.id, fields: {
          title: title.trim(),
          artist: artist.trim(),
          track_no: toIntOrNull(trackNo),
          disc_no: toIntOrNull(discNo),
          genre: genre.trim() || null,
          explicit: explicit === 'unknown' ? null : explicit === 'true',
        } }).then(async (result) => result ? (await api.libAlbum(track.album_id!)).tracks?.find(t => t.id === track.id) ?? null : null),
      'Теги сохранены',
    );
    setBusy(false);
    if (r) onSaved(r);
  };

  return (
    <>
    <Sheet
      open={!!track}
      onClose={onClose}
      title="Теги трека"
      footer={
        <Button variant="primary" block busy={busy} disabled={!title.trim() || !artist.trim()} onClick={save}>
          Проверить изменения
        </Button>
      }
    >
      <div className="space-y-4">
        <Field label="Название">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Исполнитель">
          <input className="input" value={artist} onChange={(e) => setArtist(e.target.value)} />
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="№ трека">
            <input className="input" inputMode="numeric" value={trackNo} onChange={(e) => setTrackNo(e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Диск">
            <input className="input" inputMode="numeric" value={discNo} onChange={(e) => setDiscNo(e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Жанр">
            <input className="input" value={genre} onChange={(e) => setGenre(e.target.value)} placeholder="Не задано" />
          </Field>
        </div>
        <Field label="Содержание 18+"><select className="input" value={explicit} onChange={(e) => setExplicit(e.target.value)}><option value="unknown">Не указано</option><option value="true">Да</option><option value="false">Нет</option></select></Field>
        {track?.source === 'upload' && <div className="space-y-2">
          <p className="text-sm text-muted">{track.catalog_ref ? `Запись каталога · ${track.catalog_ref}` : 'Привязка к каталогу не задана'}</p>
          <div className="flex flex-wrap gap-2">
            <Button small disabled={busy} onClick={() => setLinking(v => !v)}>{track.catalog_ref ? 'Изменить привязку' : 'Выбрать запись каталога'}</Button>
            {track.catalog_ref && <Button small disabled={busy} onClick={() => void bind(null)}>Снять привязку</Button>}
          </div>
          {linking && !busy && <CatalogLinkPicker artist={track.artist} title={track.title}
            onClose={() => setLinking(false)} onPick={row => void bind(row.ref)} />}
        </div>}
        {track && <p className="break-all text-xs text-dim">{track.path}</p>}
      </div>
    </Sheet>
    {sheet}
    </>
  );
}
