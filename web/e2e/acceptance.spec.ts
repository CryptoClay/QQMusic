import { test, expect } from '@playwright/test';
import { audioProbe, audioState, login, playlist } from './helpers';

test('LAN HTTP without randomUUID boots, signs in and opens devices',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(crypto,'randomUUID',{value:undefined,configurable:true}));
  const errors=await login(page);
  await page.getByRole('button',{name:'Устройства и управление',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Где слушаем?',exact:true})).toBeVisible();
  expect((await page.request.get('/api/player/devices')).ok()).toBeTruthy();expect(errors).toEqual([]);
});

test('rapid navigation and async library keep geometry and controls intact',async({page})=>{
  const errors=await login(page);
  for(let i=0;i<3;i++){
    await page.getByRole('link',{name:'Загрузки',exact:true}).click();
    await page.getByRole('link',{name:'Библиотека',exact:true}).click();
  }
  await expect(page.getByRole('heading',{name:'Библиотека',exact:true,level:1})).toBeVisible();
  const image=page.getByRole('link',{name:/После полуночи/}).locator('img');await expect(image).toBeVisible();
  const box=await image.boundingBox();expect(box).not.toBeNull();expect(Math.abs(box!.width-box!.height)).toBeLessThan(1);
  expect(await page.locator('.motion-surface').evaluate(e=>getComputedStyle(e).transform)).toBe('none');expect(errors).toEqual([]);
});

test('home gives wave the stage and shows pinned playlists without a resume card', async ({page}) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'home-first-visit'});
  const errors = await login(page);
  const wave = page.getByRole('region', {name:'Твоя частота', exact:true});
  await expect(wave.getByRole('button', {name:'Моя волна: слушать', exact:true})).toBeVisible();
  await expect(page.getByRole('link', {name:'Перенести музыку', exact:true})).toHaveAttribute('href', /import/);
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'home-returning'});
  await page.reload();
  await expect(page.getByRole('link', {name:'Ночной маршрут 1', exact:true})).toBeVisible();
  await expect(page.getByRole('region', {name:'Продолжить прослушивание', exact:true})).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a second browser restores the last device only after sign-in and waits for play', async ({page, browser}) => {
  // Use a dedicated invited account to avoid changing the listening state of other acceptance scenarios.
  const admin = await browser.newContext({baseURL: test.info().project.use.baseURL});
  const headers = {'x-qqmusic-fixture':'device-handoff'};
  await page.setExtraHTTPHeaders(headers);
  const {baseURL, userAgent, isMobile, hasTouch, viewport} = test.info().project.use;
  const second = await browser.newContext({baseURL, userAgent, isMobile, hasTouch, viewport, extraHTTPHeaders:headers});
  const other = await second.newPage();
  const username = 'handoff' + Date.now();
  try {
    expect((await admin.request.post('/api/auth/login',{data:{username:'admin',password:'test'}})).ok()).toBeTruthy();
    const {code} = await (await admin.request.post('/api/admin/invites',{data:{}})).json();
    const registered = await page.request.post('/api/auth/register',{data:{code,username,password:'test-password'}});
    expect(registered.ok(), await registered.text()).toBeTruthy();
    const {id:account} = await (await page.request.get('/api/auth/me')).json();
    const snapshot = (title:string, position:number) => ({
      account, queue:[{ref:'nd:nd1',title,artist:'Тестовая группа',duration_s:10}], index:0, position,
    });
    expect((await page.request.put('/api/community/resume/phone',{data:snapshot('С телефона',3)})).ok()).toBeTruthy();
    expect((await other.request.post('/api/auth/login',{data:{username,password:'test-password'}})).ok()).toBeTruthy();
    expect((await other.request.put('/api/experience/welcome')).ok()).toBeTruthy();
    await audioProbe(other);
    await other.goto('/#/player');
    await expect(other.getByRole('heading',{name:'С телефона',exact:true})).toBeVisible();
    await expect(other.getByRole('slider',{name:'Перемотка',exact:true})).toHaveValue('3');
    expect(await audioState(other)).toBeNull();
    expect((await (await other.request.get('/api/community/resume')).json()).map((item:any)=>item.device)).toEqual(['phone']);
    await expect.poll(() => other.evaluate(async () => {
      const devices = await fetch('/api/player/devices').then(r => r.json());
      return devices.length;
    })).toBeGreaterThan(0);
    expect((await page.request.put('/api/community/resume/phone',{data:snapshot('Новая позиция',4)})).ok()).toBeTruthy();
    await other.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(other.getByRole('heading',{name:'Новая позиция',exact:true})).toBeVisible();
    await expect(other.getByRole('slider',{name:'Перемотка',exact:true})).toHaveValue('4');
    await other.getByRole('button',{name:'Слушать',exact:true}).click();
    await expect.poll(async () => (await audioState(other))?.time ?? 0).toBeGreaterThan(4);
    await expect.poll(async () => (await (await page.request.get('/api/community/resume?limit=1')).json())[0]?.device).not.toBe('phone');
  } finally { await Promise.all([admin.close(),second.close()]); }
});

test('playlist rows reveal after data load and remain accessible while scrolling',async({page})=>{
  await page.addInitScript(()=>{
    const original=Element.prototype.animate;(window as any).__reveals=[];
    Element.prototype.animate=function(frames,options){(window as any).__reveals.push({frames,options});return original.call(this,frames,options);};
  });
  const errors=await login(page);await playlist(page);
  await expect(page.locator('main li')).toHaveCount(90);
  await expect.poll(()=>page.evaluate(()=>(window as any).__reveals.filter((r:any)=>r.options?.duration===540).length)).toBeGreaterThan(0);
  await page.locator('main li').last().scrollIntoViewIfNeeded();await expect(page.locator('main li').last()).toBeVisible();
  const dimensions=await page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+1);expect(errors).toEqual([]);
});

test('real audio plays, seeks, pauses and skips without rebuilding the page',async({page})=>{
  await audioProbe(page);const errors=await login(page);await playlist(page);
  await page.getByRole('button',{name:'Слушать',exact:true}).first().click();
  await expect.poll(async()=> (await audioState(page))?.time||0).toBeGreaterThan(1);
  const first=(await audioState(page))!.src;
  await page.goto('/#/library');await expect(page.getByRole('heading',{name:'Библиотека',level:1})).toBeVisible();
  await expect.poll(async()=> (await audioState(page))?.paused).toBe(false);
  await page.getByRole('button',{name:'Следующий трек',exact:true}).click();
  await expect.poll(async()=> (await audioState(page))?.src).not.toBe(first);
  await page.goto('/#/player');await page.getByRole('slider',{name:'Перемотка',exact:true}).press('Home');
  await expect.poll(async()=> (await audioState(page))?.time||0).toBeLessThan(8);
  await page.getByRole('button',{name:'Пауза',exact:true}).click();await expect.poll(async()=> (await audioState(page))?.paused).toBe(true);expect(errors).toEqual([]);
});

test('sleep at end prevents the next track',async({page})=>{
  await audioProbe(page);await login(page);await playlist(page);
  await page.getByRole('button',{name:'Слушать',exact:true}).first().click();await expect.poll(async()=> (await audioState(page))?.paused).toBe(false);
  await page.goto('/#/player');const first=(await audioState(page))!.src;
  await page.getByRole('button',{name:'Таймер сна',exact:true}).click();await page.getByRole('button',{name:'После текущего трека',exact:true}).click();
  await page.getByRole('slider',{name:'Перемотка',exact:true}).press('End');
  await expect.poll(async()=> (await audioState(page))?.ended).toBe(true);expect((await audioState(page))!.src).toBe(first);
});

