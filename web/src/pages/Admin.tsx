import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api/client';
import type { AdminUserOut, InviteOut } from '../api/types';
import { Icon } from '../components/Icon';
import { Button, Empty, ErrorState, Field, IconButton, PageHeader, Segmented, Sheet, SkeletonRows, cx } from '../components/ui';
import { fmtDate, fmtWhen, parseTime } from '../lib/format';
import { useAsync } from '../lib/hooks';
import { Link, useRoute } from '../lib/router';
import { useSession } from '../lib/session';
import { EMBEDDED } from '../lib/embedded';
import { canShare, copyText, shareText } from '../lib/share';
import { attempt, confirmDialog, toast } from '../lib/ui';

const DAYS = [
  { value: '1', label: '1 день' },
  { value: '7', label: '7 дней' },
  { value: '30', label: '30 дней' },
];

export function AdminPage() {
  const { me } = useSession();
  const users = useAsync(api.adminUsers, [], me.is_admin);
  const invites = useAsync(api.invites, [], me.is_admin);
  const showInvites = useRoute().query.get('tab') === 'invites';
  const [query, setQuery] = useState('');
  const [role, setRole] = useState('all');
  const [creating, setCreating] = useState(false);
  const [shown, setShown] = useState<InviteOut>();

  const revoke = async (inv: InviteOut) => {
    const ok = await confirmDialog({
      title: 'Отозвать приглашение?',
      body: `Код ${inv.code}${inv.note ? ` (${inv.note})` : ''} перестанет действовать.`,
      okLabel: 'Отозвать',
      danger: true,
    });
    if (!ok) return;
    if (await attempt(() => api.deleteInvite(inv.id), 'Приглашение отозвано')) {
      invites.setData((prev) => prev?.filter((i) => i.id !== inv.id));
    }
  };

  const active = invites.data?.filter((i) => i.status === 'active') ?? [];
  const past = invites.data?.filter((i) => i.status !== 'active') ?? [];
  const q = query.trim().toLocaleLowerCase();
  const filtered = (users.data?.users ?? []).filter((u) => {
    const matchesRole = role === 'all' || (role === 'admin' && u.is_admin)
      || (role === 'member' && !u.is_admin && u.in_hub) || (role === 'player' && !u.in_hub);
    return matchesRole && [u.username, u.name, u.email, u.google_email]
      .some((value) => value?.toLocaleLowerCase().includes(q));
  });
  if (!me.is_admin) return <Empty icon="lock" title="Требуются права администратора" />;
  const refresh = () => {
    users.reload(true);
    invites.reload(true);
  };

  return (
    <div className="qq-admin-index mx-auto max-w-[1080px] pb-10">
      <PageHeader title="Пользователи" back={EMBEDDED ? undefined : '/more'} right={
        <div className="flex items-center gap-1">
          <IconButton icon="refresh" label="Обновить" className="!hidden sm:!inline-flex" onClick={refresh} />
          <Button small variant="primary" icon="plus" className="!min-h-11 !px-2.5 sm:!px-3.5 max-[400px]:[&_svg]:hidden" onClick={() => setCreating(true)}>Пригласить</Button>
        </div>
      } />
      <div className="px-4">
        <nav className="qq-account-nav mb-4" aria-label="Управление пользователями">
          <Link to="/admin" aria-current={!showInvites ? 'page' : undefined}>Пользователи</Link>
          <Link to="/admin?tab=invites" aria-current={showInvites ? 'page' : undefined}>
            Приглашения{active.length > 0 && <span className="ml-1.5 rounded-full bg-raised px-2 text-xs">{active.length}</span>}
          </Link>
          <IconButton icon="refresh" label="Обновить" className="ml-auto sm:!hidden" onClick={refresh} />
        </nav>
        {showInvites ? (
          <section key="invites" data-reveal className="qq-account-panel overflow-hidden" aria-label="Приглашения">
            {invites.loading ? (
              <SkeletonRows n={2} />
            ) : invites.error ? (
              <ErrorState text={invites.error} onRetry={() => invites.reload()} />
            ) : !active.length && !past.length ? (
              <p className="px-4 py-4 text-sm text-muted">
                Новый человек входит по коду приглашения: создайте код и отправьте его. Код одноразовый.
              </p>
            ) : (
              <ul>
                {active.map((inv) => (
                  <li key={inv.id} className="flex min-h-16 items-center gap-2 border-b border-line/60 py-2 pl-4 pr-1 last:border-0">
                    <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setShown(inv)}>
                      <span className="block font-mono text-base font-semibold tracking-wider">{inv.code}</span>
                      <span className="block truncate text-xs text-muted">
                        {[inv.note, `до ${fmtDate(inv.expires_at)}`].filter(Boolean).join(' · ')}
                      </span>
                    </button>
                    <IconButton icon="send" label="Отправить код" onClick={() => setShown(inv)} />
                    <IconButton icon="trash" label="Отозвать" onClick={() => revoke(inv)} />
                  </li>
                ))}
                {past.map((inv) => (
                  <li key={inv.id} className="flex min-h-14 items-center gap-3 border-b border-line/60 px-4 py-2 text-muted last:border-0">
                    <span className="min-w-0 flex-1">
                      <span className="block font-mono text-sm line-through">{inv.code}</span>
                      <span className="block truncate text-xs">
                        {inv.status === 'used'
                          ? `${inv.note ? inv.note + ' · ' : ''}аккаунт ${inv.used_by ?? '—'} создан ${fmtWhen(inv.used_at)}`
                          : `${inv.note ? inv.note + ' · ' : ''}истёк ${fmtDate(inv.expires_at)}`}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          <section key="users" data-reveal className="qq-account-panel overflow-hidden" aria-label="Список пользователей">
            <div className="flex flex-wrap gap-2 border-b border-line p-3">
              <label className="relative min-w-0 flex-[1_1_12rem]">
                <Icon name="search" size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                <input type="search" className="input !min-h-11 !pl-10" aria-label="Поиск пользователей"
                  placeholder="Имя, логин или почта" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <select aria-label="Роль" className="input !min-h-11 !w-auto max-w-full" value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="all">Все роли</option>
                <option value="admin">Администраторы</option>
                <option value="member">Слушатели</option>
                <option value="player">Только плеер</option>
              </select>
            </div>
            {users.loading ? <SkeletonRows n={3} /> : users.error ? <ErrorState text={users.error} onRetry={() => users.reload()} /> :
              !filtered.length ? <Empty icon="user" title={users.data?.users.length ? 'Пользователи не найдены' : 'Пользователей пока нет'} /> : <>
                <div className="qq-account-grid qq-account-labels border-b border-line text-xs text-muted" aria-hidden="true">
                  <span>Имя</span><span>Роль</span><span>Активность</span><span>Ошибки</span><span />
                </div>
                <ul>
                  {filtered.map((u) => <li key={u.username} className="border-b border-line/60 last:border-0"><UserRow u={u} /></li>)}
                </ul>
              </>}
          </section>
        )}
        <nav data-reveal className="mt-5 grid gap-2 sm:grid-cols-3" aria-label="Администрирование">
          <InsightLink to="/admin/server" icon="refresh" title="Состояние сервера" />
          <InsightLink to="/admin/insights" icon="history" title="Аналитика" />
          <InsightLink to="/admin/taste" icon="heart" title="Веса треков" />
        </nav>
      </div>

      <CreateInviteSheet
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(inv) => {
          setCreating(false);
          invites.setData((prev) => [inv, ...(prev ?? [])]);
          setShown(inv);
        }}
      />
      <InviteSheet invite={shown} onClose={() => setShown(undefined)} />
    </div>
  );
}

function InsightLink({ to, icon, title }: { to: string; icon: 'history' | 'heart' | 'refresh'; title: string }) {
  return (
    <Link to={to} className="flex min-h-11 items-center gap-2 rounded-xl border border-line px-3 text-sm text-muted hover:bg-hover hover:text-fg">
      <Icon name={icon} size={17} className="shrink-0 text-accent" />
      <span className="flex-1">{title}</span>
      <Icon name="chevron" size={15} />
    </Link>
  );
}

/** The latest of the Hub's and the player's last activity. */
export function lastActivity(u: AdminUserOut): string | null {
  const times = [u.last_seen_at, u.player_seen_at].filter((t): t is string => !!t);
  if (!times.length) return null;
  return times.reduce((a, b) => (parseTime(a) > parseTime(b) ? a : b));
}

export function UserBadges({ u }: { u: AdminUserOut }) {
  const badges: ReactNode[] = [];
  if (u.is_admin) badges.push(<Badge key="a">Админ</Badge>);
  if (u.google_email) badges.push(<Badge key="g">Google</Badge>);
  if (u.email) badges.push(<Badge key="e">почта</Badge>);
  if (!u.in_hub) badges.push(<Badge key="p">только плеер</Badge>);
  return <>{badges}</>;
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded-full bg-raised px-2 py-0.5 text-[11px] font-semibold text-muted">{children}</span>;
}

function UserRow({ u }: { u: AdminUserOut }) {
  const seen = lastActivity(u);
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-accent/15 text-sm font-bold uppercase text-accent">{u.username.slice(0, 1)}</span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold" title={u.name || u.username}>{u.name || u.username}</span>
          {u.name && u.name !== u.username && <span className="block truncate text-xs text-muted">@{u.username}</span>}
        </span>
      </span>
      <span className={cx('qq-account-role rounded-full bg-raised px-2 py-1 text-[11px] font-semibold', u.is_admin ? 'text-accent' : 'text-muted')}>
        {u.is_admin ? 'Админ' : u.in_hub ? 'Слушатель' : 'Только плеер'}
      </span>
      <span className="qq-account-seen text-muted">{seen ? fmtWhen(seen) : 'Нет активности'}</span>
      <span className={cx('qq-account-errors', u.downloads_failed ? 'font-semibold text-warn' : 'text-muted')}
        aria-label={u.in_hub ? `Ошибок загрузки: ${u.downloads_failed}` : 'Нет данных о загрузках'}>
        {u.in_hub ? u.downloads_failed || '—' : '—'}{u.downloads_failed > 0 && <span className="ml-1 sm:hidden">с ошибкой</span>}
      </span>
      <span className="qq-account-arrow text-muted">{u.id != null && <Icon name="chevron" size={16} />}</span>
    </>
  );
  return u.id != null
    ? <Link to={`/admin/user/${u.id}`} className="qq-account-grid hover:bg-hover focus-visible:bg-hover">{body}</Link>
    : <div className="qq-account-grid">{body}</div>;
}

export function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-raised px-1 py-2">
      <div className="truncate font-semibold">{value}</div>
      <div className="truncate text-[11px] text-muted">{label}</div>
    </div>
  );
}

