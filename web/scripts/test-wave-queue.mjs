import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uniqueWaveTracks } from '../src/lib/waveQueue.ts';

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
