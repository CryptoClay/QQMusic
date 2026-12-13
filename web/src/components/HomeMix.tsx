import { AmbientArt } from './AmbientArt';
import { api } from '../api/client';
import { useAsync, useInterval } from '../lib/hooks';
import { Link } from '../lib/router';
import { Icon } from './Icon';
import { Spinner } from './ui';

export function HomeMix() {
  const res = useAsync((signal) => api.mixToday(signal), []);
  const today = res.data;
  useInterval(
    () => res.reload(true),
    today && (today.building || (today.mix && today.mix.ready < today.mix.total)) ? 8000 : null,
  );
  const card =
    'home-mix relative isolate flex min-h-32 flex-col items-start overflow-hidden rounded-xl px-3 py-4 sm:px-5';
  if (res.loading && !today)
    return (
      <div className={card} role="status">
        <AmbientArt variant="mix" />
        <Spinner /> <span className="mt-3 text-sm text-muted">Загружаем микс…</span>
      </div>
    );
  if (res.error && !today)
    return (
      <div className={card}>
        <AmbientArt variant="mix" />
        <h2 className="text-xl font-bold">Микс дня</h2>
        <p className="mt-3 text-sm text-muted">Не удалось загрузить микс.</p>
        <button type="button" className="mt-4 text-sm text-[#d2b7ff] underline" onClick={() => res.reload()}>
          Попробовать снова
        </button>
      </div>
    );
  if (!today) return null;
  if (today.mix)
    return (
      <Link to={`/mix/${today.mix.id}`}
        className="group relative isolate flex min-h-24 items-center gap-3 overflow-hidden rounded-xl border-y border-line/60 px-3 py-3 hover:bg-fg/5 sm:px-5">
        <AmbientArt variant="mix" />
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-white/10 group-hover:bg-white/20">
          <Icon name="play" size={16} filled />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-bold">Микс дня</h3>
          <p className="mt-0.5 line-clamp-2 text-sm text-muted">{today.mix.description || today.mix.title}</p>
          {today.mix.ready < today.mix.total &&
            <span className="block text-xs text-muted">Готово {today.mix.ready} из {today.mix.total}</span>}
        </div>
        <Icon name="chevron" size={18} className="shrink-0 text-muted" />
      </Link>
    );
  if (today.building)
    return (
      <div className={card} role="status">
        <AmbientArt variant="mix" />
        <Spinner className="text-[#ff9349]" />
        <h2 className="mt-4 text-xl font-bold">Собираем микс дня</h2>
        <p className="mt-2 text-sm text-muted">Подбираем музыку по вашему вкусу.</p>
      </div>
    );
  if (today.onboarding)
    return (
      <Link to="/taste" className={`${card} transition hover:bg-white/[.05]`}>
        <AmbientArt variant="mix" />
        <Icon name="sparkle" className="text-[#ff9349]" />
        <h2 className="mt-4 text-xl font-bold">Что вы слушаете?</h2>
        <p className="mt-2 text-sm text-muted">Выберите исполнителей, чтобы собрать первый микс.</p>
        <span className="mt-3 text-sm text-[#d2b7ff]">Выбрать исполнителей →</span>
      </Link>
    );
  return (
    <div className={card}>
      <AmbientArt variant="mix" />
      <h2 className="text-xl font-bold">Микс дня</h2>
      <p className="mt-3 text-sm text-muted">Следующий микс появится в {today.settings.mix_hour}:00.</p>
    </div>
  );
}
