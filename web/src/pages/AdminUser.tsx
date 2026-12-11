import { useState, type ReactNode } from 'react';
import { api, request } from '../api/client';
import type { AdminUserDetailOut } from '../api/types';
import { Button, ErrorState, Loading, PageHeader, Segmented } from '../components/ui';
import { setQuery } from '../lib/insights';
import { useRoute } from '../lib/router';
import { ListeningTab } from './insights/Listening';
import { MapTab } from './insights/MapTab';
import { MixesTab, WavesTab } from './insights/Recs';
import { TasteTab } from './insights/Taste';
import { downloadStatusLabel, fmtDate, fmtWhen, providerLabel, sourceFailureLabels } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { attempt, toast } from '../lib/ui';
import { useSession } from '../lib/session';
import { lastActivity, UserBadges } from './Admin';

const TABS = [
  { value: 'overview', label: 'Обзор' },
  { value: 'failures', label: 'Ошибки загрузки' },
  { value: 'listening', label: 'Прослушивания' },
  { value: 'taste', label: 'Вкус' },
  { value: 'map', label: 'Карта' },
  { value: 'mixes', label: 'Миксы' },
  { value: 'waves', label: 'Волна' },
] as const;

type TabKey = (typeof TABS)[number]['value'];

const tabOf = (v: string | null): TabKey => TABS.find((t) => t.value === v)?.value ?? 'overview';

/** `/admin/user/:id?tab=…` — the user with tabs; the tab and its filters live in the address. */
export function AdminUserPage({ id }: { id: number }) {
  const { me } = useSession();
  const res = useAsync((s) => api.adminUser(id, s), [id], me.is_admin);
  const u = res.data;
  const tab = tabOf(useRoute().query.get('tab'));
  if (!me.is_admin) return <ErrorState text="Требуются права администратора" />;

  return (
    <div className="pb-6">
      <PageHeader title="Карточка пользователя" back="/admin" />
      {u && <div data-reveal className="qq-account-panel mx-4 mb-4 flex min-w-0 items-center gap-3 p-4">
        <span className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-accent/15 text-lg font-bold uppercase text-accent">{u.username.slice(0, 1)}</span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="break-words font-semibold [overflow-wrap:anywhere]">{u.name || u.username}</h2>
            <UserBadges u={u} />
          </div>
          <p className="mt-1 break-words text-xs text-muted">{[
            u.name && u.name !== u.username ? `@${u.username}` : null, fmtWhen(lastActivity(u)) || 'Нет активности',
          ].filter(Boolean).join(' · ')}</p>
        </div>
      </div>}
      <div className="qq-account-detail-tabs px-4 pb-3">
        <Segmented<TabKey> label="Разделы" value={tab} options={[...TABS]} onChange={(v) => setQuery({ tab: v === 'overview' ? null : v })} />
      </div>
      <div key={tab} data-reveal>
        {tab === 'failures' ? (
          <DownloadFailures userId={id} onRetry={() => res.reload(true)} />
        ) : tab === 'listening' ? (
          <ListeningTab userId={id} />
        ) : tab === 'taste' ? (
          <TasteTab userId={id} />
        ) : tab === 'map' ? (
          <MapTab userId={id} />
        ) : tab === 'mixes' ? (
          <MixesTab userId={id} />
        ) : tab === 'waves' ? (
          <WavesTab userId={id} />
        ) : res.loading ? (
          <Loading />
        ) : res.error || !u ? (
          <ErrorState text={res.error ?? 'Не найдено'} onRetry={() => res.reload()} />
        ) : (
          <OverviewTab u={u} />
        )}
      </div>
    </div>
  );
}

type FailedDownload = {
  id: number;
  title: string | null;
  artist: string | null;
  provider: string | null;
  reason: string | null;
  status: string;
  updated_at: string;
};
const FAILURES_PAGE_SIZE = 30;