test('network loss and return preserve local audio without JavaScript failures',async({page,context})=>{
  await audioProbe(page);const errors=await login(page);await playlist(page);await page.getByRole('button',{name:'Слушать',exact:true}).first().click();
  await expect.poll(async()=> (await audioState(page))?.time||0).toBeGreaterThan(1);
  await context.setOffline(true);await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(false);
  await context.setOffline(false);await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(true);
  await expect.poll(async()=> (await audioState(page))?.error).toBe(0);expect(errors).toEqual([]);
});

test('private notes and devices stay isolated between simultaneous accounts',async({page,browser})=>{
  await login(page);const other=await browser.newContext();const second=await other.newPage();await login(second,'editor');
  const ref='nd:nd1';const note='acceptance-'+Date.now();
  expect((await page.request.put('/api/music/personal',{params:{ref},data:{note,tags:['acceptance']}})).ok()).toBeTruthy();
  const own=await (await page.request.get('/api/music/notes')).json();const theirs=await (await second.request.get('/api/music/notes')).json();
  expect(own.some((x:any)=>x.note===note)).toBeTruthy();expect(theirs.some((x:any)=>x.note===note)).toBeFalsy();
  const devices=await (await page.request.get('/api/player/devices')).json();
  await expect.poll(async()=> (await (await second.request.get('/api/player/devices')).json()).length).toBeGreaterThan(0);
  const otherDevices=await (await second.request.get('/api/player/devices')).json();
  expect(otherDevices.some((x:any)=>devices.some((y:any)=>x.device===y.device))).toBeFalsy();await other.close();
});

test('remote volume command is accepted in an insecure browser context',async({page,browser})=>{
  const targetName='Acceptance target '+Date.now();
  await page.addInitScript(()=>Object.defineProperty(crypto,'randomUUID',{value:undefined,configurable:true}));await login(page);
  await page.getByRole('button',{name:'Устройства и управление',exact:true}).click();
  await page.getByRole('textbox',{name:'Название плеера'}).fill(targetName);
  await page.getByRole('checkbox',{name:'Разрешить управление с моих устройств'}).check();
  const other=await browser.newContext();const second=await other.newPage();await second.addInitScript(()=>Object.defineProperty(crypto,'randomUUID',{value:undefined,configurable:true}));await login(second);
  await second.getByRole('button',{name:'Устройства и управление',exact:true}).click();
  await second.getByRole('button',{name: targetName+' Можно управлять'}).click();
  await second.getByRole('slider',{name:'Громкость на устройстве'}).press('Home');
  await expect(second.getByText('Команда принята',{exact:true})).toBeVisible();await other.close();
});

test('logout invalidates the session',async({page})=>{
  await login(page);expect((await page.request.post('/api/auth/logout')).ok()).toBeTruthy();await page.reload();
  await expect(page.getByRole('button',{name:'Войти',exact:true})).toBeVisible();expect((await page.request.get('/api/auth/me')).status()).toBe(401);
});


test('wave replaces a failed source before the next button requests audio', async ({page}) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'wave-readiness'});
  const streamRefs: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/listen/stream') streamRefs.push(url.searchParams.get('ref') ?? '');
  });
  await audioProbe(page);
  const errors = await login(page);
  await page.getByRole('button', {name:'Моя волна: слушать', exact:true}).click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  await page.goto('/#/player?panel=queue');
  const queue = page.getByRole('region', {name:'Очередь', exact:true});
  await expect(queue.getByText('Рабочая замена', {exact:true})).toBeVisible();
  await expect(queue.getByText('Сломанный источник', {exact:true})).toHaveCount(0, {timeout: 12000});
  await page.getByRole('button', {name:'Очередь воспроизведения', exact:true}).click();
  await page.getByRole('button', {name:'Следующий трек', exact:true}).click();
  await expect.poll(async () => decodeURIComponent((await audioState(page))?.src ?? '')).toContain('ref=nd:nd2');
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  expect(streamRefs).not.toContain('nd:missing');
  expect(errors).toEqual([]);
});


test('favorites and audio work without AbortSignal.timeout', async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(AbortSignal, 'timeout', {value: undefined, configurable: true}));
  await audioProbe(page);
  const errors = await login(page);
  const favorites = page.waitForResponse(response => response.url().endsWith('/api/nd/liked'));
  await page.goto('/#/liked');
  await expect(page.getByRole('heading', {name:'Понравившиеся', exact:true})).toBeVisible();
  expect((await favorites).ok()).toBeTruthy();
  await playlist(page);
  await page.getByRole('button', {name:'Слушать', exact:true}).first().click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  expect(errors).toEqual([]);
});

test('settings navigate without the router hash and keep keyboard controls accessible', async ({page}) => {
  const errors = await login(page);
  await page.goto('/#/more');
  const nav = page.getByRole('navigation', {name:'Разделы настроек'});
  const control = page.getByRole('switch', {name:'Подготовка следующих треков'});
  await expect(control).toBeChecked();
  await control.press('Space');
  await expect(control).not.toBeChecked();
  await nav.getByRole('button', {name:'Устройства', exact:true}).click();
  await expect(page.getByRole('heading', {name:'Устройства и уведомления', exact:true})).toBeFocused();
  expect(new URL(page.url()).hash).toBe('#/more');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => document.documentElement.clientWidth + 1),
  );
  expect(errors).toEqual([]);
});


test('a large favorites collection keeps bounded DOM rows and the full playback queue', async ({page}, testInfo) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'large-favorites'});
  const legacyIOS = testInfo.project.name === 'webkit-mobile';
  if (legacyIOS) await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {value:'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_13 like Mac OS X)'});
    if (typeof AudioContext !== 'undefined') {
      const prototype = AudioContext.prototype;
      const original = prototype.createMediaElementSource;
      prototype.createMediaElementSource = function (element) {
        (window as any).__graphCalls = ((window as any).__graphCalls ?? 0) + 1;
        return original.call(this, element);
      };
    }
  });
  await audioProbe(page);
  const errors = await login(page);
  await page.goto('/#/liked');
  await expect(page.getByText('1458 треков', {exact:true})).toBeVisible();
  await expect(page.locator('main ul > li')).toHaveCount(50);
  await page.locator('[data-liked-more]').scrollIntoViewIfNeeded();
  await expect(page.getByText('Избранное №0051', {exact:true})).toBeVisible();
  await expect(page.getByText('Избранное №0001', {exact:true})).toBeVisible();
  await expect(page.locator('main ul > li')).toHaveCount(100);
  const search = page.getByRole('searchbox', {name:'Найти среди понравившихся'});
  await search.fill('1458');
  await expect(page.locator('main ul > li')).toHaveCount(1);
  await expect(page.getByText('Избранное №1458', {exact:true})).toBeVisible();
  await search.fill('');
  await page.getByRole('button', {name:'Слушать «Избранное №0001»', exact:true}).click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  if (legacyIOS) expect(await page.evaluate(() => (window as any).__graphCalls ?? 0)).toBe(0);
  await page.goto('/#/player?panel=queue');
  const queue = page.getByRole('region', {name:'Очередь', exact:true});
  await expect(queue.getByText('Далее: 1457', {exact:true})).toBeVisible();
  await expect(queue.locator('li[data-queue-index]')).toHaveCount(80);
  await queue.getByRole('button', {name:'Дальше', exact:true}).click();
  await expect(queue.getByText('Избранное №0081', {exact:true})).toBeVisible();
  if (testInfo.project.use.isMobile) {
    await page.goto('/#/player');
    const tools = page.getByRole('group', {name:'Дополнительные кнопки плеера'});
    const shuffle = tools.getByRole('button', {name:'Перемешать', exact:true});
    await expect(shuffle).toHaveAttribute('aria-pressed', 'false');
    const cover = await page.locator('.player-art').boundingBox();
    expect(cover).not.toBeNull();
    expect(Math.abs(cover!.width - cover!.height)).toBeLessThan(1);
    const controls = await tools.boundingBox();
    expect(controls!.y).toBeGreaterThan(page.viewportSize()!.height * 0.78);
    await shuffle.click();
    await expect(tools.getByRole('button', {name:'Перемешивание включено'})).toHaveAttribute('aria-pressed', 'true');
  }
  expect(errors).toEqual([]);
});