function CreateInviteSheet({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (inv: InviteOut) => void }) {
  const [note, setNote] = useState('');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const inv = await attempt(() => api.createInvite({ note: note.trim(), days: Number(days) }));
    setBusy(false);
    if (inv) {
      setNote('');
      onCreated(inv);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Новое приглашение">
      <form onSubmit={submit} className="space-y-4 pb-2">
        <Field label="Для кого">
          <input className="input" placeholder="Например, Анна" maxLength={128} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <div>
          <span className="label">Код действует</span>
          <Segmented label="Срок действия" value={days} options={DAYS} onChange={setDays} />
        </div>
        <p className="text-xs text-muted">Код одноразовый: по нему человек сам выберет имя и пароль. Имя «Для кого» станет его отображаемым именем.</p>
        <Button type="submit" variant="primary" block busy={busy}>
          Создать код
        </Button>
      </form>
    </Sheet>
  );
}

function inviteMessage(inv: InviteOut, hubUrl: string): string {
  const site = hubUrl.replace(/\/$/, '');
  return [
    `Приглашение в QQMusic${inv.note ? ` для: ${inv.note}` : ''}.`,
    `1. Откройте QQMusic: ${site}`,
    '2. На экране входа нажмите «У меня есть код приглашения».',
    `3. Введите код ${inv.code} и придумайте имя и пароль.`,
    `Код действует до ${fmtDate(inv.expires_at)}.`,
  ].join('\n');
}

