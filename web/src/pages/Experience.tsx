import { useEffect, useState } from 'react';
import { checkAudio } from '../lib/audioCheck';
import { ApiError, request, withRequestTimeout } from '../api/client';
import { Button, ErrorState, PageHeader, SectionTitle, Spinner } from '../components/ui';
import { useAsync } from '../lib/hooks';
import { Link, navigate } from '../lib/router';
import { fmtDate, fmtSize, fmtWhen, providerLabel, sourceFailureLabels } from '../lib/format';
import { useHubEvent } from '../lib/events';
import { attempt } from '../lib/ui';
import { usePwaInstall } from '../lib/pwa';
import { canWave, startWave } from '../lib/wave';

export function WelcomePage() {
  const [choice, setChoice] = useState<string>();
  const finish = async (to: string, wave = false) => {
    setChoice(wave ? 'wave' : to);
    try {
      if (wave && !await startWave(null, 'home_card')) return;
      if (await attempt(() => request('PUT', '/api/experience/welcome'))) navigate(to, { replace: true });
    } finally { setChoice(undefined); }
  };
  return (
    <div className="pb-6">
      <PageHeader title="Добро пожаловать в QQMusic" />
      <div className="mx-4 rounded-2xl border border-line bg-surface p-5">
        <h2 className="text-xl font-semibold">Ваша музыка, общая библиотека</h2>
        <p className="mt-2 text-sm text-muted">
          Лайки, история и предпочтения принадлежат вашему аккаунту. Музыка в библиотеке доступна слушателям сервера.
        </p>
        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {canWave() && <Button variant="primary" icon="wave" disabled={!!choice} busy={choice === 'wave'} onClick={() => void finish('/home', true)}>
            Поймать волну
          </Button>}
          <Button icon="user" disabled={!!choice} busy={choice === '/taste'} onClick={() => void finish('/taste')}>
            Выбрать исполнителей
          </Button>
          <Button icon="transfer" disabled={!!choice} busy={choice === '/import'} onClick={() => void finish('/import')}>
            Перенести музыку
          </Button>
          <Button variant="ghost" disabled={!!choice} busy={choice === '/home'} onClick={() => void finish('/home')}>
            Пропустить настройку
          </Button>
        </div>
        <p className="mt-4 text-sm">
          <Link to="/install" className="text-accent underline">
            Установка на телефон и управление с экрана блокировки
          </Link>
        </p>
      </div>
    </div>
  );
}

export function InstallPage() {
  const { canInstall, installed, install } = usePwaInstall();
  return (
    <div className="pb-6">
      <PageHeader title="QQMusic на телефоне" back="/more" />
      <div className="mx-4 space-y-5 rounded-xl border border-line bg-surface p-5 text-sm">
        <section>
          <h2 className="text-lg font-semibold">На домашнем экране</h2>
          <p className="mt-2 text-muted">
            Открывайте сервер по HTTPS. На компьютере для разработки подходит localhost.
          </p>
          {installed ? (
            <p className="mt-3 text-accent">Приложение уже открыто в отдельном окне.</p>
          ) : canInstall ? (
            <Button className="mt-3" variant="primary" onClick={() => void install()}>
              Установить QQMusic
            </Button>
          ) : (
            <p className="mt-3">
              Android и компьютер: меню браузера → «Установить приложение» или «Добавить на главный экран». iPhone и
              iPad: Safari → «Поделиться» → «На экран Домой».
            </p>
          )}
        </section>
        <section>
          <h2 className="font-semibold">Управление без открытой вкладки</h2>
          <p className="mt-2 text-muted">
            Сначала запустите трек нажатием в плеере. Поддерживаемые браузеры покажут обложку, паузу, переключение
            треков и перемотку на экране блокировки. Доступность зависит от браузера и настроек энергосбережения
            телефона.
          </p>
        </section>
        <section>
          <h2 className="font-semibold">Жесты в мини-плеере</h2>
          <p className="mt-2 text-muted">
            Проведите по названию влево — следующий трек, вправо — предыдущий. Нажмите на название, чтобы открыть полный
            плеер и очередь.
          </p>
        </section>
        <section>
          <h2 className="font-semibold">Если пропала сеть</h2>
          <p className="mt-2 text-muted">
            Очередь и позиция сохраняются. Для получения аудио нужен доступ к серверу. После восстановления связи
            активный поток попробует продолжить воспроизведение; поставить его на паузу можно в любой момент.
          </p>
        </section>
      </div>
    </div>
  );
}