test('favorites sort, filter downloads and keep the view on returning', async ({page}) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'large-favorites', 'x-qqmusic-filter-fixture':'1'});
  const errors = await login(page);
  await page.goto('/#/liked');
  const sort = page.getByRole('combobox', {name:'Сортировка понравившихся'});
  const first = page.locator('main ul > li').first();
  await sort.selectOption('oldest');
  await expect(first).toContainText('Избранное №1458');
  await sort.selectOption('artist');
  await expect(first).toContainText('Альфа');
  await page.getByRole('checkbox', {name:'Только скачанные'}).check();
  await expect(first).toContainText('Избранное №0001');
  await page.locator('[data-liked-more]').scrollIntoViewIfNeeded();
  const nextTrack = page.getByText('Избранное №0051', {exact:true});
  await expect(nextTrack).toBeVisible();
  await page.goto('/#/library');
  await page.goto('/#/liked');
  await expect(nextTrack).toBeVisible();
  await page.reload();
  await expect(nextTrack).toBeVisible();
  await expect(first).toContainText('Избранное №0001');
  await expect(sort).toHaveValue('artist');
  await expect(page.getByRole('checkbox', {name:'Только скачанные'})).toBeChecked();
  expect(errors).toEqual([]);
});

test('an invited account sees welcome choices and can skip setup', async ({page, playwright}, testInfo) => {
  const admin = await playwright.request.newContext({baseURL: testInfo.project.use.baseURL});
  let code: string;
  try {
    expect((await admin.post('/api/auth/login', {data:{username:'admin', password:'test'}})).ok()).toBeTruthy();
    const invite = await admin.post('/api/admin/invites', {data:{}});
    expect(invite.ok()).toBeTruthy();
    ({code} = await invite.json());
  } finally { await admin.dispose(); }
  await page.goto('/');
  await page.getByRole('button', {name:'У меня есть код приглашения'}).click();
  await page.getByLabel('Код приглашения').fill(code);
  await page.getByLabel('Имя', {exact:true}).fill(`new${Date.now()}`);
  await page.getByLabel('Пароль', {exact:true}).fill('test-password');
  await page.getByLabel('Пароль ещё раз', {exact:true}).fill('test-password');
  await page.getByRole('button', {name:'Создать аккаунт'}).click();
  await expect(page.getByRole('heading', {name:'Добро пожаловать в QQMusic'})).toBeVisible();
  for (const name of ['Поймать волну', 'Выбрать исполнителей', 'Перенести музыку']) {
    await expect(page.getByRole('button', {name, exact:true})).toBeVisible();
  }
  await page.getByRole('button', {name:'Пропустить настройку'}).click();
  await expect(page.getByRole('heading', {name:'Для тебя', exact:true})).toBeVisible();
  expect((await (await page.request.get('/api/experience/home')).json()).welcome_done).toBe(true);
});

test('mobile artwork gestures, cover fallback and automatic lyrics work together', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'touch player');
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'mobile-player'});
  const failures: string[] = [];
  const lyrics: string[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/nd/cover/') && url.searchParams.get('size') === '1000' && response.status() === 404) {
      failures.push(url.pathname);
    }
    if (url.pathname === '/api/music/lyrics/find' && response.ok()) lyrics.push(url.searchParams.get('title') ?? '');
  });
  await audioProbe(page);
  await login(page);
  await playlist(page);
  await page.getByRole('button', {name:'Слушать', exact:true}).first().click();
  await page.goto('/#/player');
  const title = page.getByRole('region', {name:'Сейчас играет'}).getByRole('heading', {level:1});
  const first = (await title.textContent())!;
  const artwork = page.locator('[data-player-swipe]');
  await expect.poll(() => failures.length).toBeGreaterThan(0);
  const fallback = artwork.locator('img[src$="size=300"]');
  await expect(fallback).toBeVisible();
  await expect.poll(() => fallback.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => lyrics.includes(first)).toBe(true);
  const transport = page.getByRole('group', {name:'Управление воспроизведением'});
  await expect(transport.getByRole('button', {name:'Не нравится', exact:true})).toBeVisible();
  await expect(transport.getByRole('button', {name:/понравившихся|понравившиеся/})).toBeVisible();
  const text = page.getByRole('button', {name:'Текст песни', exact:true});
  await text.click();
  await expect(text).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', {name:`Автоматический текст · ${first}`})).toBeVisible();
  await expect(artwork).toHaveCount(0);
  const stage = page.locator('.player-stage');
  await expect(stage).toHaveAttribute('data-lyrics-quiet', 'true');
  await expect(transport).toBeHidden();
  await expect(stage.locator('.player-fold')).toHaveAttribute('inert', '');
  await page.getByRole('button', {name:'Строка 2', exact:true}).tap();
  await expect(stage).toHaveAttribute('data-lyrics-quiet', 'false');
  await expect(transport).toBeVisible();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThanOrEqual(12);
  const lyricsScroll = stage.locator('.player-lyrics-scroll');
  await expect(lyricsScroll.locator('[aria-current="true"]')).toHaveCSS('border-inline-start-width', '2px');
  await lyricsScroll.evaluate((node) => {
    node.dispatchEvent(new WheelEvent('wheel', {bubbles:true, deltaY:300}));
    node.scrollTop = node.scrollHeight;
  });
  await expect.poll(() => lyricsScroll.evaluate(node => node.scrollTop)).toBeGreaterThan(500);
  await expect.poll(() => lyricsScroll.evaluate(node => node.scrollTop), {timeout:8000}).toBeLessThan(400);
  await text.click();
  await expect(artwork).toBeVisible();
  await page.getByRole('button', {name:'Качество звука', exact:true}).click();
  const quality = page.getByRole('dialog', {name:'Качество звука'});
  await expect(quality.getByRole('radio', {name:/Автоматически/})).toBeChecked();
  await quality.getByText('Исходное', {exact:true}).click();
  await expect(quality.getByRole('radio', {name:/Исходное/})).toBeChecked();
  await quality.getByRole('button', {name:'Закрыть', exact:true}).last().click();
  const trackMenu = page.getByRole('region', {name:'Сейчас играет'}).getByRole('button', {name:/^Ещё: /});
  await trackMenu.click();
  const menu = page.getByRole('dialog');
  await expect(menu.getByRole('button', {name:/Моя волна по треку/})).toBeVisible();
  await menu.getByRole('button', {name:'Закрыть', exact:true}).last().click();
  const swipe = async (dx: number, dy: number) => artwork.evaluate((node, [x, y]) => {
    node.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, pointerId:1, isPrimary:true, pointerType:'touch', clientX:160, clientY:160}));
    node.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:1, isPrimary:true, pointerType:'touch', clientX:160 + x, clientY:160 + y}));
  }, [dx, dy]);
  await artwork.evaluate((node) => { (node as HTMLElement).setPointerCapture = () => {}; });
  await swipe(12, -105);
  await expect(title).toHaveText(first);
  await swipe(-31, 10);
  await expect(title).not.toHaveText(first);
  const queueToggle = page.getByRole('button', {name:'Очередь воспроизведения', exact:true});
  await queueToggle.click();
  const queue = page.getByRole('region', {name:'Очередь', exact:true});
  for (const name of ['Прослушано', 'Сейчас играет', 'Далее']) {
    await expect(queue.getByRole('heading', {name, exact:true})).toBeVisible();
  }
  await expect(transport).toBeHidden();
  await queueToggle.click();
  await expect(artwork).toBeVisible();
  await text.click();
  await expect.poll(() => new Set(lyrics).size).toBeGreaterThan(1);
  await text.click();
  await artwork.evaluate((node) => { (node as HTMLElement).setPointerCapture = () => {}; });
  await swipe(32, 8);
  await expect(title).toHaveText(first);
  await stage.locator('.player-header').evaluate(node => {
    node.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, pointerId:1, isPrimary:true, pointerType:'touch', clientX:160, clientY:28}));
    node.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:1, isPrimary:true, pointerType:'touch', clientX:164, clientY:98}));
  });
  const mini = page.getByTitle('Открыть плеер');
  await expect(mini).toBeVisible();
  await mini.evaluate(node => {
    node.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, pointerId:2, isPrimary:true, pointerType:'touch', clientX:100, clientY:40}));
    node.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:2, isPrimary:true, pointerType:'touch', clientX:66, clientY:42}));
  });
  await expect(mini).not.toContainText(first);
  await mini.tap();
  await expect(title).toBeVisible();
});

