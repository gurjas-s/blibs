import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openLightpanda } from '../../src/service/lightpanda.ts';

test('Lightpanda opens an exported session and restores it after restart', {
  skip: process.env.BLIBS_TEST_LIGHTPANDA !== '1', timeout: 210_000,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-lp-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<div role="log"><p>${req.headers.cookie === 'session=fixture' ? 'Signed in' : 'Signed out'}</p></div>
      <textarea aria-label="Message"></textarea><button type="button" onclick="document.querySelector('p').textContent=document.querySelector('textarea').value">Send</button>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.close(); site.closeAllConnections(); });
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const state = path.join(home, 'session.json');
  fs.writeFileSync(state, JSON.stringify({
    cookies: [{ name: 'session', value: 'fixture', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
    origins: [{ origin, localStorage: [{ name: 'fixture', value: 'persisted' }] }],
  }));

  let context = await openLightpanda(home, state);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    assert.equal(await page.evaluate(() => document.querySelector<HTMLElement>('[role="log"]')?.innerText.trim()), 'Signed in');
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture')), 'persisted');
    await page.evaluate(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus());
    await page.keyboard.insertText('Sent through Lightpanda');
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('button')?.click());
    assert.equal(await page.evaluate(() => document.querySelector<HTMLElement>('[role="log"]')?.innerText.trim()), 'Sent through Lightpanda');
    await page.evaluate(() => {
      localStorage.removeItem('fixture');
      localStorage.setItem('renewed', 'new value');
    });
    await page.goto(origin + '/next');
    assert.equal(await page.evaluate(() => localStorage.getItem('renewed')), 'new value');
    await context.storageState({ path: state });
  } finally { await context.close(); }

  context = await openLightpanda(home, state);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    assert.equal(await page.evaluate(() => document.querySelector<HTMLElement>('[role="log"]')?.innerText.trim()), 'Signed in');
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('renewed')), 'new value');
  } finally { await context.close(); }
});
