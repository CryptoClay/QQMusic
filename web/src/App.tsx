import { MotionSurface } from './components/MotionSurface';
import { PlayerRuntime } from './lib/remotePlayer';
import { PlayerToolSheets } from './components/PlayerTools';
import { MetadataPage } from './pages/Metadata';
import { NetworkStatus } from './components/NetworkStatus';
import { WelcomePage, InstallPage, ServerPage } from './pages/Experience';
import { setListeningAccount } from './lib/plays';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, UNAUTHORIZED_EVENT, api, errorMessage, invalidateCache } from './api/client';
import type { MeOut } from './api/types';
import { MiniPlayer, PlayerSpacer } from './components/MiniPlayer';
import { Overlays } from './components/Overlays';
import { TabBar, type Tab } from './components/TabBar';
import { DesktopShell } from './components/DesktopShell';
import { useDesktop } from './lib/desktop';
import { Button, ErrorState, PageHeader, Spinner, cx } from './components/ui';
import { STANDALONE } from './lib/embedded';
import { hubEvents } from './lib/events';
import { listenAll, restoreListening, stopListening } from './lib/listen';
import { restoreWave } from './lib/wave';
import { restoreMusic } from './lib/music';
import { resetStars } from './lib/stars';
import { startNotificationWatcher, stopNotificationWatcher } from './lib/notify';
import { SessionContext } from './lib/session';
import { matchPath, navigate, parseHash, useRoute, type Route } from './lib/router';
import { AdminPage } from './pages/Admin';
import { ReportTrackPage, TrackReportsPage } from './pages/TrackReports';
import { AdminUserPage } from './pages/AdminUser';
import { AlbumPage } from './pages/Album';
import { ArtistPage } from './pages/Artist';
import { DownloadDetailPage } from './pages/DownloadDetail';
import { DownloadsPage } from './pages/Downloads';
import { HomePage } from './pages/Home';
import { ImportItemsPage, ImportPage, ImportsPage } from './pages/Import';
import { LibraryPage } from './pages/Library';
import { LibraryAlbumPage } from './pages/LibraryAlbum';
import { LoginPage } from './pages/Login';
import { ArtistsPage, LikedPage, NdAlbumPage, NdAlbumsPage, NdArtistPage, PlaylistPage } from './pages/MediaLibrary';
import { MixPage, TastePage } from './pages/Mix';
import { MorePage } from './pages/More';
import { ProfilePage } from './pages/Profile';
import { MusicSettingsPage, NotesPage, RecapPage, TrackDetailsPage } from './pages/Music';
import { NextcloudPage } from './pages/Nextcloud';
import { LibraryHealthPage } from './pages/LibraryHealth';
import { CommunityPage, RequestsPage, InboxPage, CommunityPlaylistsPage, CommunityPlaylistPage, PublishedPlaylistsPage, ResumePage, VersionsPage, LimitsPage, SharesPage } from './pages/Community';
import { CommunitySync } from './lib/community';
import { SharedPlayback, linkedTrack } from './pages/PublicShare';
import { SourcesPage } from './pages/Sources';
import { PlayerPage } from './pages/Player';
import { PlaylistsPage } from './pages/Playlists';
import { SearchPage, searchTab } from './pages/Search';
import { SharePage } from './pages/Share';
import { UploadModerationPage, UploadPage } from './pages/Upload';

type RouteDef = [pattern: string, tab: Tab | null, render: (p: Record<string, string>, r: Route) => ReactNode];

/** Screens of the standalone service (a plain browser, `STANDALONE`): inside the app they are its native ones, so
 * these routes don't exist there (an unknown route goes to the catalog). */