const navidromeLabels = {
  ok: 'доступен', auth: 'отклонил учётные данные Hub', timeout: 'не ответил за 5 секунд',
  network: 'Hub не смог подключиться', http: 'вернул ошибку HTTP', error: 'некорректный ответ',
};

interface ServerOverview {
  navidrome: boolean;
  navidrome_check?: keyof typeof navidromeLabels;
  disks: { name: string; total: number | null; used: number | null; free: number | null }[];
  downloads: Record<string, number>;
  jobs: Record<string, number>;
  active: number;
  playback?: { day: string; sources: { source: string; mean_ms: number | null; retry_pct: number; failure_pct: number }[] };
  sources: {
    name: string;
    search?: { ok: boolean; at: string };
    audio?: { ok: boolean; at: string };
    last_issue?: { reason: string; at: string };
  }[];
  failures: { id: number; provider: string | null; reason: string; updated_at: string }[];
}
export function ServerPage() {
  const res = useAsync((s) => request<ServerOverview>('GET', '/api/experience/server', { signal: s }), []);
  useHubEvent('download', () => res.reload(true));
  useEffect(() => {
    const timer = window.setInterval(() => res.reload(true), 30000);
    return () => window.clearInterval(timer);
  }, [res.reload]);
  const d = res.data;
  const [checking, setChecking] = useState(false);
  const [audio, setAudio] = useState('');
  const runCheck = async () => {
    setChecking(true);
    try {
      const sample = await withRequestTimeout(8000, signal => request<{ ref: string | null; status: string }>(
        'GET', '/api/experience/server/audio-sample', { signal },
      ));
      setAudio(sample.ref ? await checkAudio(sample.ref, true) : sample.status === 'empty'
        ? 'В библиотеке Hub нет треков, проиндексированных Navidrome'
        : 'Среди 50 последних проиндексированных треков нет доступных файлов');
    } catch (error) {
      setAudio(error instanceof ApiError ? 'Hub вернул ошибку при выборе файла (HTTP ' + error.status + ')' :
        'Hub не ответил на запрос проверки');
    } finally { setChecking(false); }
  };
  return (
    <div className="pb-6">
      <PageHeader
        title="Состояние сервера"
        back="/more"
        right={
          <Button small onClick={() => res.reload(true)}>
            Обновить
          </Button>
        }
      />
      {res.loading && !d ? (
        <div className="p-5">
          <Spinner />
        </div>
      ) : res.error ? (
        <ErrorState text={res.error} onRetry={() => res.reload()} />
      ) : (
        d && (
          <>
            <p className="px-4 pb-4 text-sm text-muted">
              Hub отвечает · Navidrome: {navidromeLabels[d.navidrome_check ?? (d.navidrome ? 'ok' : 'error')]}
            </p>
            <div className="flex flex-wrap items-center gap-3 px-4 pb-4">
              <Button small busy={checking} onClick={() => void runCheck()}>Проверить локальное аудио</Button>
              <p className="text-sm text-muted" role="status">{audio}</p>
            </div>
            <div className="grid gap-3 px-4 sm:grid-cols-2">
              {d.disks.map((disk) => (
                <section key={disk.name} className="rounded-xl border border-line bg-surface p-4">
                  <h2 className="font-semibold">{disk.name}</h2>
                  <p className="mt-2 text-sm text-muted">
                    {disk.free === null
                      ? 'Не удалось прочитать состояние диска'
                      : `Свободно ${fmtSize(disk.free)} из ${fmtSize(disk.total!)}`}
                  </p>
                  {!!disk.total && (
                    <progress
                      aria-label={`Занято: ${disk.name}`}
                      className="mt-3 h-2 w-full accent-accent"
                      value={disk.used!}
                      max={disk.total}
                    />
                  )}
                  {disk.free !== null && disk.total && disk.free / disk.total < 0.1 ? (
                    <p className="mt-2 text-sm text-warn">Осталось менее 10% свободного места</p>
                  ) : null}
                </section>
              ))}
            </div>
            <SectionTitle>Запуск воспроизведения</SectionTitle>
            <section className="mx-4 rounded-xl bg-surface p-4 text-sm" aria-label="Запуск воспроизведения">
              <p className="mb-3 text-muted">За {fmtDate(d.playback?.day) || "прошедшие сутки"} (UTC). Сводка собрана с последнего запуска Hub.</p>
              {d.playback?.sources.length ? <ul className="divide-y divide-line">
                {d.playback.sources.map(row => <li key={row.source} className="flex flex-wrap justify-between gap-2 py-2">
                  <span className="font-medium">{({ library: 'Библиотека', external: 'Внешние источники', unknown: 'Источник не определён' } as Record<string, string>)[row.source] ?? providerLabel(row.source)}</span>
                  <span className="text-muted">{row.mean_ms === null ? 'Нет успешных запусков' : `${row.mean_ms / 1000} с до звука`} · повторы {row.retry_pct}% · ошибки {row.failure_pct}%</span>
                </li>)}
              </ul> : <p className="text-muted">Пока мало запусков для общей статистики.</p>}
            </section>
            <SectionTitle>Очередь и задания</SectionTitle>
            <div className="mx-4 rounded-xl bg-surface p-4 text-sm">
              <p>
                Незавершённых загрузок: <strong>{d.active}</strong>
              </p>
              <p className="mt-2 text-muted">
                Заданий в очереди: {d.jobs.queued ?? 0} · выполняются: {d.jobs.running ?? 0} · с ошибкой:{' '}
                {d.jobs.failed ?? 0}
              </p>
              <Link to="/downloads" className="mt-3 inline-block text-accent underline">
                Открыть загрузки
              </Link>
            </div>
            <SectionTitle
              right={
                <Link to="/sources" className="text-sm text-accent">
                  Проверить источники
                </Link>
              }
            >
              Источники
            </SectionTitle>
            <div className="grid gap-2 px-4 sm:grid-cols-2">
              {d.sources.map((source) => (
                <section className="rounded-xl bg-surface p-4 text-sm" key={source.name}>
                  <h3 className="font-semibold">{source.name}</h3>
                  <p className="mt-1 text-muted">
                    Поиск:{' '}
                    {source.search ? (source.search.ok ? 'последняя проверка успешна' : 'ошибка') : 'нет наблюдений'}
                  </p>
                  <p className="text-muted">
                    Аудио: {source.audio ? (source.audio.ok ? 'последний запрос успешен' : 'ошибка') : 'нет наблюдений'}
                  </p>
                  {source.last_issue && (
                    <p className="mt-2 text-warn">
                      {sourceFailureLabels[source.last_issue.reason] ?? 'Ошибка источника'} · {fmtWhen(source.last_issue.at)}
                    </p>
                  )}
                </section>
              ))}
            </div>
            <p className="px-4 pt-2 text-xs text-muted">
              Показываются наблюдения с последнего запуска Hub. Эта страница не отправляет поисковые запросы источникам.
            </p>
            <SectionTitle>Последние неудачные загрузки</SectionTitle>
            <ul className="mx-4 divide-y divide-line rounded-xl bg-surface">
              {d.failures.map((f) => (
                <li key={f.id} className="p-4 text-sm">
                  <p className="font-semibold">
                    Загрузка №{f.id}{f.provider && ` · ${f.provider}`}
                  </p>
                  <p className="text-muted">
                    {sourceFailureLabels[f.reason]} · {fmtWhen(f.updated_at)}
                  </p>
                </li>
              ))}
            </ul>
            {!d.failures.length && <p className="px-4 text-sm text-muted">Загрузок с ошибками нет.</p>}
          </>
        )
      )}
    </div>
  );
}
