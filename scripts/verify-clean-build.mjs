import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './clean.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
assert.ok(process.env.npm_execpath, 'Run this check with npm run verify:clean-build.');
const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], {
  cwd: root,
  stdio: 'inherit',
});
assert.equal(result.status, 0, 'The build must succeed after generated output is removed.');
for (const file of ['build/src/service/cli.js', 'build/src/service/worker.js', 'build/src/service/muse.js', 'build/src/service/lightpanda.js', 'build/src/service/delivery.js',
  'build/server/history.js', 'build/server/outbox.js', 'build/server/harness/opencode.js']) {
  assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `The clean build did not regenerate ${file}.`);
}
const cli = spawnSync(process.execPath, ['build/src/service/cli.js', '--help'], { cwd: root, encoding: 'utf8' });
assert.equal(cli.status, 0, cli.stderr);
assert.match(cli.stdout, /blibs setup/);
console.log('Clean build regenerated the CLI, browser worker, and relay.');
