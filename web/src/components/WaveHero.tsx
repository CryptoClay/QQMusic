import { hasNext, hasPrev, next, previousTrack, toggle, useListen } from '../lib/listen';
import { canWave, startWave, useWave } from '../lib/wave';
import { Icon } from './Icon';
import { IconButton, Spinner } from './ui';

const heights = [21, 39, 27, 61, 76, 45, 100, 71, 48, 92, 62, 69, 42, 60, 31, 49, 26, 38, 19];

export function WaveHero() {
  const { title, starting } = useWave();
  const wave = useListen((s) => !!s.track && s.context.startsWith('wave:'));
  const phase = useListen((s) => s.phase);
  const canPrev = useListen(hasPrev);
  const canNext = useListen(hasNext);
  if (!canWave()) return null;
  const busy = starting === '';
  const on = wave && title === 'Моя волна';
  const running = on && (phase === 'playing' || phase === 'loading' || phase === 'resolving');
  const label = busy ? 'Моя волна: запускаем' : running ? 'Моя волна: пауза' : on ? 'Моя волна: продолжить' : 'Моя волна: слушать';
  return (
    <section className="home-frequency relative isolate flex flex-col items-start justify-center overflow-hidden rounded-3xl p-4 sm:p-6"
      data-playing={on && phase === 'playing'} aria-labelledby="home-frequency-title">
      <div className="home-frequency-bars" aria-hidden="true">
        {heights.map((height, index) => <span key={index} style={{ height: `${height}%`, animationDelay: `${-index * 0.12}s` }} />)}
      </div>
      <h2 id="home-frequency-title" className="text-xl font-bold tracking-tight text-[#cef6e7] sm:text-2xl">Твоя частота</h2>
      <p className="mt-0.5 text-sm text-[#b4d5c9]" role="status">
        {busy ? 'Подбираем первые треки…' : running ? 'Моя волна играет' : 'Моя волна'}
      </p>
      <div className="home-wave-controls">
        <IconButton icon="prev" label="Предыдущий трек волны" className="home-wave-skip"
          disabled={!on || !canPrev || starting !== null} onClick={previousTrack} />
        <button type="button" aria-label={label} disabled={starting !== null} onClick={() => on ? toggle() : void startWave(null, 'home_card')}
          className="home-wave-button inline-flex min-h-11 items-center gap-2 rounded-full bg-[#c4f5df] px-4 text-sm font-bold text-[#112c22] hover:bg-[#e3faed] disabled:opacity-70">
          {busy ? <Spinner size={17} /> : <Icon name={running ? 'pause' : 'play'} size={19} />}
          <span>{running ? 'Пауза' : on ? 'Продолжить волну' : 'Включить волну'}</span>
        </button>
        <IconButton icon="next" label="Следующий трек волны" className="home-wave-skip"
          disabled={!on || !canNext || starting !== null} onClick={next} />
      </div>
    </section>
  );
}