test('one track can be saved to multiple playlists and undone', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'playlist write fixture');
  await login(page);
  await playlist(page);
  const rows = page.getByRole('button', {name:/^Ещё: /});
  await rows.first().click();
  await page.getByRole('dialog').getByRole('button', {name:/^Добавить в плейлист/}).click();
  const picker = page.getByRole('dialog', {name:'Добавить в плейлисты'});
  const road = picker.getByRole('checkbox', {name:/Для дороги/});
  const evening = picker.getByRole('checkbox', {name:/На вечер/});
  await expect(picker.getByText('Уже в плейлисте').first()).toBeVisible();
  await expect(picker.getByText('Чужой сборник')).toHaveCount(0);
  await road.check();
  await evening.check();
  await picker.getByRole('button', {name:'Добавить', exact:true}).click();
  const undo = page.getByRole('button', {name:'Отменить', exact:true});
  await expect(undo).toBeVisible();
  const memberships = async () => {
    const res = await page.request.get('/api/playlists/track-memberships', {params:{ref:'nd:nd1'}});
    expect(res.ok()).toBeTruthy();
    return (await res.json()).filter((row: {id:string}) => ['save-a', 'save-b'].includes(row.id));
  };
  expect((await memberships()).map((row: {contains:boolean}) => row.contains)).toEqual([true, true]);
  await undo.click();
  await expect(page.getByText('Добавление отменено', {exact:true})).toBeVisible();
  expect((await memberships()).map((row: {contains:boolean}) => row.contains)).toEqual([false, false]);

  const ref = 'dz:123456789';
  const catalogSelection = {ref, playlist_ids:['save-a', 'save-b']};
  const queued = await page.request.post('/api/playlists/save-track', {data:catalogSelection});
  expect(queued.ok()).toBeTruthy();
  const reservation = await queued.json();
  expect(reservation.queued).toBe(2);
  const reserved = await page.request.get('/api/playlists/track-memberships', {params:{ref}});
  expect((await reserved.json()).filter((row: {pending:boolean}) => row.pending)).toHaveLength(2);
  const repeated = await page.request.post('/api/playlists/save-track', {data:catalogSelection});
  expect((await repeated.json()).queued).toBe(0);
  const cancel = await page.request.post('/api/playlists/undo-save', {data:{token:reservation.undo}});
  expect(await cancel.json()).toEqual({undone:2, failed:0});
  const after = await page.request.get('/api/playlists/track-memberships', {params:{ref}});
  expect((await after.json()).filter((row: {pending:boolean}) => row.pending)).toHaveLength(0);
});

test('a silent source exposes controls and playback recovers without switching songs', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'startup recovery against the test server');
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'slow-start'});
  const retried = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === '/api/listen/stream' && url.searchParams.has('retry');
  });
  await audioProbe(page);
  const errors = await login(page);
  await playlist(page);
  await page.getByRole('button', {name:'Слушать', exact:true}).first().click();
  await page.goto('/#/player');
  await expect(page.getByRole('button', {name:'Перезапустить загрузку', exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Следующий', exact:true})).toBeVisible();
  expect(new URL((await retried).url()).searchParams.get('ref')).toBe('nd:nd1');
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  await expect(page.getByRole('heading', {name:'Северный свет', exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});

test('mobile queue supports undo, batch playlist additions and playback diagnostics', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'mobile listener tools');
  await audioProbe(page);
  await login(page);
  await playlist(page);
  await page.getByRole('button',{name:'Слушать',exact:true}).first().click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(.5);
  await page.getByRole('button',{name:'Очередь воспроизведения',exact:true}).click();
  const queue = page.getByRole('region',{name:'Очередь',exact:true});
  await expect(queue.getByText('Далее: 89', {exact:true})).toBeVisible();
  await queue.getByRole('button',{name:'Убрать из очереди',exact:true}).first().click();
  await expect(queue.getByText('Далее: 88', {exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Отменить',exact:true}).click();
  await expect(queue.getByText('Далее: 89', {exact:true})).toBeVisible();
  await queue.getByRole('button',{name:'Выбрать треки',exact:true}).click();
  await queue.getByRole('checkbox',{name:'Выбрать «Останься до утра»',exact:true}).first().check();
  await queue.getByRole('checkbox',{name:'Выбрать «Тише города»',exact:true}).first().check();
  await queue.getByRole('button',{name:'В плейлист · 2',exact:true}).click();
  const added = page.waitForResponse(response => response.url().endsWith('/api/playlists/save-collection'));
  await page.getByRole('button',{name:/Ночной маршрут 1 90/}).first().click();
  const saved = await added;
  expect(saved.ok()).toBeTruthy();
  expect(saved.request().postDataJSON()).toEqual({playlist_id:'1', refs:['nd:nd2','nd:nd3']});
  await page.goto('/#/player');
  await expect(page.getByRole('link',{name:'Понравившиеся',exact:true})).toBeVisible();
  await page.getByRole('region',{name:'Сейчас играет',exact:true}).getByRole('button',{name:/Ещё: «Северный свет»/}).click();
  await expect(page.getByRole('button',{name:'Скопировать диагностику',exact:true})).toBeVisible();
});

test('browser downloads play ready items and retry only selected failures', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'browser download actions');
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'listener-tools'});
  await audioProbe(page);
  await login(page);
  await page.goto('/#/downloads');
  await page.getByRole('checkbox',{name:'Выбрать загрузку «Вторая ошибка»'}).check();
  const retry = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/downloads/retry-batch'));
  await page.getByRole('button',{name:'Повторить выбранные · 1',exact:true}).click();
  expect((await retry).postDataJSON()).toEqual({ids:[3]});
  await page.getByRole('button',{name:'Слушать «Готовая загрузка»',exact:true}).click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(.5);
});

test('iOS 18 uses an attached system audio element and keeps playing on visibility change', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'iOS audio path');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {value:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0_1 like Mac OS X)'});
    const audioSession = Object.assign(new EventTarget(), {type:'auto', state:'active'});
    Object.defineProperty(navigator, 'audioSession', {configurable:true, value:audioSession});
    // Ports without platform Now Playing still exercise the app's metadata handoff.
    if (!navigator.mediaSession || typeof MediaMetadata === 'undefined') {
      Object.defineProperty(navigator, 'mediaSession', {configurable:true, value:{metadata:null, setActionHandler() {}}});
      Object.defineProperty(window, 'MediaMetadata', {configurable:true, value:class {
        constructor(data: MediaMetadataInit) { Object.assign(this, data); }
      }});
    }
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function() {
      (window as any).__systemAudioAtPlay = {
        type:audioSession.type, connected:this.isConnected,
        title:navigator.mediaSession.metadata?.title, artist:navigator.mediaSession.metadata?.artist,
      };
      // Simulate Safari making the native media card active after the playback request.
      navigator.mediaSession.metadata = null;
      return play.call(this);
    };
  });
  await audioProbe(page);
  const errors = await login(page);
  await playlist(page);
  await page.getByRole('button',{name:'Слушать', exact:true}).first().click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  expect(await page.evaluate(() => (window as any).__systemAudioAtPlay)).toEqual({
    type:'playback', connected:true, title:'Северный свет', artist:'Далёкие берега',
  });
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Северный свет');
  await expect(page).toHaveTitle('Северный свет — Далёкие берега');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {configurable:true, value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const position = (await audioState(page))!.time;
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(position + 0.3);
  const report: string[] = await page.evaluate(() => JSON.parse(sessionStorage.getItem('qqmusic-ios-audio-report') ?? '[]'));
  expect(report.some(entry => entry.includes('visibilitychange hidden active') && entry.includes('session=playback'))).toBeTruthy();
  await page.getByRole('button', {name:'Следующий трек', exact:true}).click();
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Останься до утра');
  await expect(page).toHaveTitle('Останься до утра — Далёкие берега');
  expect(errors).toEqual([]);
});


