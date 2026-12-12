import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSettingsChange } from './settings.ts';

test('settings accepts explicit choices, including turning Quiet and switches off', () => {
  for (const change of [
    { kind: 'quiet', value: 0 }, { kind: 'quiet', value: 'manual' }, { kind: 'quiet', value: 30 },
    { kind: 'clipboard', value: false }, { kind: 'theme', value: 'system' }, { kind: 'theme', value: 'aubergine' }, { kind: 'theme', value: 'nacre' },
    { kind: 'mute', id: 'discord', value: true }, { kind: 'reducedMotion', value: true },
  ]) assert.deepEqual(parseSettingsChange(change), change);
});

test('settings rejects unknown actions, coerced values and forged folder paths', () => {
  for (const raw of [null, 1, [], {}, { kind: 'global' }, { kind: 'quiet', value: -1 }, { kind: 'keys', value: 'false' },
    { kind: 'mute', id: {}, value: true }, { kind: 'theme', value: 'mist' }, { kind: 'clipboard' }]) {
    assert.equal(parseSettingsChange(raw), undefined);
  }
  assert.deepEqual(parseSettingsChange({ kind: 'folder', value: '/tmp' }), { kind: 'folder' });
});
