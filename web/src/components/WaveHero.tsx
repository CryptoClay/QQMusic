import { hasNext, hasPrev, next, previousTrack, toggle, useListen } from '../lib/listen';
import { canWave, startWave, useWave } from '../lib/wave';
import { WaveMode } from './WaveMode';
import { Icon } from './Icon';
import { IconButton, Spinner } from './ui';

const heights = [21, 39, 27, 61, 76, 45, 100, 71, 48, 92, 62, 69, 42, 60, 31, 49, 26, 38, 19];

export function WaveHero({ guest }: { guest?: {
  label: string; status: string; running?: boolean; disabled?: boolean; onPlay: () => void;
} } = {}) {
  const { title, starting } = useWave();
  const wave = useListen((s) => !!s.track && s.context.startsWith('wave:'));
  const phase = useListen((s) => s.phase);
  const canPrev = useListen(hasPrev);
  const canNext = useListen(hasNext);
  if (!guest && !canWave()) return null;
  const busy = starting === '';
  const on = wave && title === 'Моя волна';
  const running = on && (phase === 'playing' || phase === 'loading' || phase === 'resolving');
  const label = busy ? 'Моя волна: запускаем' : running ? 'Моя волна: пауза' : on ? 'Моя волна: продолжить' : 'Моя волна: слушать';
  return (
    <section className="home-frequency"
      data-playing={guest ? guest.running : on && phase === 'playing'} aria-labelledby="home-frequency-title">
      <div className="home-frequency-bars" aria-hidden="true">
        {heights.map((height, index) => <span key={index} style={{ height: `${height}%`, animationDelay: `${-index * 0.12}s` }} />)}
      </div>
      <h2 id="home-frequency-title" className="home-wave-title">Твоя частота</h2>
      <p className="home-wave-status" role="status">
        {guest?.status ?? (busy ? 'Подбираем первые треки…' : running ? 'Моя волна играет' : 'Моя волна')}
      </p>
      <div className="home-wave-controls">
        {!guest && <IconButton icon="prev" label="Предыдущий трек волны" className="home-wave-skip"
          disabled={!on || !canPrev || starting !== null} onClick={previousTrack} />}
        <button type="button" aria-label={guest?.label ?? label} disabled={guest ? guest.disabled : starting !== null}
          onClick={guest ? guest.onPlay : () => on ? toggle() : void startWave(null, 'home_card')}
          className="home-wave-button inline-flex min-h-11 items-center gap-2 rounded-full bg-[#c4f5df] px-4 text-sm font-bold text-[#112c22] hover:bg-[#e3faed] disabled:opacity-70">
          {guest ? <Icon name={guest.running ? 'pause' : 'play'} size={19} /> : busy ? <Spinner size={17} /> : <Icon name={running ? 'pause' : 'play'} size={19} />}
          <span>{guest?.label ?? (running ? 'Пауза' : on ? 'Продолжить волну' : 'Включить волну')}</span>
        </button>
        {!guest && <IconButton icon="next" label="Следующий трек волны" className="home-wave-skip"
          disabled={!on || !canNext || starting !== null} onClick={next} />}
      </div>
      {!guest && on && <div className="mt-3"><WaveMode /></div>}
    </section>
  );
}