const STANDALONE_ROUTES: RouteDef[] = [
  ['/home', 'home', () => <HomePage />],
  ['/player', null, () => <PlayerPage />],
  ['/liked', 'library', () => <LikedPage />],
  ['/artists', 'library', () => <ArtistsPage />],
  ['/playlist/:id', 'library', (p) => <PlaylistPage key={p.id} id={p.id} />],
  ['/lib/albums', 'library', () => <NdAlbumsPage />],
  ['/lib/album/:id', 'library', (p) => <NdAlbumPage key={p.id} id={p.id} />],
  ['/lib/artist/:id', 'library', (p) => <NdArtistPage key={p.id} id={p.id} />],
];

/** Where an unknown or empty route goes. */
const START = STANDALONE ? '/home' : '/search';

const ROUTES: RouteDef[] = [
  ...(STANDALONE ? STANDALONE_ROUTES : []),
  ['/search', 'search', (_, r) => <SearchPage initialQuery={r.query.get('q') ?? ''} initialTab={searchTab(r.query.get('tab'))} />],
  ['/artist/:ref', 'search', (p) => <ArtistPage key={p.ref} refId={p.ref} />],
  ['/album/:ref', 'search', (p) => <AlbumPage key={p.ref} refId={p.ref} />],
  ['/mix/:id', 'search', (p) => <MixPage key={p.id} id={Number(p.id)} />],
  ['/taste', 'search', () => <TastePage />],
  ['/downloads', 'downloads', () => <DownloadsPage />],
  ['/downloads/:id', 'downloads', (p) => <DownloadDetailPage key={p.id} id={Number(p.id)} />],
  ['/library', 'library', (_, r) => <LibraryPage initialQuery={r.query.get('q') ?? ''} />],
  ['/library/album/:id', 'library', (p) => <LibraryAlbumPage key={p.id} id={Number(p.id)} />],
  ['/upload', 'more', () => <UploadPage />],
  ['/playlists', STANDALONE ? 'library' : 'more', () => <PlaylistsPage />],
  ['/import', 'more', () => <ImportsPage />],
  ['/import/:id', 'more', (p) => <ImportPage key={p.id} id={Number(p.id)} />],
  [
    '/import/:id/items',
    'more',
    (p, r) => (
      <ImportItemsPage
        key={r.full}
        id={Number(p.id)}
        collectionId={r.query.get('c') ? Number(r.query.get('c')) : undefined}
        match={r.query.get('match') ?? undefined}
        status={r.query.get('status') ?? undefined}
      />
    ),
  ],
  ['/welcome', 'more', () => <WelcomePage />],
  ['/install', 'more', () => <InstallPage />],
  ['/admin/server', 'more', () => <ServerPage />],
  ['/more', 'more', () => <MorePage />],
  ['/profile', 'more', () => <ProfilePage />],
  ['/music-settings', 'more', () => <MusicSettingsPage />],
  ['/notes', 'library', () => <NotesPage />],
  ['/recap', 'more', () => <RecapPage />],

  ['/track/:ref', 'library', (p,r) => <TrackDetailsPage key={p.ref} refId={p.ref} title={r.query.get('title')??''} artist={r.query.get('artist')??''} />],
  ['/nextcloud', 'library', () => <NextcloudPage />],
  ['/sources', 'more', () => <SourcesPage />],
  ['/metadata', 'more', () => <MetadataPage />],
  ['/library-health', 'more', () => <LibraryHealthPage />],
  ['/community', 'more', () => <CommunityPage />],
  ['/requests', 'more', (_,r) => <RequestsPage key={r.full} initial={{artist:r.query.get('artist')??'',title:r.query.get('title')??'',ref:r.query.get('ref')??'',kind:r.query.get('kind')==='album'?'album':'track'}}/>],
  ['/inbox', 'more', () => <InboxPage />],
  ['/published-playlists', 'library', () => <PublishedPlaylistsPage />],
  ['/report-track', 'more', (_, r) => <ReportTrackPage key={r.full} refId={r.query.get('ref') ?? ''}
    title={r.query.get('title') ?? ''} artist={r.query.get('artist') ?? ''} />],
  ['/admin/uploads', 'more', () => <UploadModerationPage />],
  ['/admin/track-reports', 'more', () => <TrackReportsPage />],
  ['/community-playlists', 'library', (_, r) => <CommunityPlaylistsPage key={r.full}
    initialSource={r.query.get('source') ?? ''} initialName={r.query.get('name') ?? ''} />],
  ['/community-playlist/:id', 'library', p => <CommunityPlaylistPage key={p.id} id={Number(p.id)} />],
  ['/resume', 'more', () => <ResumePage />],
  ['/versions', 'library', () => <VersionsPage />],
  ['/limits', 'more', () => <LimitsPage />],
  ['/shares', 'more', (_,r) => <SharesPage key={r.full} collectionId={r.query.get('collection') ?? undefined} trackRef={r.query.get('track')??undefined} trackTitle={r.query.get('title')??undefined}/>],
  ['/admin', 'more', () => <AdminPage />],
  ['/admin/user/:id', 'more', (p) => <AdminUserPage key={p.id} id={Number(p.id)} />],
  ['/share', null, () => <SharePage />],
];

