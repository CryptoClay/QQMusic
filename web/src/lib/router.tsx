// A tiny hash router: FastAPI only has to serve index.html, everything after "#" is client side.
import { useMemo, useState, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react';

/** Fired by `navigate()` (pushState does not fire `hashchange`). */
export const ROUTE_EVENT = 'qqmusic:route';

function subscribe(cb: () => void) {
  window.addEventListener('hashchange', cb);
  window.addEventListener(ROUTE_EVENT, cb);
  return () => {
    window.removeEventListener('hashchange', cb);
    window.removeEventListener(ROUTE_EVENT, cb);
  };
}

const getHash = () => window.location.hash;

export interface Route {
  /** Path without the leading "#", e.g. "/album/dz:123". */
  path: string;
  query: URLSearchParams;
  /** Full hash target ("/search?q=x"), usable as `navigate()` argument. */
  full: string;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '') || '/';
  const qi = raw.indexOf('?');
  const path = (qi >= 0 ? raw.slice(0, qi) : raw) || '/';
  const query = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  return { path, query, full: raw };
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, getHash, getHash);
  return useMemo(() => parseHash(hash), [hash]);
}

// history.state.idx counts in-app entries so "back" never leaves the app.
const idx = (): number => {
  const st = window.history.state as { idx?: number } | null;
  return typeof st?.idx === 'number' ? st.idx : 0;
};

interface EntryState {
  idx?: number;
  scrollKey?: number;
  view?: Record<string, string | boolean | number>;
}

let nextScrollKey = 0;
const scrollPositions = new Map<number, number>();
const entry = (): EntryState => window.history.state ?? {};
export const historyEntryKey = () => entry().scrollKey;

function rememberScroll(key: number | undefined) {
  if (key === undefined) return;
  scrollPositions.delete(key);
  scrollPositions.set(key, window.scrollY);
  if (scrollPositions.size > 80) scrollPositions.delete(scrollPositions.keys().next().value!);
}

/** Commit navigation immediately. MotionSurface fades live content without resizing page snapshots. */
export function navigate(to: string, opts: { replace?: boolean } = {}) {
  const target = '#' + to;
  const previousPath = parseHash(window.location.hash).path;
  if (opts.replace) {
    const samePage = previousPath === parseHash(target).path;
    window.history.replaceState(samePage ? { ...entry(), idx: idx() } : { idx: idx(), scrollKey: ++nextScrollKey }, '', target);
  } else if (window.location.hash !== target) {
    rememberScroll(entry().scrollKey);
    window.history.pushState({ idx: idx() + 1, scrollKey: ++nextScrollKey }, '', target);
  } else {
    return;
  }
  window.dispatchEvent(new Event(ROUTE_EVENT));
  // Debounced search updates only replace the query: keep the user's scroll position.
  if (!opts.replace || previousPath !== parseHash(target).path) window.scrollTo(0, 0);
}

/** Go back if we have in-app history, otherwise to `fallback`. */
export function goBack(fallback: string) {
  if (idx() > 0) {
    rememberScroll(entry().scrollKey);
    window.history.back();
  } else navigate(fallback, { replace: true });
}

/** Keep results at their old scroll position when a history entry is revisited.
 * The viewport may be shorter until that entry's async results have rendered.
 */
export function restoreEntryScroll(surface: HTMLElement) {
  window.history.scrollRestoration = 'manual';
  let key = entry().scrollKey;
  if (key === undefined) {
    key = ++nextScrollKey;
    window.history.replaceState({ ...entry(), scrollKey: key }, '');
  } else {
    nextScrollKey = Math.max(nextScrollKey, key);
  }
  const top = scrollPositions.get(key) ?? 0;
  let restoring = top > 0;
  let frame = 0;
  let settle = 0;
  let deadline = 0;
  const remember = () => { if (!restoring && key === entry().scrollKey) rememberScroll(key); };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  const mutations = observer ? null : new MutationObserver(schedule);
  const stop = () => {
    restoring = false;
    observer?.disconnect();
    mutations?.disconnect();
    window.cancelAnimationFrame(frame);
    window.clearTimeout(settle);
    window.clearTimeout(deadline);
  };
  function schedule() {
    if (!restoring) return;
    window.cancelAnimationFrame(frame);
    frame = window.requestAnimationFrame(() => {
      if (key !== entry().scrollKey) return;
      window.scrollTo(0, top);
      window.clearTimeout(settle);
      if (Math.abs(window.scrollY - top) <= 2) settle = window.setTimeout(stop, 250);
    });
  }
  if (restoring) {
    observer?.observe(surface);
    mutations?.observe(surface, { childList: true, subtree: true });
    deadline = window.setTimeout(stop, 4500);
    schedule();
  } else if (window.scrollY) window.scrollTo(0, 0);
  window.addEventListener('scroll', remember, { passive: true });
  const input = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  for (const event of input) window.addEventListener(event, stop, { passive: true });
  return () => {
    stop();
    window.removeEventListener('scroll', remember);
    for (const event of input) window.removeEventListener(event, stop);
  };
}

/** Filters belong to a visit in history, so backing out of an album preserves that visit's results. */
export function useRouteView<T extends string | boolean | number>(key: string, initial: T) {
  const read = () => {
    const value = entry().view?.[key];
    return typeof value === typeof initial ? value as T : initial;
  };
  const visit = historyEntryKey();
  const [stored, setStored] = useState(() => ({ key, visit, value: read() }));
  const value = stored.key === key && stored.visit === visit ? stored.value : read();
  const set = (next: T) => {
    window.history.replaceState({ ...entry(), view: { ...entry().view, [key]: next } }, '');
    setStored({ key, visit, value: next });
  };
  return [value, set] as const;
}

/** Match "/album/:ref" against a path. Returns decoded params or null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const ps = pattern.split('/').filter(Boolean);
  const xs = path.split('/').filter(Boolean);
  if (ps.length !== xs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (p.startsWith(':')) {
      try {
        params[p.slice(1)] = decodeURIComponent(xs[i]);
      } catch {
        params[p.slice(1)] = xs[i];
      }
    } else if (p !== xs[i]) {
      return null;
    }
  }
  return params;
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { to: string; replace?: boolean };

export function Link({ to, replace, onClick, ...rest }: LinkProps) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    navigate(to, { replace });
  };
  return <a href={'#' + to} onClick={handle} {...rest} />;
}

export const enc = encodeURIComponent;