function InviteSheet({ invite, onClose }: { invite?: InviteOut; onClose: () => void }) {
  const { me } = useSession();
  if (!invite) return null;
  const text = inviteMessage(invite, me.public_hub_url || window.location.origin);
  const copy = async (what: string, done: string) => toast((await copyText(what)) ? done : 'Не удалось скопировать', 'success');
  return (
    <Sheet open onClose={onClose} title="Код приглашения">
      <div className="space-y-4 pb-2 text-center">
        <div className="rounded-xl bg-raised py-5 font-mono text-3xl font-bold tracking-[0.2em]">{invite.code}</div>
        <p className="text-sm text-muted">
          {invite.note ? `Для: ${invite.note}. ` : ''}Действует до {fmtDate(invite.expires_at)}, один раз.
        </p>
        <pre className="whitespace-pre-wrap rounded-lg bg-bg p-3 text-left text-xs text-muted">{text}</pre>
        <div className="flex gap-2">
          {canShare() && (
            <Button variant="primary" icon="send" block onClick={() => void shareText(text)}>
              Отправить
            </Button>
          )}
          <Button icon="paste" block onClick={() => void copy(text, 'Сообщение скопировано')}>
            Скопировать
          </Button>
        </div>
        <button type="button" className="min-h-11 text-sm font-semibold text-accent" onClick={() => void copy(invite.code, 'Код скопирован')}>
          Скопировать только код
        </button>
      </div>
    </Sheet>
  );
}
