// Run before `gh release create`: node scripts/release-check.ts <full sha of the published snapshot>
// Passes only when the Windows build workflow succeeded on that exact commit, the snapshot holds the
// same tree as this checkout (where the AppImage and APK are built), and the desktop and Android
// versions agree. Prints the tag and the run to take the Windows files from.

import { execFileSync } from 'node:child_process';

const sha = process.argv[2] ?? '';
if (!/^[0-9a-f]{40}$/.test(sha)) {
  console.error('usage: node scripts/release-check.ts <full 40-character sha of the snapshot on GitHub main>');
  process.exit(2);
}

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim();
let failed = false;
const check = (ok: boolean, what: string, detail = '') => {
  console.log(`${ok ? '✔' : '✘'} ${what}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed = true;
};

const tree = (rev: string) => run('git', ['rev-parse', `${rev}^{tree}`]);
const snapshotTree = tree(sha);
check(snapshotTree === tree('HEAD'), 'the snapshot holds the same files as this checkout', `${snapshotTree.slice(0, 7)} vs HEAD ${tree('HEAD').slice(0, 7)}`);
check(run('git', ['status', '--porcelain', '--untracked-files=no']) === '', 'this checkout has no uncommitted changes');

const desktopVersion = (JSON.parse(run('git', ['show', `${sha}:desktop/package.json`])) as { version: string }).version;
const androidVersion = /versionName\s*=\s*"([^"]+)"/.exec(run('git', ['show', `${sha}:android/app/build.gradle.kts`]))?.[1];
check(desktopVersion === androidVersion, 'the desktop and Android versions agree', `desktop ${desktopVersion}, Android ${androidVersion}`);

const { workflow_runs: runs } = JSON.parse(
  run('gh', ['api', `repos/{owner}/{repo}/actions/workflows/windows.yml/runs?head_sha=${sha}&per_page=20`]),
) as { workflow_runs: { id: number; status: string; conclusion: string | null; html_url: string }[] };
const passed = runs.find((r) => r.conclusion === 'success');
const pending = runs.find((r) => r.status !== 'completed');
check(
  passed !== undefined,
  'the Windows build passed on this exact commit',
  passed ? passed.html_url : pending ? `still running: ${pending.html_url}` : runs.length ? `${runs.length} run(s), none passed` : 'no run; is the snapshot pushed?',
);

if (failed) {
  console.log('\nNot ready to release.');
  process.exit(1);
}
console.log(`\nReady: tag v${desktopVersion}, target ${sha}`);
console.log(`Windows files: gh run download ${passed!.id} -n kainos-talk-windows -D desktop/release/windows`);
