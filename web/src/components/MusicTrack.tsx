import { useEffect, useMemo, useRef, useState } from 'react';
import { request, withQuery } from '../api/client';
import { useAsync } from '../lib/hooks';
import { parseLrc } from '../lib/music';
import { useSession } from '../lib/session';
import { attempt } from '../lib/ui';
import { Button, Field, Loading, Notice } from './ui';

interface Personal {
  note: string;
  tags: string[];
  plain_lyrics: string;
  synced_lyrics: string;
  artist: string;
  title: string;
  lyrics_source: string;
}
interface Lyrics {
  plain_lyrics: string;
  synced_lyrics: string;
  source: string;
}
interface FoundLyrics extends Partial<Lyrics> {
  found: boolean;
  instrumental?: boolean;
}

function lookupLyrics(artist: string, title: string, duration?: number, signal?: AbortSignal) {
  return request<FoundLyrics>('GET', withQuery('/api/music/lyrics/find', {
    artist: artist.trim(), title: title.trim(),
    duration: duration && Number.isFinite(duration) ? Math.min(3600, Math.max(1, Math.round(duration))) : undefined,
  }), { signal });
}

interface TrackData {
  ref: string;
  personal: Partial<Personal>;
  shared: Partial<Lyrics>;
  lyrics: { plain: string; synced: string; source: string };
  version_ref: string;
  can_confirm_version?: boolean;
  version: { status: string; note?: string; original_ref?: string | null };
}
const empty: Personal = {
  note: '',
  tags: [],
  plain_lyrics: '',
  synced_lyrics: '',
  artist: '',
  title: '',
  lyrics_source: '',
};
const labels: Record<string, string> = {
  unknown: 'Версия не подтверждена',
  original: 'Оригинал · подтверждено',
  edited: 'Изменённая версия · подтверждено',
};
interface LyricsRequest {
  refId?: string;
  artist?: string;
  title?: string;
  autoArtist?: string;
  autoTitle?: string;
  duration?: number;
  playedRef?: string;
  resolvedKey?: string;
}

export function useTrackLyrics({ refId, artist, title, autoArtist, autoTitle, duration, playedRef, resolvedKey }: LyricsRequest,
                               automaticEnabled = true) {
  const key = JSON.stringify([refId, playedRef, resolvedKey]);
  const res = useAsync(async signal => ({
    key,
    data: await request<TrackData>('GET', withQuery('/api/music/track', { ref: refId, played_ref: playedRef }), { signal }),
  }), [key], !!refId);
  const { reload } = res;
  useEffect(() => {
    if (!refId) return;
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === refId) reload(true);
    };
    window.addEventListener('qqmusic:lyrics-changed', changed);
    return () => window.removeEventListener('qqmusic:lyrics-changed', changed);
  }, [refId, reload]);
  const data = res.data?.key === key ? res.data.data : undefined;
  const searchArtist = autoArtist?.trim() || artist?.trim() || '';
  const searchTitle = autoTitle?.trim() || title?.trim() || '';
  const searchDuration = duration && Number.isFinite(duration) ? Math.min(3600, Math.max(1, Math.round(duration))) : undefined;
  const searchKey = JSON.stringify([key, searchArtist, searchTitle, searchDuration]);
  const savedLyrics = data?.lyrics;
  const hasSaved = !!(savedLyrics?.plain.trim() || savedLyrics?.synced.trim());
  const shouldFind = !!(automaticEnabled && savedLyrics && !hasSaved && searchArtist && searchTitle);
  const automatic = useAsync(async signal => ({
    key: searchKey, data: await lookupLyrics(searchArtist, searchTitle, searchDuration, signal),
  }), [searchKey], shouldFind);
  const fromSource = shouldFind && !automatic.error && automatic.data?.key === searchKey ? automatic.data.data : undefined;
  const lyric = hasSaved && savedLyrics ? savedLyrics : {
    plain: fromSource?.plain_lyrics ?? '', synced: fromSource?.synced_lyrics ?? '', source: fromSource?.source ?? '',
  };
  const lines = useMemo(() => parseLrc(lyric.synced), [lyric.synced]);
  const available = !!(lyric.plain.trim() || lines.length);
  const missing = !available && !!fromSource && !automatic.loading;
  return {
    res: { ...res, data }, automatic, fromSource, shouldFind, lyric, lines, available, missing, searchArtist, searchTitle,
  };
}

