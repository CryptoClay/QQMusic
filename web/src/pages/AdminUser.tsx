import type { ReactNode } from 'react';
import { api } from '../api/client';
import type { AdminUserDetailOut } from '../api/types';
import { ErrorState, Loading, PageHeader, SectionTitle, Segmented } from '../components/ui';
import { setQuery } from '../lib/insights';
import { useRoute } from '../lib/router';
import { ListeningTab } from './insights/Listening';
import { MapTab } from './insights/MapTab';
import { MixesTab, WavesTab } from './insights/Recs';
import { TasteTab } from './insights/Taste';
import { downloadStatusLabel, fmtDate, fmtWhen } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { useSession } from '../lib/session';
import { lastActivity, Stat, UserBadges } from './Admin';

const TABS = [
  { value: 'overview', label: 'Обзор' },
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
        {tab === 'listening' ? (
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

function OverviewTab({ u }: { u: AdminUserDetailOut }) {
  return (
    <>
      <div data-reveal className="grid grid-cols-2 gap-2 px-4 min-[400px]:grid-cols-3">
        <Stat value={String(u.downloads_done)} label="скачано" />
        <Stat value={String(u.tracks_added)} label="в библиотеке" />
        <Stat value={String(u.uploads)} label="своих файлов" />
        <Stat value={u.starred_songs == null ? '—' : String(u.starred_songs)} label="♥ понравилось" />
        <Stat value={u.playlists == null ? '—' : String(u.playlists)} label="плейлистов" />
        {u.downloads_active > 0
          ? <Stat value={String(u.downloads_active)} label={u.downloads_failed ? `качается, ${u.downloads_failed} с ошибкой` : 'качается'} />
          : <Stat value={String(u.downloads_failed)} label="не скачалось" />}
      </div>

      {u.recent_downloads.length > 0 && (
        <>
          <SectionTitle>Последние загрузки</SectionTitle>
          <ul data-reveal className="qq-account-panel mx-4 overflow-hidden text-sm">
            {u.recent_downloads.map((d, i) => (
              <li key={i} className="flex min-h-12 items-center gap-3 border-b border-line/60 px-4 py-2 last:border-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{d.title || '—'}</span>
                  <span className="block truncate text-xs text-muted">
                    {d.artist} · {fmtWhen(d.created_at)}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted">{downloadStatusLabel(d.status)}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <SectionTitle>Аккаунт</SectionTitle>
      <dl data-reveal className="qq-account-panel mx-4 overflow-hidden text-sm">
        <Row k="Роль" v={u.is_admin ? 'Администратор' : 'Пользователь'} />
        <Row k="Приглашение" v={u.invite_note ?? (u.email ? 'нет, по почте' : '—')} />
        {u.email && <Row k="Почта" v={u.email} />}
        <Row k="Аккаунт в Хабе с" v={fmtDate(u.created_at)} />
        <Row k="Последний раз в Хабе" v={fmtWhen(u.last_seen_at) || '—'} />
        <Row k="Последний раз в плеере" v={fmtWhen(u.player_seen_at) || '—'} />
        <Row k="Google" v={u.google_email || 'не привязан'} />
      </dl>

    </>
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-3 border-b border-line/60 px-4 py-2 last:border-0">
      <dt className="flex-1 text-muted">{k}</dt>
      <dd className="min-w-0 truncate text-right">{v}</dd>
    </div>
  );
}
