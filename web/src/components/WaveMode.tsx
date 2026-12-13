import { changeWaveMode, useWave } from '../lib/wave';

export function WaveMode() {
  const { title, mode, pendingMode } = useWave();
  if (!title) return null;
  return <label className="inline-flex items-center gap-2 text-sm text-muted">
    <span>Подборка</span>
    <select className="input w-auto" aria-label="Режим волны" value={pendingMode ?? mode ?? 'normal'}
      onChange={event => changeWaveMode(event.target.value as 'normal' | 'favorites' | 'discover')}>
      <option value="normal">Обычная</option>
      <option value="favorites">Больше знакомого</option>
      <option value="discover">Больше нового</option>
    </select>
    {pendingMode && <span role="status" className="sr-only">Готовим следующие треки</span>}
  </label>;
}
