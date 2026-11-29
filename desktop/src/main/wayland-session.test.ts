import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsWaylandRelaunch, relaunchTarget } from './wayland-session.ts';

test('a Linux start with a Wayland display but no session type relaunches on Wayland', () => {
  const argv = ['/tmp/.mount_Kainos/kainos-talk'];
  assert.equal(needsWaylandRelaunch('linux', { WAYLAND_DISPLAY: 'wayland-1' }, argv), true, 'the login service');
  assert.equal(needsWaylandRelaunch('linux', { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' }, argv), false, 'already Wayland');
  assert.equal(needsWaylandRelaunch('linux', { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'x11' }, argv), false, 'a session that says X11 stays X11');
  assert.equal(needsWaylandRelaunch('linux', { DISPLAY: ':0' }, argv), false, 'no Wayland display: X11');
  assert.equal(needsWaylandRelaunch('win32', { WAYLAND_DISPLAY: 'wayland-1' }, argv), false);
  assert.equal(needsWaylandRelaunch('linux', { WAYLAND_DISPLAY: 'wayland-1' }, [...argv, '--ozone-platform=headless']), false, 'a platform on the command line is kept');
});

test('the AppImage relaunches its own file, other builds their binary, with the same arguments', () => {
  assert.deepEqual(
    relaunchTarget({ APPIMAGE: '/home/me/Apps/Kainos-Talk-0.4.0-x86_64.AppImage' }, '/tmp/.mount_Kainos/kainos-talk', ['/tmp/.mount_Kainos/kainos-talk', '--hidden']),
    { execPath: '/home/me/Apps/Kainos-Talk-0.4.0-x86_64.AppImage', args: ['--hidden'] },
  );
  assert.deepEqual(relaunchTarget({}, '/opt/electron', ['/opt/electron', '/home/me/k/desktop']), { execPath: '/opt/electron', args: ['/home/me/k/desktop'] });
});