test('a playlist can be published, discovered and saved from another account', async ({page, browser}, testInfo) => {
  await login(page);
  const title = `Подборка ${testInfo.project.name} ${Date.now()}`;
  const created = await page.evaluate(async (name) => {
    const create = await fetch('/api/community/playlists', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name}),
    });
    const row = await create.json();
    const edit = await fetch(`/api/community/playlists/${row.id}`, {
      method:'PATCH', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision:row.revision, items:[{ref:'nd:test-entry', title:'Трек подборки', artist:'Исполнитель'}]}),
    });
    if (!edit.ok) throw new Error(await edit.text());
    return row.id as number;
  }, title);
  await page.goto(`/#/community-playlist/${created}`);
  await page.getByLabel('Описание подборки').fill('Описание для каталога');
  await page.getByRole('button', {name:'Опубликовать для всех'}).click();
  await expect(page.getByRole('button', {name:'Снять с публикации'})).toBeVisible();
  const context = await browser.newContext({baseURL: testInfo.project.use.baseURL, viewport: page.viewportSize()});
  try {
    const viewer = await context.newPage();
    await login(viewer, 'editor');
    await viewer.goto('/#/published-playlists');
    await viewer.getByRole('link', {name:new RegExp(title)}).click();
    await expect(viewer.getByText('Описание для каталога', {exact:true})).toBeVisible();
    await expect(viewer.getByRole('heading', {name:'Участники'})).toBeHidden();
    await viewer.getByRole('button', {name:'Сохранить себе'}).click();
    await expect(viewer.getByText('Вы владелец', {exact:false})).toBeVisible();
  } finally {
    await context.close();
  }
});


test('the track menu sends a report that appears in the admin queue', async ({page, browser}, testInfo) => {
  await login(page);
  await playlist(page);
  await page.getByRole('button', {name:/^Ещё: /}).first().click();
  await page.getByRole('button', {name:'Сообщить о треке', exact:true}).click();
  await expect(page.getByRole('heading', {name:'Сообщить о треке'})).toBeVisible();
  await page.getByLabel('Что случилось?').selectOption('artwork');
  await page.getByRole('button', {name:'Отправить', exact:true}).click();
  await expect(page.getByText('Сообщение отправлено', {exact:true})).toBeVisible();
  const context = await browser.newContext({baseURL: testInfo.project.use.baseURL, viewport: page.viewportSize()});
  try {
    const admin = await context.newPage();
    await login(admin, 'admin');
    await admin.goto('/#/admin/track-reports');
    await expect(admin.getByText(/^Неверная обложка/).first()).toBeVisible();
  } finally {
    await context.close();
  }
});

