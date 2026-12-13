import { useEffect } from 'react';
import { useSession } from './session';
import { clientStorage } from './storage';

export interface OpenedCollection {
  to: string;
  title: string;
  subtitle?: string | null;
  cover?: string | null;
  kind: 'album' | 'playlist';
}

const storageKey = (accountId: number) => 'qqmusic-opened-collections:' + accountId;

export function openedCollections(accountId: number): OpenedCollection[] {
  try {
    const stored: unknown = JSON.parse(clientStorage.getItem(storageKey(accountId)) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.filter((row): row is OpenedCollection =>
      typeof row?.title === 'string' && typeof row.to === 'string' &&
      ((row.kind === 'album' && /^\/(?:lib\/|library\/)?album\/[^/?#]+$/.test(row.to)) ||
        (row.kind === 'playlist' && /^\/playlist\/[^/?#]+$/.test(row.to))));
  } catch {
    return [];
  }
}

export function forgetOpenedCollection(accountId: number, to: string) {
  try {
    clientStorage.setItem(storageKey(accountId), JSON.stringify(openedCollections(accountId).filter(row => row.to !== to)));
  } catch { /* Optional local history */ }
}

export function useOpenedCollection(collection?: OpenedCollection) {
  const { me } = useSession();
  const { to, title, subtitle, cover, kind } = collection ?? {};
  useEffect(() => {
    if (!to || !title || !kind) return;
    try {
      const previous = openedCollections(me.id).filter((row) => row.to !== to);
      clientStorage.setItem(storageKey(me.id), JSON.stringify([{ to, title, subtitle, cover, kind }, ...previous].slice(0, 12)));
    } catch { /* Optional local history */ }
  }, [me.id, to, title, subtitle, cover, kind]);
}