function DownloadFailures({ userId, onRetry }: { userId: number; onRetry: () => void }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const url = `/api/admin/users/${userId}/download-failures`;
  const res = useAsync((signal) => request<{ items: FailedDownload[]; total: number }>('GET', `${url}?offset=${offset}`, { signal }), [url, offset]);
  const items = res.data?.items ?? [];
  const total = res.data?.total ?? 0;
  const move = (pageOffset: number) => {
    setSelected([]);
    setOffset(pageOffset);
  };
  const retry = async () => {
    setBusy(true);
    try {
      const result = await attempt(() => request<{ queued: number; skipped: number }>('POST', `${url}/retry`, { json: { ids: selected } }));
      if (!result) return;
      toast(result.queued ? `Возвращено в очередь: ${result.queued}${result.skipped ? ` · Пропущено: ${result.skipped}` : ''}` : 'Выбранные загрузки уже обработаны');
      setSelected([]);
      res.reload();
      onRetry();
    } finally { setBusy(false); }
  };
  if (res.loading) return <Loading />;
  if (res.error) return <ErrorState text={res.error} onRetry={() => res.reload()} />;
  return (
    <section className="qq-account-panel mx-4 min-w-0 overflow-hidden" aria-labelledby="account-failures">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 id="account-failures" className="font-semibold">Ошибки загрузки <span className="text-sm text-muted">· {total}</span></h2>
        <div className="flex flex-wrap gap-2">
          {!!items.length && <Button small disabled={busy} onClick={() => setSelected(selected.length === items.length ? [] : items.map((item) => item.id))}>
            {selected.length === items.length ? 'Снять выбор' : 'Выбрать страницу'}
          </Button>}
          <Button small variant="primary" busy={busy} disabled={!selected.length} onClick={() => void retry()}>Повторить{selected.length ? ` · ${selected.length}` : ''}</Button>
        </div>
      </header>
      {items.length > 0 ? <ul>
        {items.map((item) => <li key={item.id} className="border-b border-line/60 last:border-0">
          <label className="flex min-h-16 cursor-pointer items-start gap-3 px-4 py-3 hover:bg-hover">
            <input type="checkbox" className="mt-1 shrink-0 accent-accent" checked={selected.includes(item.id)} disabled={busy}
              onChange={(e) => setSelected(e.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id))} />
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              <span className="block text-sm font-medium">{item.title || 'Без названия'}{item.artist ? ` · ${item.artist}` : ''}</span>
              <span className="mt-0.5 block text-xs text-muted">
                {item.reason ? (sourceFailureLabels[item.reason] ?? downloadStatusLabel(item.status)) : downloadStatusLabel(item.status)}
              </span>
              <span className="mt-0.5 block text-xs text-muted">{item.provider ? providerLabel(item.provider) : 'Источник не определён'} · {fmtWhen(item.updated_at)}</span>
            </span>
          </label>
        </li>)}
      </ul> : <p className="px-4 py-4 text-sm text-muted">{total ? 'На этой странице больше нет ошибок.' : 'Ошибок загрузки нет.'}</p>}
      {(offset > 0 || total > FAILURES_PAGE_SIZE) && <nav aria-label="Страницы ошибок загрузки" className="flex items-center justify-between gap-2 border-t border-line p-3">
        <Button small disabled={busy || !offset} onClick={() => move(Math.max(0, offset - FAILURES_PAGE_SIZE))}>Назад</Button>
        <span className="text-xs text-muted">Страница {offset / FAILURES_PAGE_SIZE + 1}</span>
        <Button small disabled={busy || offset + FAILURES_PAGE_SIZE >= total} onClick={() => move(offset + FAILURES_PAGE_SIZE)}>Дальше</Button>
      </nav>}
    </section>
  );
}

function OverviewTab({ u }: { u: AdminUserDetailOut }) {
  return (
    <div className="grid items-start gap-4 px-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <section data-reveal className="qq-account-panel min-w-0 overflow-hidden" aria-labelledby="account-downloads">
        <h2 id="account-downloads" className="px-4 pb-2 pt-4 font-semibold">Последние загрузки</h2>
        <dl className="grid grid-cols-3 divide-x divide-line border-b border-line px-2 py-3">
          <ActivityCount label="Скачано" value={u.downloads_done} />
          <ActivityCount label="В очереди" value={u.downloads_active} />
          <ActivityCount label="С ошибкой" value={u.downloads_failed} warning={u.downloads_failed > 0} />
        </dl>
        <div className="border-b border-line px-3 py-1">
          <Button small variant="ghost" onClick={() => setQuery({ tab: 'failures' })}>Ошибки загрузки</Button>
        </div>
        {u.recent_downloads.length ? (
          <ul className="text-sm">
            {u.recent_downloads.map((d, i) => (
              <li key={i} className="flex min-h-12 items-center gap-3 border-b border-line/60 px-4 py-2 last:border-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{d.title || '—'}</span>
                  <span className="block truncate text-xs text-muted">
                    {[d.artist, fmtWhen(d.created_at)].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className="max-w-[35%] text-right text-xs text-muted">{downloadStatusLabel(d.status)}</span>
              </li>
            ))}
          </ul>
        ) : <p className="px-4 py-3 text-sm text-muted">Загрузок пока нет.</p>}
      </section>

      <div className="space-y-4">
        <section data-reveal className="qq-account-panel min-w-0 overflow-hidden" aria-labelledby="account-details">
          <h2 id="account-details" className="border-b border-line px-4 py-3 font-semibold">Аккаунт</h2>
          <dl className="text-sm">
            <Row k="Роль" v={u.is_admin ? 'Администратор' : 'Пользователь'} />
            <Row k="Приглашение" v={u.invite_note ?? (u.email ? 'нет, по почте' : '—')} />
            {u.email && <Row k="Почта" v={u.email} />}
            <Row k="Дата регистрации" v={fmtDate(u.created_at) || '—'} />
            <Row k="Последний визит" v={fmtWhen(u.last_seen_at) || '—'} />
            <Row k="Последний раз в плеере" v={fmtWhen(u.player_seen_at) || '—'} />
            <Row k="Google" v={u.google_email || 'не привязан'} />
          </dl>
        </section>
        <section data-reveal className="qq-account-panel min-w-0 overflow-hidden" aria-labelledby="account-music">
          <h2 id="account-music" className="border-b border-line px-4 py-3 font-semibold">Музыка</h2>
          <dl className="text-sm">
            <Row k="Добавлено в библиотеку" v={u.tracks_added} />
            <Row k="Загружено своих файлов" v={u.uploads} />
            <Row k="Понравилось" v={u.starred_songs ?? '—'} />
            <Row k="Плейлисты" v={u.playlists ?? '—'} />
          </dl>
        </section>
      </div>
    </div>
  );
}

function ActivityCount({ label, value, warning }: { label: string; value: number; warning?: boolean }) {
  return (
    <div className="min-w-0 px-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`mt-1 text-lg font-bold tabular-nums ${warning ? 'text-warn' : ''}`}>{value}</dd>
    </div>
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-3 border-b border-line/60 px-4 py-2 last:border-0">
      <dt className="min-w-0 flex-1 text-muted">{k}</dt>
      <dd className="max-w-[58%] break-words text-right [overflow-wrap:anywhere]">{v}</dd>
    </div>
  );
}