test('an audio upload shows its effective tags before importing', async ({page}) => {
  await login(page);
  await page.goto('/#/upload');
  const sampleBytes = 16000;
  const wav = Buffer.alloc(44 + sampleBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(sampleBytes, 40);
  await page.locator('input[type=file]').first().setInputFiles({
    name:'Предпросмотр.wav', mimeType:'audio/wav', buffer:wav,
  });
  await page.getByLabel('Исполнитель', {exact:true}).fill('Тестовый исполнитель');
  await page.getByLabel('Название альбома').fill('Тестовый альбом');
  await page.getByLabel('Исполнитель альбома').fill('Тестовый исполнитель');
  await page.getByRole('button', {name:'Проверить 1 трек', exact:true}).click();
  const review = page.getByRole('dialog', {name:'Проверка импорта'});
  await expect(review.getByText('Тестовый альбом', {exact:true})).toBeVisible();
  await expect(review.getByText('1. Тестовый исполнитель — Предпросмотр', {exact:true})).toBeVisible();
  await review.getByRole('button', {name:'Отправить на проверку', exact:true}).click();
  await expect(page.getByRole('heading', {name:'Заявки на публикацию'})).toBeVisible();
  await expect(page.getByText(/^На проверке ·/).first()).toBeVisible();
});


test('sharing a library track copies a guest link without navigating away', async ({page, browser}, testInfo) => {
  await page.addInitScript(() => {
    document.execCommand = command => {
      if (command !== 'copy') return false;
      (window as any).__copiedTrackLink = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    };
  });
  await login(page);
  await playlist(page);
  const original = page.url();
  await page.getByRole('button', {name:/^Ещё: /}).first().click();
  await page.getByRole('button', {name:'Поделиться треком', exact:true}).click();
  await expect(page.getByText('Ссылка скопирована', {exact:true})).toBeVisible();
  expect(page.url()).toBe(original);
  const link = await page.evaluate(() => (window as any).__copiedTrackLink as string);
  expect(link).toMatch(/\/s\/[A-Za-z0-9_-]+$/);
  const guest = await browser.newContext({baseURL: testInfo.project.use.baseURL, viewport: page.viewportSize()});
  try {
    const shared = await guest.newPage();
    await audioProbe(shared);
    await shared.addInitScript(() => {
      const original = HTMLMediaElement.prototype.play;
      let first = true;
      HTMLMediaElement.prototype.play = function () {
        if (first) {
          first = false;
          return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
        }
        return original.call(this);
      };
    });
    const stream = shared.waitForRequest(r => /\/api\/public\/[^/]+\/audio\//.test(new URL(r.url()).pathname));
    const preview = await guest.request.get(link);
    expect(await preview.text()).toContain('property="og:title"');
    const token = new URL(link).pathname.split('/').pop();
    expect((await guest.request.get('/api/public/' + token + '/cover')).ok()).toBeTruthy();
    await shared.goto(link);
    await expect(shared).toHaveURL(/#\/home\?share=/);
    await expect(shared.getByRole('heading', {name:'Твоя частота', exact:true})).toBeVisible();
    await expect(shared.getByRole('button', {name:'Регистрация', exact:true})).toBeVisible();
    const player = shared.getByRole('region', {name: 'Прослушивание'});
    await expect(player).toBeVisible();
    const play = player.getByRole('button', {name:'Слушать', exact:true});
    await expect(play).toBeEnabled();
    await play.click();
    await stream;
    await expect.poll(async () => (await audioState(shared))?.time ?? 0).toBeGreaterThan(0.3);
    await expect(shared.getByText('Это снимок выбранной музыки', {exact:false})).toHaveCount(0);
    await shared.getByRole('link', {name:'Библиотека', exact:true}).click();
    const signIn = shared.getByRole('dialog', {name:'Вход в QQMusic'});
    await expect(signIn).toBeVisible();
    await expect(shared).toHaveURL(/#\/home\?share=/);
    const before = (await audioState(shared))!.time;
    await expect.poll(async () => (await audioState(shared))?.time ?? 0).toBeGreaterThan(before + 0.1);
    await signIn.getByRole('button', {name:'Закрыть', exact:true}).last().click();
    await shared.getByRole('button', {name:'Регистрация', exact:true}).click();
    const signUp = shared.getByRole('dialog', {name:'Регистрация', exact:true});
    await expect(signUp.getByRole('button', {name:'Создать аккаунт', exact:true})).toBeVisible();
    await signUp.getByRole('button', {name:'Закрыть', exact:true}).last().click();
    await shared.evaluate(() => (window as any).__qqmAudio.dispatchEvent(new Event('ended')));
    await expect(signIn).toBeVisible();
    await signIn.getByRole('textbox', {name:'Имя или почта'}).fill('listener');
    await signIn.getByRole('textbox', {name:'Пароль', exact:true}).fill('test');
    await signIn.getByRole('button', {name:'Войти', exact:true}).click();
    await expect(signIn).toHaveCount(0);
    await expect(shared.getByRole('heading', {name:'Для тебя', exact:true})).toBeVisible();
    await expect(player).toBeVisible();
    await page.goto(link);
    await expect(page).toHaveURL(/#\/home\?share=/);
    await expect(page.getByRole('heading', {name:'Твоя частота', exact:true})).toBeVisible();
    await expect(page.getByRole('region', {name:'Прослушивание'})).toBeVisible();
  } finally {
    await guest.close();
  }
});

test('a catalog track link opens the selected recording after sign-in', async ({browser, page}, testInfo) => {
  const link = '/#/home?track=dz%3A1458&title=' + encodeURIComponent('Избранное №1458');
  const context = await browser.newContext({baseURL: testInfo.project.use.baseURL, viewport: page.viewportSize()});
  try {
    const shared = await context.newPage();
    await shared.route('**/api/listen?ref=dz%3A1458&full=1', request => request.fulfill({ json: {
      ref:'dz:1458', kind:'full', title:'Избранное №1458', artist:'Альфа', duration_s:200,
    }}));
    await shared.goto(link);
    await expect(shared.getByRole('heading', {name:'Твоя частота', exact:true})).toBeVisible();
    await shared.getByRole('button', {name:'Войти и слушать', exact:true}).click();
    const signIn = shared.getByRole('dialog', {name:'Вход в QQMusic'});
    await signIn.getByRole('textbox', {name:'Имя или почта'}).fill('listener');
    await signIn.getByRole('textbox', {name:'Пароль', exact:true}).fill('test');
    const stream = shared.waitForRequest(r => new URL(r.url()).pathname === '/api/listen/stream'
      && new URL(r.url()).searchParams.get('ref') === 'dz:1458');
    await signIn.getByRole('button', {name:'Войти', exact:true}).click();
    await expect(shared).toHaveURL(/#\/home\?track=/);
    await expect(shared.getByRole('region', {name:'Прослушивание'}).getByText('Избранное №1458', {exact:true})).toBeVisible();
    await stream;
  } finally {
    await context.close();
  }
});


test('mobile home restores the dock and opens favorites or queue in one tap', async ({page}) => {
  await page.setViewportSize({width: 390, height: 780});
  await audioProbe(page);
  await login(page);
  const shortcuts = page.getByRole('navigation', {name:'Быстрый доступ'});
  await shortcuts.getByRole('link', {name:'Понравившиеся'}).click();
  await expect(page).toHaveURL(/#\/liked$/);
  await playlist(page);
  await page.getByRole('button', {name:'Слушать', exact:true}).first().click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.3);
  const title = await page.getByRole('region', {name:'Прослушивание'}).locator('span[title]').first().getAttribute('title');
  await page.goto('/#/home');
  await page.reload();
  await expect(page.getByRole('region', {name:'Прослушивание'}).getByText(title!, {exact:true})).toBeVisible();
  await shortcuts.getByRole('link', {name:'Очередь'}).click();
  await expect(page).toHaveURL(/#\/player\?panel=queue/);
});


test('an expired guest link explains how to get a new link', async ({page}) => {
  const token = 'expired_fixture_' + '0'.repeat(32);
  await page.route('**/api/public/' + token, route => route.fulfill({
    status: 404,
    headers: {'X-QQMusic-Share-Error': 'share_expired'},
    json: {detail: 'Срок действия ссылки истёк'},
  }));
  await page.goto('/#/s/' + token);
  await expect(page.getByText('Срок действия ссылки истёк', {exact:true})).toBeVisible();
  await expect(page.getByText('Попросите отправителя поделиться новой ссылкой.')).toBeVisible();
  await expect(page.getByRole('region', {name:'Прослушивание'})).toHaveCount(0);
});

test('the full player shows one retry after a confirmed missing full recording', async ({page}) => {
  await login(page);
  await page.goto('/#/home?track=dz%3A98765&title=%D0%A2%D0%B5%D1%81%D1%82');
  await expect(page.getByRole('region', {name:'Прослушивание'})).toBeVisible();
  await page.goto('/#/player');
  const error = page.getByRole('alert').getByText('Полная версия недоступна');
  const start = page.getByRole('button', {name:'Слушать', exact:true});
  await expect(error.or(start).first()).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(error).toBeVisible();
  await expect(page.getByRole('button', {name:'Повторить', exact:true})).toHaveCount(1);
  await expect(page.getByRole('button', {name:'Перезапустить загрузку'})).toHaveCount(0);
});


test('touch rows hold for actions and tap for playback', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'touch row gestures');
  await audioProbe(page);
  await login(page);
  await page.goto('/#/playlist/2');
  await expect(page.getByRole('heading', {name:'Ночной маршрут 2', level:1})).toBeVisible();
  const row = page.getByRole('button', {name:/^Слушать «/}).first();
  await row.dispatchEvent('pointerdown', {pointerType:'touch', pointerId:41, isPrimary:true, clientX:90, clientY:50});
  const menu = page.getByRole('dialog');
  await expect(menu.getByRole('button', {name:'Играть следующим', exact:true})).toBeVisible();
  await expect(menu.getByRole('button', {name:/^Добавить в плейлист/})).toBeVisible();
  expect(await audioState(page)).toBeNull();
  await row.dispatchEvent('pointerup', {pointerType:'touch', pointerId:41, isPrimary:true});
  await menu.getByRole('button', {name:'Закрыть', exact:true}).last().click();
  await row.tap();
  await expect.poll(async () => (await audioState(page))?.paused).toBe(false);
  await expect.poll(async () => {
    const response = await page.request.get('/api/playlists', {params:{recent:true}});
    expect(response.ok()).toBeTruthy();
    const lists = await response.json() as {id:string; last_played_at?:string}[];
    return lists.find(p => p.id === '2')?.last_played_at;
  }).toBeTruthy();
  await page.goto('/#/playlists');
  const sorted = page.getByRole('region', {name:/^(Остальные|Ваши плейлисты)$/});
  await expect(sorted.getByRole('link').first()).toHaveText(/Ночной маршрут 2/);
});

test('collections restore the filtered list and show recent albums and playlists', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'desktop collection navigation');
  await login(page);
  await playlist(page);
  const filter = page.getByRole('searchbox', {name:'Поиск по трекам плейлиста'});
  await filter.fill('далёкие');
  const row = page.getByRole('button', {name:/^Ещё: /}).nth(36);
  await row.scrollIntoViewIfNeeded();
  const top = await page.evaluate(() => window.scrollY);
  expect(top).toBeGreaterThan(500);
  await row.click();
  await page.getByRole('dialog').getByRole('button', {name:/^Перейти к альбому/}).click();
  await expect(page.getByRole('heading', {name:'После полуночи', exact:true, level:1})).toBeVisible();
  await expect(page.getByRole('heading', {name:'Диск 2', exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Слушать', exact:true})).toBeVisible();
  await page.getByRole('link', {name:'Далёкие берега', exact:true}).first().click();
  await expect(page.getByRole('region', {name:'Популярные треки', exact:true})).toBeVisible();
  await expect(page.getByRole('region', {name:'Релизы', exact:true})).toBeVisible();
  await page.getByRole('button', {name:'Назад', exact:true}).first().click();
  await page.getByRole('button', {name:'Назад', exact:true}).first().click();
  await expect(filter).toHaveValue('далёкие');
  await expect.poll(() => page.evaluate(expected => Math.abs(window.scrollY - expected), top)).toBeLessThan(80);

  await page.goto('/#/playlists');
  await page.getByRole('searchbox', {name:'Найти плейлист'}).fill('Ночной маршрут 1');
  const pin = page.getByRole('button', {name:/^(Открепить|Закрепить) «Ночной маршрут 1»$/});
  if ((await pin.getAttribute('aria-pressed')) !== 'true') await pin.click();
  await expect(page.getByRole('region', {name:'Закреплённые', exact:true}).getByRole('link', {name:/^Ночной маршрут 1 /})).toBeVisible();

  await page.goto('/#/home');
  const recent = page.getByRole('region', {name:'Недавно открывали', exact:true});
  await expect(recent.getByRole('link', {name:'Ночной маршрут 1', exact:true})).toBeVisible();
  await expect(recent.getByRole('link', {name:'После полуночи', exact:true})).toBeVisible();

  await page.goto('/#/library');
  await page.getByRole('link', {name:/^После полуночи/}).first().click();
  await expect(page.getByRole('heading', {name:'После полуночи', exact:true, level:1})).toBeVisible();
  const firstTrack = page.getByRole('button', {name:/^Слушать «/}).first();
  await firstTrack.hover();
  const shortcuts = page.locator('.track-interactive').first().locator('.track-hover-actions');
  await expect(shortcuts).toHaveCSS('opacity', '1');
  await expect(shortcuts.getByRole('button', {name:'Добавить в плейлист', exact:true})).toBeVisible();
});


test('catalog share plays the full recording as a guest and can be revoked', async ({page, browser}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'guest catalog API coverage');
  await login(page);
  const result = await page.request.post('/api/community/shares', {data:{kind:'track', id:'dz:995533000'}});
  expect(result.ok()).toBeTruthy();
  const {id, preview_url} = await result.json();
  const token = preview_url.split('/').pop();
  const guest = await browser.newContext({baseURL: testInfo.project.use.baseURL, viewport: page.viewportSize()});
  try {
    const metadata = await guest.request.get('/api/public/' + token);
    expect(await metadata.json()).toMatchObject({tracks:[{uid:'catalog', duration_s:200}]});
    const range = await guest.request.get('/api/public/' + token + '/audio/catalog', {headers:{Range:'bytes=0-31'}});
    expect(range.status()).toBe(206);
    expect(range.headers()['x-qqmusic-listen-kind']).toBe('full');
    expect((await range.body()).length).toBe(32);
    const hitmoz = await page.request.post('/api/community/shares', {data:{kind:'track', id:'hm:995533000'}});
    expect(hitmoz.ok()).toBeTruthy();
    const hitmozToken = (await hitmoz.json()).preview_url.split('/').pop();
    const hitmozRange = await guest.request.get('/api/public/' + hitmozToken + '/audio/catalog', {headers:{Range:'bytes=0-31'}});
    expect(hitmozRange.status()).toBe(206);
    expect(hitmozRange.headers()['x-qqmusic-listen-kind']).toBe('full');
    expect((await guest.request.get('/api/listen/preview?ref=dz%3A995533000')).status()).toBe(401);
    expect((await guest.request.get('/api/public/' + token + '/audio/other')).status()).toBe(404);
    const shared = await guest.newPage();
    await audioProbe(shared);
    await shared.goto(preview_url);
    const player = shared.getByRole('region', {name:'Прослушивание'});
    await expect(player.getByText('Гостевой трек', {exact:true})).toBeVisible();
    const play = player.getByRole('button', {name:'Слушать', exact:true});
    await expect(play.or(player.getByRole('button', {name:'Пауза', exact:true}))).toBeVisible();
    if (await play.isVisible()) await play.click();
    await expect.poll(async () => (await audioState(shared))?.time ?? 0).toBeGreaterThan(0.3);
    await shared.evaluate(() => { (window as any).__qqmAudio.currentTime = 45; });
    await expect.poll(async () => (await audioState(shared))?.time ?? 0).toBeGreaterThan(45);
    await expect(shared.getByRole('dialog')).toHaveCount(0);
    const unavailable = await page.request.post('/api/community/shares', {data:{kind:'track', id:'dz:995533001'}});
    expect(unavailable.ok()).toBeTruthy();
    const missingToken = (await unavailable.json()).preview_url.split('/').pop();
    const missing = await guest.request.get('/api/public/' + missingToken + '/audio/catalog');
    expect(missing.status()).toBe(503);
    expect(missing.headers()['x-qqmusic-share-error']).toBe('full_unavailable');
    expect((await page.request.delete('/api/community/shares/' + id)).ok()).toBeTruthy();
    expect((await guest.request.get('/api/public/' + token + '/audio/catalog')).status()).toBe(404);
  } finally { await guest.close(); }
});


test('confirmed missing lyrics hide the lyrics control in both players', async ({page}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit-mobile', 'mobile player controls');
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'missing-lyrics'});
  await audioProbe(page);
  await login(page);
  await playlist(page);
  const foundMissing = () => page.waitForResponse(response => response.url().includes('/api/music/lyrics/find?') && response.ok());
  const miniSearch = foundMissing();
  await page.getByRole('button', {name:'Слушать', exact:true}).first().click();
  await miniSearch;
  const mini = page.getByRole('region', {name:'Прослушивание'});
  await expect(mini).toBeVisible();
  await expect(mini.getByRole('button', {name:'Текст песни', exact:true})).toHaveCount(0);
  const fullSearch = foundMissing();
  await page.goto('/#/player?panel=lyrics');
  await fullSearch;
  await expect(page.locator('[data-player-swipe]')).toBeVisible();
  await expect(page.getByRole('button', {name:'Текст песни', exact:true})).toHaveCount(0);
});


test('release playlist editor keeps queue order and rejects stale edits', async ({page}) => {
  await login(page);
  const title = 'Очередь ' + Date.now();
  const created = await page.request.post('/api/playlists/save-collection', {
    data: {name: title, refs: ['nd:nd2', 'nd:nd1', 'nd:nd2']},
  });
  expect(created.status(), await created.text()).toBe(200);
  const {playlist_id: id} = await created.json();
  const url = '/api/playlists/' + id;
  const before = await (await page.request.get(url)).json();
  expect(before.tracks.map((track: {nd_song_id:string}) => track.nd_song_id)).toEqual(['nd2', 'nd1', 'nd2']);
  await page.goto('/#/playlist/' + id);
  await page.getByRole('button', {name:'Редактировать плейлист'}).click();
  const editor = page.getByRole('dialog', {name:'Редактировать плейлист'});
  await editor.getByRole('textbox', {name:'Название'}).fill(title + ' обновлена');
  await editor.getByRole('button', {name:'Убрать повторы · 1'}).click();
  const handles = editor.getByRole('button', {name:/Переместить/});
  const from = (await handles.first().boundingBox())!;
  const to = (await handles.nth(1).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {steps: 6});
  await page.mouse.up();
  await editor.getByRole('button', {name:'Сохранить', exact:true}).click();
  await expect(page.getByRole('heading', {name:title + ' обновлена', level:1})).toBeVisible();
  const after = await (await page.request.get(url)).json();
  expect(after.tracks.map((track: {nd_song_id:string}) => track.nd_song_id)).toEqual(['nd1', 'nd2']);
  const stale = await page.request.patch(url, {data:{order:[1, 0], order_version:before.order_version}});
  expect(stale.status()).toBe(409);
  expect((await page.request.patch('/api/playlists/save-other', {data:{name:'Подмена'}})).status()).toBe(403);
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL('image/png').split(',')[1]);
  await page.getByRole('button', {name:'Редактировать плейлист'}).click();
  const cover = page.waitForResponse(response => response.url().endsWith(url + '/cover') && response.request().method() === 'PUT');
  await editor.getByLabel('Сменить обложку').setInputFiles({name:'cover.png', mimeType:'image/png', buffer:Buffer.from(png, 'base64')});
  expect((await cover).ok()).toBeTruthy();
  const image = await page.request.get(url + '/cover');
  expect(image.headers()['content-type']).toBe('image/jpeg');
});

test('release favorite acts on the selection and can undo the unlike', async ({page}) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'large-favorites'});
  await login(page);
  await page.goto('/#/liked');
  await page.getByRole('button', {name:'Выбрать треки', exact:true}).click();
  await page.getByRole('checkbox', {name:'Выбрать «Избранное №0001»'}).check();
  await page.getByRole('button', {name:'В плейлист · 1'}).click();
  const picker = page.getByRole('dialog', {name:'Добавить понравившиеся в плейлист'});
  await picker.getByPlaceholder('Название').fill('Из выборки ' + Date.now());
  await picker.getByRole('button', {name:'Создать'}).click();
  await expect(page.getByText('Треки сохранены в плейлист', {exact:true})).toBeVisible();

  await page.getByRole('button', {name:'Выбрать треки', exact:true}).click();
  await page.getByRole('checkbox', {name:'Выбрать «Избранное №0001»'}).check();
  const unlike = page.waitForResponse(response => response.url().endsWith('/api/star') && response.request().postDataJSON().unstar === true);
  await page.getByRole('button', {name:'Убрать лайки', exact:true}).click();
  expect((await unlike).ok()).toBeTruthy();
  const restore = page.waitForResponse(response => response.url().endsWith('/api/star') && response.request().postDataJSON().unstar === false);
  await page.getByRole('button', {name:'Отменить', exact:true}).click();
  expect((await restore).ok()).toBeTruthy();
  await expect(page.getByText('Лайки восстановлены')).toBeVisible();
});

