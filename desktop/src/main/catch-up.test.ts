import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatchUp } from './catch-up.ts';

test('groups by destination, keeping calls separate from each thread and newest first', () => {
  const list = new CatchUp();
  const to = { kind: 'text', service: 'inbox', key: 'one' } as const;
  list.hold(to);
  const old = list.groups[0]!.id;
  list.hold({ ...to, key: 'two' });
  list.hold({ kind: 'calls', service: 'inbox' });
  list.hold({ kind: 'service', service: 'discord' });
  list.hold(to);
  list.dismiss(old);
  assert.equal(list.total, 5);
  assert.deepEqual(list.groups.map((g) => [g.to.kind, g.count]), [['text', 2], ['service', 1], ['calls', 1], ['text', 1]]);
  list.dismiss(list.groups[0]!.id);
  assert.equal(list.total, 3);
  list.clear('inbox');
  assert.equal(list.total, 1);
  list.clear();
  assert.equal(list.total, 0);
});

test('bounds memory and does not reuse an old phone’s action after clearing', () => {
  const list = new CatchUp();
  for (let i = 0; i < 101; i++) list.hold({ kind: 'text', service: 'inbox', key: String(i) });
  assert.equal(list.total, 100);
  const id = list.groups[0]!.id;
  list.clear('inbox');
  list.hold({ kind: 'text', service: 'inbox', key: '100' });
  list.dismiss(id);
  assert.equal(list.total, 1);
});
