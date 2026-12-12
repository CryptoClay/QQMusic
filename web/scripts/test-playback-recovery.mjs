import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { coverSwipeTrack, recoveryDelay, playbackError, swipeTrack } from '../src/lib/playbackRecovery.ts';

test('recovery is bounded and backs off instead of looping indefinitely', () => {
  assert.equal(recoveryDelay(0), 2000);
  assert.equal(recoveryDelay(1), 5000);
  assert.equal(recoveryDelay(2), null);
  assert.equal(recoveryDelay(-1), null);
  assert.match(playbackError(2, false), /Нет связи/);
  assert.match(playbackError(3, true), /декодировать/);
  assert.match(playbackError(4, true), /формат/);
});
test('track gestures ignore scrolling, short taps and slow drags', () => {
  assert.equal(swipeTrack(-90, 10, 200), 'next');
  assert.equal(swipeTrack(90, 10, 200), 'prev');
  assert.equal(swipeTrack(10, 100, 200), null);
  assert.equal(swipeTrack(90, 80, 200), null);
  assert.equal(swipeTrack(90, 0, 900), null);
  assert.equal(swipeTrack(20, 0, 100), null);
});

test('cover reacts to short flicks and deliberate drags without taking over a vertical scroll', () => {
  assert.equal(coverSwipeTrack(-29, 10, 100), 'next');
  assert.equal(coverSwipeTrack(42, 21, 550), 'prev');
  assert.equal(coverSwipeTrack(28, 6, 300), null);
  assert.equal(coverSwipeTrack(31, 30, 100), null);
  assert.equal(coverSwipeTrack(-24, 3, 60), null);
  assert.equal(coverSwipeTrack(65, 10, 1300), null);
});

