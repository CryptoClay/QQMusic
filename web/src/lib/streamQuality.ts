import { useSyncExternalStore } from 'react';
import { clientStorage } from './storage';

export type AudioQuality = 'original' | 'auto' | 'economy';
const key = 'qqmusic-stream-quality';
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

function readQuality(): AudioQuality {
  try {
    const value = clientStorage.getItem(key);
    if (value === 'original' || value === 'economy') return value;
  } catch { /* playback works with browser storage disabled */ }
  return 'auto';
}

let selected = readQuality();

export function useAudioQuality(): AudioQuality {
  return useSyncExternalStore(subscribe, () => selected);
}

export function setAudioQuality(value: AudioQuality) {
  selected = value;
  try { clientStorage.setItem(key, value); } catch { /* keep the preference in this tab */ }
  for (const listener of listeners) listener();
}

export function supportsLightAudio(audio: HTMLAudioElement): boolean {
  return !!audio.canPlayType?.('audio/ogg; codecs="opus"');
}

export function wantsLightAudio(audio: HTMLAudioElement): boolean {
  if (selected === 'original' || !supportsLightAudio(audio)) return false;
  if (selected === 'economy') return true;
  const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !!network?.saveData || network?.effectiveType === '2g' || network?.effectiveType === 'slow-2g';
}
