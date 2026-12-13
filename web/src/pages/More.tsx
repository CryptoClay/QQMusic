import { useState, type ReactNode } from 'react';
import { request } from '../api/client';
import { Icon, type IconName } from '../components/Icon';
import { cx } from '../components/ui';
import { STANDALONE } from '../lib/embedded';
import { notifyPermission, requestNotifyPermission, type NotifyPermission } from '../lib/notify';
import { usePwaInstall } from '../lib/pwa';
import { Link } from '../lib/router';
import { useSession } from '../lib/session';
import { setSmartEnabled, useSmartEnabled } from '../lib/smartShuffle';
import { clientStorage } from '../lib/storage';
import { confirmDialog, toast } from '../lib/ui';
import './settings.css';

const permissionText: Record<NotifyPermission, string> = {
  granted: 'Включены',
  denied: 'Запрещены в настройках браузера',
  default: 'Запросить разрешение в браузере',
  unsupported: 'Браузер не поддерживает уведомления',
};

export function MorePage() {
  const { me, logout } = useSession();
  const [permission, setPermission] = useState<NotifyPermission>(notifyPermission);
  const { canInstall, install } = usePwaInstall();
  const smart = useSmartEnabled();
  const [warm, setWarm] = useState(() => {
    try { return clientStorage.getItem('qqmusic-warm') !== 'off'; } catch { return true; }
  });
  const standalone = window.matchMedia('(display-mode: standalone)').matches;
  const serviceVisible = me.is_admin || !!me.public_music_url;
  const sections = [
    { id: 'settings-player', label: 'Воспроизведение', icon: 'volume' },
    { id: 'settings-library', label: 'Моя музыка', icon: 'library' },
    { id: 'settings-devices', label: 'Устройства', icon: 'devices' },
    ...(serviceVisible ? [{ id: 'settings-service', label: 'Сервис', icon: 'sliders' as const }] : []),
    { id: 'settings-account', label: 'Аккаунт', icon: 'user' },
  ] satisfies Array<{ id: string; label: string; icon: IconName }>;

  const toggleWarm = () => {
    const next = !warm;
    setWarm(next);
    try { clientStorage.setItem('qqmusic-warm', next ? 'on' : 'off'); } catch { /* use the current setting */ }
    if (!next) void request('POST', '/api/listen/prepare', { json: { refs: [] } }).catch(() => {});
  };
  const enableNotifications = async () => {
    const next = await requestNotifyPermission();
    setPermission(next);
    if (next === 'granted') toast('Уведомления включены', 'success');
    else if (next === 'denied') toast('Уведомления запрещены. Разрешите их в настройках сайта в браузере.', 'error');
  };
  const doLogout = async () => {
    if (await confirmDialog({ title: 'Выйти из аккаунта?', okLabel: 'Выйти' })) await logout();
  };

  return (
    <div className="qq-settings mx-auto max-w-[1080px] px-4 pb-10 sm:px-6">
      <header className="qq-settings-header">
        <h1 className="min-w-0 text-3xl font-bold tracking-tight sm:text-4xl">Настройки</h1>
        <Link to="/profile" className="qq-settings-profile" aria-label="Мой профиль">
          <span className="qq-settings-avatar">{me.username.slice(0, 1)}</span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{me.username}</span>
            <span className="block text-xs text-muted">Мой профиль</span>
          </span>
          <Icon name="chevron" size={16} className="ml-auto shrink-0 text-muted" />
        </Link>
      </header>
      <div className="qq-settings-layout">
        <nav className="qq-settings-nav" aria-label="Разделы настроек">
          {sections.map(({ id, label, icon }) => (
            <button type="button" key={id} onClick={() => {
              const target = document.getElementById(id);
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({
                block: 'start',
                behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
              });
            }}>
              <Icon name={icon} size={17} className="shrink-0 text-accent" />
              {label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 space-y-6">
          <SettingsGroup id="settings-player" title="Воспроизведение">
            <Item icon="volume" to="/music-settings" title="Музыка и звук" sub="Эквалайзер, переходы, радио и версии треков" />
            <Item icon="download" title="Подготовка следующих треков" sub="До двух треков заранее. При экономии трафика подготовка отключается." onClick={toggleWarm} checked={warm} />
            {STANDALONE && <Item icon="shuffleSmart" title="Умное перемешивание" sub="Рекомендации среди треков плейлистов и избранного" onClick={() => setSmartEnabled(!smart)} checked={smart} />}
            <Item icon="refresh" to="/sources" title="Состояние источников" sub="Доступность поиска и аудио" />
          </SettingsGroup>
          <SettingsGroup id="settings-library" title="Моя музыка">
            <Item icon="playlist" to="/playlists" title="Плейлисты" />
            <Item icon="note" to="/notes" title="Мои заметки и метки" />
            <Item icon="note" to="/history" title="История прослушивания" />
            <Item icon="wave" to="/recap" title="Мои музыкальные итоги" sub="Любимые исполнители и открытия месяца" />
            <Item icon="playlist" to="/community" title="Музыка вместе" sub="Совместные плейлисты, заявки и общие ссылки" />
            <Item icon="upload" to="/upload" title="Загрузить файлы" />
            <Item icon="transfer" to="/import" title="Перенести музыку" sub="Избранное, плейлисты и альбомы из Яндекс Музыки" />
            <Item icon="library" to="/nextcloud" title="Nextcloud" sub="Музыка из вашего облака" />
          </SettingsGroup>
          <SettingsGroup id="settings-devices" title="Устройства и уведомления">
            <Item icon="devices" to="/resume" title="Продолжить на другом устройстве" sub="Очереди и позиции воспроизведения" />
            <Item icon="install" to="/install" title="QQMusic на телефоне" sub="Установка, жесты и экран блокировки" />
            {canInstall && !standalone && <Item icon="install" title="Установить приложение" onClick={install} />}
            <Item icon="bell" title="Уведомления" sub={permissionText[permission]}
              onClick={permission === 'default' ? enableNotifications : undefined}
              right={permission === 'granted' ? <Icon name="check" size={19} className="text-accent" /> : undefined} />
          </SettingsGroup>
          {serviceVisible && <SettingsGroup id="settings-service" title={me.is_admin ? 'Управление сервисом' : 'Сервис'}>
            {me.is_admin && <>
              <Item icon="user" to="/admin" title="Пользователи и приглашения" />
              <Item icon="refresh" to="/admin/server" title="Состояние сервера" sub="Место, очередь, источники и ошибки" />
              <Item icon="library" to="/library-health" title="Проверка библиотеки" sub="Дубли, отсутствующие файлы и теги" />
            </>}
            {me.public_music_url && <Item icon="external" href={me.public_music_url} title="Navidrome" sub="Веб-интерфейс библиотеки" />}
          </SettingsGroup>}
          <SettingsGroup id="settings-account" title="Аккаунт">
            {(me.is_admin || me.email || me.google_email) && <li className="qq-settings-identity">
              {me.is_admin && <span className="qq-settings-access">Администратор</span>}
              {me.email && <span className="break-all">{me.email}</span>}
              {me.google_email && me.google_email !== me.email && <span className="break-all">Google · {me.google_email}</span>}
            </li>}
            <Item icon="user" to="/welcome" title="Знакомство с QQMusic" />
            <Item icon="logout" title="Выйти из аккаунта" onClick={doLogout} danger />
          </SettingsGroup>
        </div>
      </div>
    </div>
  );
}

function SettingsGroup({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="qq-settings-group" data-reveal aria-labelledby={id}>
      <h2 id={id} tabIndex={-1} className="text-lg font-semibold tracking-tight">{title}</h2>
      <ul className="qq-settings-list">{children}</ul>
    </section>
  );
}

function Item({ icon, title, sub, to, href, onClick, right, danger, checked }: {
  icon: IconName;
  title: string;
  sub?: string;
  to?: string;
  href?: string;
  onClick?: () => void;
  right?: ReactNode;
  danger?: boolean;
  checked?: boolean;
}) {
  const body = (
    <>
      <span className={cx('qq-settings-icon', danger && 'text-danger')}><Icon name={icon} size={19} /></span>
      <span className="min-w-0 flex-1">
        <span className={cx('block text-sm font-semibold', danger && 'text-danger')}>{title}</span>
        {sub && <span className="mt-0.5 block text-xs leading-5 text-muted">{sub}</span>}
      </span>
      {checked !== undefined ? (
        <span aria-hidden="true" className="qq-settings-switch" data-on={checked}><span /></span>
      ) : right ?? ((to || href || onClick) && <Icon name={href ? 'external' : 'chevron'} size={17} className="shrink-0 text-muted" />)}
    </>
  );
  const cls = cx('qq-settings-row', (to || href || onClick) && 'qq-settings-action');
  return <li>{to ? <Link to={to} className={cls}>{body}</Link> :
    href ? <a href={href} target="_blank" rel="noopener noreferrer" className={cls}>{body}</a> :
    onClick ? <button type="button" onClick={onClick} className={cls} role={checked !== undefined ? 'switch' : undefined}
      aria-checked={checked} aria-label={checked !== undefined ? title : undefined}>{body}</button> :
    <div className={cls}>{body}</div>}</li>;
}
