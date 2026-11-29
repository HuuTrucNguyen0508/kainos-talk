/**
 * Electron runs on Wayland only when XDG_SESSION_TYPE says so, and a systemd user session (the
 * one that runs Start at login) can have WAYLAND_DISPLAY without it. Under X11 the app's dialogs
 * (Sign out, file pickers) open in a corner of the screen, behind its window. The checkout's
 * launcher sets the variable itself; the AppImage and other builds relaunch once with it set.
 */
export function needsWaylandRelaunch(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  // A platform asked for on the command line (the off-screen tests use headless) is kept.
  const chosen = argv.some((arg) => arg.startsWith('--ozone-platform'));
  return platform === 'linux' && Boolean(env.WAYLAND_DISPLAY) && !env.XDG_SESSION_TYPE && !chosen;
}

/**
 * What to start again: the AppImage file itself, since the binary runs from its temporary mount,
 * which is gone once this process exits; otherwise this binary with the same arguments.
 */
export function relaunchTarget(env: NodeJS.ProcessEnv, execPath: string, argv: readonly string[]): { execPath: string; args: string[] } {
  return { execPath: env.APPIMAGE || execPath, args: argv.slice(1) };
}