const lastByTab: Partial<Record<Tab, string>> = {};

function resolve(route: Route): { tab: Tab | null; node: ReactNode } | null {
  for (const [pattern, tab, render] of ROUTES) {
    const params = matchPath(pattern, route.path);
    if (params) return { tab, node: render(params, route) };
  }
  return null;
}

export function App() {
  const route = useRoute();
  const oldShare = /^\/s\/([A-Za-z0-9_-]{32,100})$/.exec(route.path)?.[1];
  const oldTrack = matchPath('/listen-track/:ref', route.path)?.ref;
  const token = oldShare ?? (route.path === '/home' ? route.query.get('share') : null);
  const validToken = token && /^[A-Za-z0-9_-]{32,100}$/.test(token) ? token : undefined;
  useEffect(() => {
    if (oldShare) navigate('/home?share=' + oldShare, { replace: true });
    else if (oldTrack) {
      const query = new URLSearchParams(route.query);
      query.set('track', oldTrack);
      navigate('/home?' + query, { replace: true });
    }
  }, [oldShare, oldTrack, route.query]);
  return <PrivateApp route={route} token={validToken} routeRedirecting={!!(oldShare || oldTrack)} />;
}

function PrivateApp({ route, token, routeRedirecting }: { route: Route; token?: string; routeRedirecting: boolean }) {
  const [me, setMe] = useState<MeOut | null | undefined>(undefined);
  const [bootError, setBootError] = useState<string>();
  const [signIn, setSignIn] = useState(false);
  const launched = useRef('');
  const queueKey = token ?? '';
  const desktop = useDesktop();
  const desktopShell = desktop && !!me && route.path !== '/player';

  useEffect(() => {
    if (!desktopShell) return;
    const root = document.documentElement;
    const previous = root.style.getPropertyValue('--tabbar-h');
    root.style.setProperty('--tabbar-h', '0px');
    return () => {
      if (previous) root.style.setProperty('--tabbar-h', previous);
      else root.style.removeProperty('--tabbar-h');
    };
  }, [desktopShell]);

  const boot = useCallback(() => {
    setBootError(undefined);
    api
      .me()
      .then(setMe)
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) setMe(null);
        else setBootError(errorMessage(e));
      });
  }, []);

  useEffect(boot, [boot]);
  useEffect(() => { setSignIn(false); }, [token]);

  useEffect(() => {
    const account = me?.id ?? null;
    setListeningAccount(account);
    restoreMusic(account);
    restoreListening(account);
    restoreWave(account);
  }, [me]);

  useEffect(() => {
    const onUnauthorized = () => {
      invalidateCache();
      setMe(null);
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    if (!me) return;
    hubEvents.start();
    startNotificationWatcher();
    return () => {
      stopNotificationWatcher();
      hubEvents.stop();
    };
  }, [me]);

  // Unknown or empty route → the start screen.
  const trackFromLink = route.path === '/home' && !token ? linkedTrack(route.query) : null;
  const resolved = !STANDALONE && route.path === '/home' && (token || trackFromLink)
    ? { tab: null, node: <HomePage /> } : resolve(route);
  // Each tab remembers where you were (Spotify-like); tapping the active tab goes to its root.
  if (resolved?.tab) lastByTab[resolved.tab] = route.full;
  useEffect(() => {
    if (me && !resolved && !routeRedirecting && parseHash(window.location.hash).full === route.full) {
      navigate(START, { replace: true });
    }
  }, [me, resolved, route.full, routeRedirecting]);

  useEffect(() => {
    if (routeRedirecting || !me || !trackFromLink || launched.current === route.full) return;
    launched.current = route.full;
    listenAll([trackFromLink], { context: 'other' });
  }, [me, route.full, routeRedirecting, trackFromLink]);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* ignore: we drop the session anyway */
    }
    invalidateCache();
    stopListening();
    resetStars();
    setMe(null);
    navigate(START, { replace: true });
  }, []);

  if (me === undefined) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4">
        {bootError ? (
          <ErrorState text={`Не удалось связаться с сервером. ${bootError}`} onRetry={boot} />
        ) : (
          <>
            <img src="/icons/icon.svg" alt="" width={72} height={72} className="rounded-2xl" />
            <Spinner className="text-accent" />
          </>
        )}
        <Overlays />
      </div>
    );
  }

  if (me === null) {
    if (token && !signIn) return <>
      <main className="mx-auto min-h-dvh max-w-2xl">
        <PageHeader title="Главная" right={<Button small onClick={() => setSignIn(true)}>Войти</Button>} />
        <SharedPlayback key={queueKey} token={token} onSignIn={() => setSignIn(true)} />
        <PlayerSpacer />
      </main>
      <MiniPlayer guest />
      <Overlays />
    </>;
    return (
      <>
        <LoginPage onLogin={setMe}
          trackTitle={linkedTrack(route.query)?.title} />
        <Overlays />
      </>
    );
  }

  // the full player covers the screen: no mini player and tab bar under it, so no room kept for them
  const fullPlayer = route.path === '/player';
  // the admin's analytics are wide (tables, two columns on a desktop)
  const wide = route.path.startsWith('/admin/');
  return (
    <SessionContext.Provider value={{ me, logout }}>
      <CommunitySync/>
      <PlayerRuntime />
      <PlayerToolSheets />
      <NetworkStatus />
      {desktopShell ? (
        <DesktopShell me={me} active={resolved?.tab ?? null}>
          <main id="desktop-main" tabIndex={-1} className={cx('mx-auto min-h-dvh w-full px-4 pb-8', wide ? 'max-w-[1480px]' : 'max-w-[1280px]')}><MotionSurface page={route.path} route={route.full}>{token && <SharedPlayback key={queueKey} token={token} />}{resolved?.node}</MotionSurface><PlayerSpacer /></main>
        </DesktopShell>
      ) : (
        <main className={cx('mx-auto min-h-dvh', fullPlayer ? 'max-w-none' : wide ? 'max-w-6xl' : 'max-w-2xl', !fullPlayer && 'pb-[calc(var(--tabbar-h)+16px+env(safe-area-inset-bottom))]')}>
          <MotionSurface page={route.path} route={route.full}>{token && <SharedPlayback key={queueKey} token={token} />}{resolved?.node}</MotionSurface>
          {!fullPlayer && <PlayerSpacer />}
        </main>
      )}
      {!fullPlayer && (
        <>
          <MiniPlayer />
          {!desktopShell && <TabBar active={resolved?.tab ?? null} last={lastByTab} />}
        </>
      )}
      <Overlays />
    </SessionContext.Provider>
  );
}
