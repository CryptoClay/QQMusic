import type { RadioMode } from '../lib/music';
import { changeWaveMode, useWave } from '../lib/wave';
import { Icon } from './Icon';

const modes: { value: RadioMode; title: string }[] = [
  { value: 'normal', title: 'Обычная' },
  { value: 'favorites', title: 'Больше знакомого' },
  { value: 'discover', title: 'Больше нового' },
];

export function WaveModeOptions({ onSelect }: { onSelect: () => void }) {
  const { title, mode, pendingMode } = useWave();
  const active = pendingMode ?? mode ?? 'normal';
  return (
    <div className="space-y-1">
      {modes.map(({ value, title: label }) => (
        <button key={value} type="button" aria-pressed={active === value} disabled={!title}
          className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-3 text-left text-sm hover:bg-raised disabled:opacity-50"
          onClick={() => { changeWaveMode(value); onSelect(); }}>
          {label}
          {active === value && <span className="text-accent"><Icon name="check" size={18} /></span>}
        </button>
      ))}
    </div>
  );
}