test('release wave applies the mode to the next song and saves the whole queue', async ({page}) => {
  await page.setExtraHTTPHeaders({'x-qqmusic-fixture':'wave-readiness'});
  await audioProbe(page);
  await login(page);
  await page.getByRole('button', {name:'Моя волна: слушать', exact:true}).click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.5);
  const next = page.waitForResponse(response => response.url().endsWith('/api/wave/acceptance-wave/next')
    && response.request().postDataJSON().mode === 'discover');
  await expect(page.getByRole('region', {name:'Твоя частота'}).locator('select')).toHaveCount(0);
  await page.getByTitle('Открыть плеер', {exact:true}).click();
  await expect(page).toHaveURL(/#\/player/);
  await expect(page.getByRole('combobox', {name:'Режим волны'})).toHaveCount(0);
  await page.getByRole('region', {name:'Сейчас играет', exact:true}).getByRole('button', {name:'Ещё: «Начало волны»', exact:true}).click();
  await page.getByRole('button', {name:'Режим волны', exact:true}).click();
  const modes = page.getByRole('dialog', {name:'Режим волны'});
  await expect(modes.getByRole('button', {name:'Обычная'})).toHaveAttribute('aria-pressed', 'true');
  await modes.getByRole('button', {name:'Больше нового'}).click();
  await expect(modes).toBeHidden();
  expect((await next).ok()).toBeTruthy();
  const audio = await audioState(page);
  expect(audio?.paused).toBe(false);
  expect(decodeURIComponent(audio?.src || '')).toContain('ref=nd:nd1');
  await page.goto('/#/player?panel=queue');
  await expect(page.getByText('Новый трек', {exact:true})).toBeVisible();
  await page.getByRole('button', {name:'Сохранить очередь', exact:true}).click();
  const picker = page.getByRole('dialog', {name:'Сохранить очередь'});
  await picker.getByPlaceholder('Название').fill('Снимок волны ' + Date.now());
  const saved = page.waitForResponse(response => response.url().endsWith('/api/playlists/save-collection'));
  await picker.getByRole('button', {name:'Создать'}).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  expect(response.request().postDataJSON().refs).toEqual(['nd:nd1', 'nd:nd2']);
});