type MusicTrackProps = LyricsRequest & {
  refId: string;
  artist: string;
  title: string;
  position?: number;
  onSeek?: (time: number) => void;
  immersive?: boolean;
  onLyricsReady?: (ready: boolean) => void;
};

export function MusicTrack(props: MusicTrackProps) {
  const lyrics = useTrackLyrics(props);
  return <MusicTrackContent {...props} lyrics={lyrics} />;
}

export function MusicTrackContent({
  refId, artist, title, duration, position = 0, onSeek, immersive = false, onLyricsReady, lyrics,
}: MusicTrackProps & { lyrics: ReturnType<typeof useTrackLyrics> }) {
  const { me } = useSession();
  const { res, automatic, shouldFind, fromSource, lyric, lines, available, searchArtist, searchTitle } = lyrics;
  const [edit, setEdit] = useState(false),
    [busy, setBusy] = useState(false),
    [own, setOwn] = useState<Personal>(empty),
    [shared, setShared] = useState<Lyrics>({
      plain_lyrics: '',
      synced_lyrics: '',
      source: '',
    });
  const [status, setStatus] = useState('unknown'),
    [versionNote, setVersionNote] = useState(''),
    [original, setOriginal] = useState('');
  const [findMessage, setFindMessage] = useState('');
  const lyricBox = useRef<HTMLDivElement>(null),
    activeLine = useRef<HTMLButtonElement>(null);
  const [following, setFollowing] = useState(true);
  const resumeScroll = useRef<number | undefined>(undefined);
  const reading = immersive && available && !edit && !res.error;
  useEffect(() => {
    onLyricsReady?.(reading);
    return () => onLyricsReady?.(false);
  }, [onLyricsReady, reading]);
  let active = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].time <= position) { active = i; break; }
  }
  const holdScroll = () => {
    if (!lines.length) return;
    setFollowing(false);
    window.clearTimeout(resumeScroll.current);
    resumeScroll.current = window.setTimeout(() => setFollowing(true), 6000);
  };
  useEffect(() => {
    setFollowing(true);
    return () => window.clearTimeout(resumeScroll.current);
  }, [refId]);
  useEffect(() => {
    const box = lyricBox.current;
    if (!box || !following || !lines.length) return;
    const text = activeLine.current?.getBoundingClientRect();
    const area = box.getBoundingClientRect();
    const target = text ? box.scrollTop + text.top - area.top - (area.height - text.height) * 0.46 : 0;
    box.scrollTo({ top: Math.max(0, target), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [active, lines, following]);
  const begin = () => {
    const d = res.data;
    if (!d) return;
    setOwn({ ...empty, ...d.personal, artist, title });
    setShared({ plain_lyrics: '', synced_lyrics: '', source: '', ...d.shared });
    setStatus(d.version.status);
    setVersionNote(d.version.note ?? '');
    setOriginal(d.version.original_ref ?? '');
    setEdit(!edit);
  };
  const save = async () => {
    setBusy(true);
    const result = await attempt(
      () =>
        request('PUT', withQuery('/api/music/personal', { ref: refId }), {
          json: {
            ...own,
            tags: own.tags.map((tag) => tag.trim()).filter(Boolean),
          },
        }),
      'Личные данные сохранены',
    );
    if (result) {
      window.dispatchEvent(new CustomEvent('qqmusic:lyrics-changed', { detail: refId }));
      setEdit(false);
    }
    setBusy(false);
  };
  const publish = async () => {
    setBusy(true);
    const result = await attempt(
      () =>
        request('PUT', withQuery('/api/music/lyrics', { ref: refId }), {
          json: shared,
        }),
      'Общий текст опубликован',
    );
    if (result) window.dispatchEvent(new CustomEvent('qqmusic:lyrics-changed', { detail: refId }));
    setBusy(false);
  };
  const confirmVersion = async () => {
    setBusy(true);
    const result = await attempt(
      () =>
        request('PUT', '/api/music/version', {
          json: {
            ref: res.data?.version_ref,
            status,
            note: versionNote,
            original_ref: original || null,
          },
        }),
      'Версия сохранена для всех',
    );
    if (result) res.reload(true);
    setBusy(false);
  };
  const find = async () => {
    setBusy(true);
    setFindMessage('');
    const found = await attempt(() => lookupLyrics(searchArtist, searchTitle, duration));
    if (found?.found) {
      setOwn((value) => ({
        ...value,
        plain_lyrics: found.plain_lyrics ?? '',
        synced_lyrics: found.synced_lyrics ?? '',
        lyrics_source: found.source ?? '',
      }));
      setShared({
        plain_lyrics: found.plain_lyrics ?? '',
        synced_lyrics: found.synced_lyrics ?? '',
        source: found.source ?? '',
      });
      setFindMessage(
        found.instrumental
          ? 'Источник пометил запись как инструментальную.'
          : 'Текст найден. Проверьте его и сохраните.',
      );
    } else if (found) setFindMessage('Текст не найден. Можно добавить его вручную.');
    setBusy(false);
  };
  return (
    <section className={immersive ? 'player-lyrics' : 'space-y-4 rounded-2xl border border-line bg-surface p-4'}
      data-reading={reading || undefined} data-editing={immersive && edit || undefined} aria-label="Текст, версия и заметки">
      <div className={`flex flex-wrap items-center justify-between gap-2 ${immersive ? 'player-lyrics-heading' : ''}`}>
        <h2 className={reading ? 'sr-only' : 'font-semibold'}>{immersive ? 'Текст песни' : 'Текст и версия трека'}</h2>
        <Button small disabled={!res.data || res.loading} onClick={begin}>
          {edit ? 'Закрыть редактор' : 'Текст и заметки'}
        </Button>
      </div>
      {res.loading && !res.data ? (
        <Loading />
      ) : res.error ? (
        <Notice kind="error">{res.error}</Notice>
      ) : (
        res.data && (
          <>
            {(!reading || res.data.version.status === 'edited') && (
              <p className={res.data.version.status === 'edited' ? 'text-sm text-warn' : 'text-sm text-muted'}>
                {labels[res.data.version.status] ?? labels.unknown}
              </p>
            )}
            {!reading && res.data.version.note && <p className="text-sm text-muted">{res.data.version.note}</p>}
            <div ref={lyricBox} className={immersive ? 'player-lyrics-scroll overflow-y-auto' : 'max-h-80 space-y-3 overflow-y-auto'} aria-label="Текст песни" tabIndex={lines.length ? 0 : undefined}
              onTouchMove={holdScroll} onWheel={(event) => { if (event.deltaY) holdScroll(); }}
              onPointerDown={(event) => {
                const box = event.currentTarget;
                if (event.target === box && box.offsetWidth > box.clientWidth &&
                    event.clientX >= box.getBoundingClientRect().left + box.clientWidth) holdScroll();
              }}
              onKeyDown={(event) => {
                if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) holdScroll();
              }}>
              {lines.length ? (
                lines.map((line, i) => (
                  <button
                    ref={i === active ? activeLine : undefined}
                    type="button"
                    key={`${line.time}:${i}`}
                    disabled={!onSeek}
                    onClick={() => {
                      window.clearTimeout(resumeScroll.current);
                      setFollowing(true);
                      onSeek?.(line.time);
                    }}
                    aria-current={i === active ? 'true' : undefined}
                    data-near={reading && Math.abs(i - Math.max(active, 0)) <= 1 ? true : undefined}
                    className={immersive ? 'player-lyric-line' : `block w-full text-left leading-7 ${i === active ? 'font-semibold text-accent' : 'text-muted'}`}
                  >
                    {line.text || '♪'}
                  </button>
                ))
              ) : (
                <p className={immersive ? 'player-lyric-line whitespace-pre-wrap' : 'whitespace-pre-wrap leading-7 text-muted'}>
                  {lyric.plain || (shouldFind && !fromSource && !automatic.error ? 'Ищем текст…' :
                    fromSource?.instrumental ? 'Инструментальная запись' :
                    shouldFind && automatic.error ? 'Не удалось загрузить текст.' : 'Текст не найден.') }
                </p>
              )}
            </div>
            {shouldFind && automatic.error && <Button small onClick={() => automatic.reload()}>Повторить поиск текста</Button>}
            {lyric.source &&
              (lyric.source.startsWith('https://') ? (
                <a
                  className="text-xs text-muted underline"
                  data-lyric-source
                  href={lyric.source}
                  target="_blank"
                  rel="noreferrer"
                >
                  Источник текста
                </a>
              ) : (
                <p className="text-xs text-muted" data-lyric-source>{lyric.source}</p>
              ))}
            {!reading && (res.data.personal.note || res.data.personal.tags?.length) && (
              <div className="rounded-xl bg-raised p-3">
                <p className="text-xs text-muted">Только для вас · {res.data.personal.tags?.join(' · ')}</p>
                <p className="whitespace-pre-wrap text-sm">{res.data.personal.note}</p>
              </div>
            )}
            {edit && (
              <div className="space-y-4 border-t border-line pt-4">
                <p className="text-sm text-muted">
                  Личный текст, метки и заметки видны только вашему аккаунту. Синхронизация: строки вида
                  [00:12.50]Текст.
                </p>
                <Field label="Мои метки через запятую">
                  <input
                    className="input"
                    maxLength={800}
                    value={own.tags.join(', ')}
                    onChange={(e) =>
                      setOwn({
                        ...own,
                        tags: e.target.value
                          .split(',')
                          .map((tag) => tag.trimStart())
                          .slice(0, 20),
                      })
                    }
                  />
                </Field>
                <Field label="Моя заметка">
                  <textarea
                    className="input min-h-20"
                    maxLength={4000}
                    value={own.note}
                    onChange={(e) => setOwn({ ...own, note: e.target.value })}
                  />
                </Field>
                <Button small busy={busy} disabled={!artist || !title} onClick={() => void find()}>
                  Найти текст в LRCLIB
                </Button>
                <p className="text-xs text-muted">
                  В LRCLIB будут отправлены исполнитель, название и длительность. Результат можно проверить перед
                  сохранением.
                </p>
                {findMessage && <Notice>{findMessage}</Notice>}
                <Field label="Мой текст песни">
                  <textarea
                    className="input min-h-32"
                    maxLength={40000}
                    value={own.plain_lyrics}
                    onChange={(e) => setOwn({ ...own, plain_lyrics: e.target.value })}
                  />
                </Field>
                <Field label="Мой синхронизированный текст (LRC)">
                  <textarea
                    className="input min-h-32"
                    maxLength={40000}
                    value={own.synced_lyrics}
                    onChange={(e) => setOwn({ ...own, synced_lyrics: e.target.value })}
                  />
                </Field>
                <Button variant="primary" busy={busy} onClick={() => void save()}>
                  Сохранить только для меня
                </Button>
                {me.is_admin && (
                  <details className="space-y-4 rounded-xl border border-line p-3">
                    <summary className="cursor-pointer font-semibold">Общие данные · администратор</summary>
                    <p className="text-sm text-muted">
                      Подтверждение относится к конкретному файлу. Отметка Explicit сама по себе не подтверждает
                      отсутствие цензуры.
                    </p>
                    <Field label="Версия">
                      <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
                        <option value="unknown">Не подтверждена</option>
                        <option value="original">Оригинал</option>
                        <option value="edited">Изменённая</option>
                      </select>
                    </Field>
                    <Field label="Основание подтверждения">
                      <textarea
                        className="input"
                        maxLength={2000}
                        value={versionNote}
                        onChange={(e) => setVersionNote(e.target.value)}
                      />
                    </Field>
                    <Field label="Ссылка ref на оригинал">
                      <input
                        className="input"
                        value={original}
                        onChange={(e) => setOriginal(e.target.value)}
                        placeholder="file:yt_reupload:… или nd:…"
                      />
                    </Field>
                    <p className="break-all text-xs text-muted">Текущий файл: {res.data.version_ref}</p>
                    {!res.data.can_confirm_version && (
                      <p className="text-sm text-muted">
                        Для подтверждения выберите конкретный файл в поиске или трек в библиотеке.
                      </p>
                    )}
                    <Button busy={busy} disabled={!res.data.can_confirm_version} onClick={() => void confirmVersion()}>
                      Сохранить подтверждение
                    </Button>
                    <Field label="Общий текст">
                      <textarea
                        className="input min-h-32"
                        maxLength={40000}
                        value={shared.plain_lyrics}
                        onChange={(e) => setShared({ ...shared, plain_lyrics: e.target.value })}
                      />
                    </Field>
                    <Field label="Общий LRC">
                      <textarea
                        className="input min-h-32"
                        maxLength={40000}
                        value={shared.synced_lyrics}
                        onChange={(e) =>
                          setShared({
                            ...shared,
                            synced_lyrics: e.target.value,
                          })
                        }
                      />
                    </Field>
                    <Field label="Источник общего текста (HTTPS)">
                      <input
                        className="input"
                        value={shared.source}
                        onChange={(e) => setShared({ ...shared, source: e.target.value })}
                      />
                    </Field>
                    <Button busy={busy} onClick={() => void publish()}>
                      Опубликовать текст для всех
                    </Button>
                  </details>
                )}
              </div>
            )}
          </>
        )
      )}
    </section>
  );
}
