import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prioritizeWaveTracks, uniqueWaveTracks } from '../src/lib/waveQueue.ts';

test('a late wave response cannot replay the current or skipped tracks under another ref', () => {
  const history = [
    { ref: 'nd:1', artist: 'Мегамозг', title: 'Вулканы' },
    { ref: 'dz:2', nd_song_id: '2', artist: 'Pointwave', title: 'Горящий театр' },
  ];
  const response = [
    { ref: 'dz:old', artist: 'Мегамозг', title: ' вулканы ' },
    { ref: 'nd:2', artist: 'Another alias', title: 'Other title' },
    { ref: 'dz:3', artist: 'B', title: 'Next' },
    { ref: 'dz:3', artist: 'B', title: 'Next' },
  ];
  assert.deepEqual(uniqueWaveTracks(response, history).map(t => t.ref), ['dz:3']);
});

test('upcoming wave picks checked audio first and removes unavailable sources', () => {
  const queue = ['slow', 'ready-a', 'broken', 'ready-b', 'unchecked'].map(ref => ({ref}));
  const results = new Map([['slow', 'checking'], ['ready-a', 'ready'], ['broken', 'unavailable'], ['ready-b', 'ready']]);
  assert.deepEqual(prioritizeWaveTracks(queue, results).map(t => t.ref), ['ready-a', 'ready-b', 'slow', 'unchecked']);
  assert.deepEqual(queue.map(t => t.ref), ['slow', 'ready-a', 'broken', 'ready-b', 'unchecked']);
});