test('release history is searchable, paginated and private', async ({page, browser}) => {
  await audioProbe(page);
  await login(page);
  const title = 'Ёж ' + Date.now();
  const events = Array.from({length:51}, (_, i) => ({
    event_id: title + '-' + i, ts: new Date(Date.now() - i * 86_400_000).toISOString(),
    kind:'start', client:'pwa', ref:'nd:nd1', nd_song_id:'nd1',
    track_metadata:{title, artist_credit:'Далёкие берега'},
  }));
  const posted = await page.request.post('/api/plays/events', {data:{events}});
  expect(posted.ok()).toBeTruthy();
  const q = title.replace('Ё', 'е');
  const history = await page.request.get('/api/plays/history', {params:{q}});
  expect(history.headers()['cache-control']).toBe('private, no-store');
  const {tracks, next} = await history.json();
  expect(tracks).toHaveLength(50);
  expect(next).toBeTruthy();
  const last = await page.request.get('/api/plays/history', {params:{q, before:next}});
  expect((await last.json()).tracks).toHaveLength(1);
  const other = await browser.newPage();
  try {
    await login(other, 'editor');
    expect((await (await other.request.get('/api/plays/history', {params:{q}})).json()).tracks).toEqual([]);
    expect((await other.request.get('/api/plays/history', {params:{before:next}})).status()).toBe(404);
  } finally { await other.close(); }
  await page.goto('/#/history');
  await page.getByRole('searchbox', {name:'Поиск по истории'}).fill(q);
  const play = page.getByRole('button', {name:'Слушать «' + title + '»', exact:true}).first();
  await expect(play).toBeVisible();
  await play.click();
  await expect.poll(async () => (await audioState(page))?.time ?? 0).toBeGreaterThan(0.2);
});
