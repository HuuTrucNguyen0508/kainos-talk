import assert from 'node:assert/strict';
import { test } from 'node:test';
import { panelFocus, TOGGLE_MS, type PanelWindow } from './panel-focus.ts';

type Tab = 'commands' | 'phone' | 'catch-up';

function fakeWindow() {
  const window = {
    closed: false, focused: true, focusCalls: 0,
    isDestroyed: () => window.closed,
    isFocused: () => window.focused,
    focus() { window.focusCalls++; window.focused = true; },
    close() { window.closed = true; },
  };
  return window satisfies PanelWindow;
}

function deferred() {
  let settle!: () => void;
  const promise = new Promise<void>((resolve) => { settle = resolve; });
  return { promise, settle };
}

test('focus leaving the panel closes it on every view', () => {
  for (const tab of ['commands', 'phone', 'catch-up'] as const) {
    const focus = panelFocus<Tab>();
    const window = fakeWindow();
    focus.blurred(window, tab);
    assert.equal(window.closed, true, tab);
  }
});

test('a dialog a row opened keeps the panel open, then gives focus back to it', async () => {
  const focus = panelFocus<Tab>();
  const window = fakeWindow();
  const dialog = deferred();
  focus.hold(window, dialog.promise);
  window.focused = false;
  focus.blurred(window, 'phone');
  assert.equal(window.closed, false);
  dialog.settle();
  await dialog.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.focusCalls, 1);
  focus.blurred(window, 'phone');
  assert.equal(window.closed, true, 'after the dialog, a click outside closes it again');
});

test('the panel holds until the last of two dialogs closes, and a failed one still lets go', async () => {
  const focus = panelFocus<Tab>();
  const window = fakeWindow();
  const first = deferred();
  const failed = Promise.reject(Error('no dialog'));
  focus.hold(window, first.promise);
  focus.hold(window, failed);
  await new Promise((resolve) => setImmediate(resolve));
  focus.blurred(window, 'commands');
  assert.equal(window.closed, false);
  first.settle();
  await new Promise((resolve) => setImmediate(resolve));
  focus.blurred(window, 'commands');
  assert.equal(window.closed, true);
});

test("a dialog from an earlier panel does not hold the next one open", () => {
  const focus = panelFocus<Tab>();
  const earlier = fakeWindow();
  focus.hold(earlier, new Promise(() => {}));
  earlier.close();
  const next = fakeWindow();
  focus.blurred(next, 'catch-up');
  assert.equal(next.closed, true);
});

test('the click on the opening button that dismissed the panel does not reopen it', () => {
  let clock = 1_000;
  const focus = panelFocus<Tab>(() => clock);
  focus.blurred(fakeWindow(), 'phone');
  clock += 100;
  assert.equal(focus.justDismissed('phone'), true);
  assert.equal(focus.justDismissed('catch-up'), false, 'a different view opens');
  clock += TOGGLE_MS;
  assert.equal(focus.justDismissed('phone'), false, 'a later click opens it again');
});

test('a panel that closed by itself, with a dialog up, counts as no dismissal', () => {
  const focus = panelFocus<Tab>();
  const window = fakeWindow();
  focus.hold(window, new Promise(() => {}));
  focus.blurred(window, 'phone');
  assert.equal(focus.justDismissed('phone'), false);
});
