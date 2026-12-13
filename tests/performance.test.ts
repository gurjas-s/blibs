import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseFootprint, processTree } from './performance/muse-memory.mjs';

test('the benchmark measures each PID from the physical footprint field', () => {
  const readings = parseFootprint(`
lightpanda-1.0.6-aarch64-macos [104]: 64-bit    Footprint: 102 MB (16384 bytes per page)
    phys_footprint: 102 MB
    phys_footprint_peak: 120 MB

node [101]: 64-bit    Footprint: 25 MB (16384 bytes per page)
    phys_footprint: 25 MB
    phys_footprint_peak: 31 MB

codex [103]: 64-bit    Footprint: 512 KB (16384 bytes per page)
    phys_footprint: 512 KB
    phys_footprint_peak: 1 MB
`);
  assert.deepEqual([...readings], [[104, 102], [101, 25], [103, 0.5]]);
});

test('the benchmark includes detached harness descendants and excludes other apps', () => {
  const tree = processTree(`
  107   103 /usr/bin/helper
  108     1 /usr/bin/unrelated
  101   100 /usr/bin/node
  103   101 /usr/bin/codex
  104   101 /home/with space/lightpanda-1.0.6-aarch64-macos
`, 101);
  assert.deepEqual([...tree], [
    [101, 'node'],
    [103, '/usr/bin/codex'],
    [104, '/home/with space/lightpanda-1.0.6-aarch64-macos'],
    [107, '/usr/bin/helper'],
  ]);
});


test('the read-only sync benchmark rejects options that can send a reply', () => {
  const benchmark = fileURLToPath(new URL('./performance/muse-memory.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [benchmark, '--sync', '--send'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Choose --check, --sync, or --send/);
});

test('the sync memory limit must be positive and only applies to sync', () => {
  const benchmark = fileURLToPath(new URL('./performance/muse-memory.mjs', import.meta.url));
  for (const args of [['--sync', '--max-sync-mib', '0'], ['--send', '--max-sync-mib', '100']]) {
    const run = spawnSync(process.execPath, [benchmark, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /requires --sync and a positive number/);
  }
});

test('live sync stress requires repeated read-only runs', () => {
  const benchmark = fileURLToPath(new URL('./performance/muse-memory.mjs', import.meta.url));
  for (const args of [['--sync', '--stress', '1'], ['--sync', '--stress', '2.5'], ['--send', '--stress', '8']]) {
    const run = spawnSync(process.execPath, [benchmark, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--stress requires --sync and an integer of at least 2/);
  }
});