async function playerRecovery(online = true, status = 206, listenError = null) {
  const source = await readFile(new URL('../src/lib/listen.ts', import.meta.url), 'utf8');
  const timers = new Map();
  const events = {};
  let sequence = 0;
  let now = 1000;
  let watchdog;
  const context = vm.createContext({
    recoveryDelay,
    playbackError,
    navigator: { onLine: online },
    fetch: async () => ({
      status, ok: status < 300,
      headers: new Headers(listenError ? { 'X-QQMusic-Listen-Error': listenError } : {}),
      json: async () => ({ detail: 'Источник временно недоступен' }),
    }),
    Date: { now: () => now },
    AbortController,
    window: {
      setTimeout(fn) {
        timers.set(++sequence, fn);
        return sequence;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      setInterval(fn) { watchdog = fn; },
      addEventListener(name, fn) {
        events[name] = fn;
      },
    },
  });
  const core = source.slice(source.indexOf('const WAVE_START_TIMEOUT_MS'), source.indexOf('let fadingTail'));
  vm.runInContext(
    stripTypeScriptTypes(`
    let state = {track:{ref:'nd:song'},queue:[{ref:'nd:song'}],index:0,position:42,phase:'playing',error:null,context:'library'};
    let audio = {src:'', currentTime:42, pause(){}, removeAttribute(){this.src='';}, load(){}};
    let resolving = null, pendingSeek = 0, played = null, errors = 0, plays = 0, notices = 0;
    function toast() { notices++; }
    function playbackDiagnostic() {}
    function hasNext(s) { return s.index+1 < s.queue.length; }
    function start(queue,index) { cancelRecovery(); set({index,track:queue[index],phase:'resolving'}); armWaveStart(audio); }
    function set(patch) { state = {...state, ...patch}; }
    function finishFade() {} function accrue() {} function checkpoint() {}
    function play() { plays++; } function reportEnd() { errors++; }
    function listenStreamUrl(ref) { return '/api/listen/stream?ref='+ref; }
    ${core}
    globalThis.driver = {diagnose:()=>diagnoseStream(audio),fail:(code=2)=>recoverStream(audio,code),cancel:cancelRecovery,
      wave:()=>{set({context:'wave:test',phase:'resolving',queue:Array.from({length:6},(_,i)=>({ref:'nd:'+i,title:'Song '+i}))}); armWaveStart(audio);},
      playedWave:()=>{
        cancelRecovery();
        waveHasPlayed = true;
        set({context:'wave:test',phase:'playing',queue:[state.track,{ref:'nd:unchecked'},{ref:'nd:ready'}]});
        waveReadiness = {context:'wave:test',tracks:new Map([['nd:ready','ready']])};
      },
      startup:()=>{set({phase:'resolving'}); beginStartup();},
      bufferProgress:()=>{lastAudioProgress=Date.now();},
      progressed:(time)=>{audio.currentTime=time;},
      snapshot:()=>({state,pendingSeek,errors,plays,notices,src:audio.src}),online:()=>{navigator.onLine=true;},
      change:()=>{cancelRecovery(); state={...state,track:{ref:'nd:another'},position:0};}};
  `),
    context,
  );
  return {
    driver: context.driver,
    timers,
    events,
    advance(ms) {
      now += ms;
      watchdog();
    },
    tick() {
      const pending = [...timers.values()];
      timers.clear();
      for (const fn of pending) fn();
    },
  };
}
test('actual player reopens at the saved position and stops after two attempts', async () => {
  const p = await playerRecovery();
  p.driver.fail();
  assert.equal(p.timers.size, 1);
  p.tick();
  assert.equal(p.driver.snapshot().pendingSeek, 42);
  assert.equal(p.driver.snapshot().state.index, 0);
  assert.match(p.driver.snapshot().src, /nd:song.*retry=/);
  p.driver.fail();
  p.tick();
  p.driver.fail();
  assert.equal(p.driver.snapshot().state.phase, 'error');
  assert.equal(p.driver.snapshot().plays, 2);
  assert.equal(p.driver.snapshot().errors, 1);
  assert.equal(p.timers.size, 0);
});
test('a stream error keeps progress between timeupdate events', async () => {
  const p = await playerRecovery();
  p.driver.progressed(43.5);
  p.driver.fail();
  p.tick();
  assert.equal(p.driver.snapshot().pendingSeek, 43.5);
});

test('a wave already playing skips an unchecked candidate after a permanent media failure', async () => {
  const p = await playerRecovery();
  p.driver.playedWave();
  p.driver.fail(4);
  assert.equal(p.driver.snapshot().state.track.ref, 'nd:ready');
  assert.equal(p.driver.snapshot().notices, 1);
});

test('offline recovery waits for connection and respects cancellation or track changes', async () => {
  const p = await playerRecovery(false);
  p.driver.fail();
  assert.equal(p.timers.size, 0);
  p.driver.online();
  p.events.online();
  assert.equal(p.driver.snapshot().pendingSeek, 42);
  assert.equal(p.driver.snapshot().plays, 1);
  const paused = await playerRecovery(false);
  paused.driver.fail();
  paused.driver.cancel();
  paused.driver.online();
  paused.events.online();
  assert.equal(paused.driver.snapshot().plays, 0);
  const changed = await playerRecovery();
  changed.driver.fail();
  changed.driver.change();
  changed.tick();
  assert.equal(changed.driver.snapshot().plays, 0);
  assert.equal(changed.driver.snapshot().state.track.ref, 'nd:another');
});
test('decode and unsupported format failures do not repeatedly reopen the source', async () => {
  for (const code of [3, 4]) {
    const p = await playerRecovery();
    p.driver.fail(code);
    assert.equal(p.timers.size, 0);
    assert.equal(p.driver.snapshot().state.phase, 'error');
  }
});

test('media error 4 retries a server outage but reports a missing file without retrying', async () => {
  const transient = await playerRecovery(true, 503);
  await transient.driver.diagnose();
  assert.equal(transient.timers.size, 1);
  transient.tick();
  assert.match(transient.driver.snapshot().src, /retry=/);
  const unavailable = await playerRecovery(true, 503, 'full_unavailable');
  await unavailable.driver.diagnose();
  assert.equal(unavailable.timers.size, 0);
  assert.equal(unavailable.driver.snapshot().state.error, 'Источник временно недоступен');
  const missing = await playerRecovery(true, 404);
  await missing.driver.diagnose();
  assert.equal(missing.timers.size, 0);
  assert.equal(missing.driver.snapshot().state.error, 'Источник временно недоступен');
});

test('the wave skips a slow startup at most three times in a row', async () => {
  const p = await playerRecovery();
  p.driver.wave();
  for (let i = 0; i < 4; i++) p.tick();
  assert.equal(p.driver.snapshot().state.index, 3);
  assert.equal(p.driver.snapshot().notices, 3);
  assert.equal(p.driver.snapshot().state.phase, 'error');
  assert.equal(p.timers.size, 0);
});

test('a silent startup reopens once, then returns actions instead of leaving the spinner', async () => {
  const p = await playerRecovery();
  p.driver.startup();
  p.advance(8999);
  assert.equal(p.driver.snapshot().plays, 0);
  p.advance(1);
  assert.equal(p.driver.snapshot().plays, 1);
  p.advance(9000);
  assert.equal(p.driver.snapshot().state.phase, 'error');
  assert.match(p.driver.snapshot().state.error, /не успел загрузиться/);
});

test('startup gives a growing buffer more time, and healthy playback is never reopened', async () => {
  const p = await playerRecovery();
  p.advance(50000);
  assert.equal(p.driver.snapshot().state.phase, 'playing');
  assert.equal(p.driver.snapshot().plays, 0);
  p.driver.startup();
  for (let i = 0; i < 3; i++) {
    p.advance(7000);
    p.driver.bufferProgress();
  }
  assert.equal(p.driver.snapshot().plays, 0);
  assert.equal(p.driver.snapshot().state.phase, 'resolving');
  p.advance(1000);
  assert.equal(p.driver.snapshot().state.phase, 'error');
});

test('cancelling startup prevents a later automatic skip', async () => {
  const p = await playerRecovery();
  p.driver.wave();
  p.driver.cancel();
  p.tick();
  assert.equal(p.driver.snapshot().state.index, 0);
});

test('one unsupported lock-screen action does not disable other controls', async () => {
  const source = await readFile(new URL('../src/lib/listen.ts', import.meta.url), 'utf8');
  const handlers = new Map();
  const seeks = [];
  const context = vm.createContext({
    navigator: { mediaSession: { setActionHandler(action, fn) {
      if (action === 'seekbackward') throw new Error('unsupported');
      handlers.set(action, fn);
    } } },
    MediaMetadata: class { constructor(data) { Object.assign(this, data); } },
    usesNativeAudio: () => false,
    URL,
    location: { href: 'https://qqmusic.test/' },
    state: { position: 42, duration: 120, repeat: 'off' },
    seek: position => seeks.push(position), resume() {}, pause() {}, next() {}, prev() {}, hasNext: () => true,
  });
  const fn = source.slice(source.indexOf('let titleBeforePlayback:'), source.indexOf('/** Explicitly continue'));
  vm.runInContext(stripTypeScriptTypes(fn + '\nmediaSession({title:"Song",artist:"Band"});'), context);
  assert.ok(handlers.has('nexttrack'));
  assert.ok(handlers.has('previoustrack'));
  assert.equal(handlers.get('seekforward'), null);
  handlers.get('seekto')({ seekTime: 77 });
  assert.deepEqual(seeks, [77]);
});
