import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { ChatTab } from '../driver.mjs';
import { offline } from './offline.mjs';

let browser;
before(async () => {
  const path = process.env.BFFD_CHROME;
  browser = await chromium.launch({...(path ? {executablePath:path} : {channel:'chrome'}), chromiumSandbox:true});
});
after(() => browser?.close());

export async function contextFor(t, viewport) {
  const ctx = await browser.newContext({serviceWorkers:'block', viewport});
  t.after(() => ctx.close());
  await offline(ctx);
  return ctx;
}

export async function pageFor(t) {
  return (await contextFor(t)).newPage();
}

export async function open(t, site, history = false) {
  const tab = new ChatTab(await pageFor(t), site);
  const {home, prefix} = tab.provider;
  const state = await tab.open(history ? home + prefix + 'old' : undefined);
  assert.equal(state.status, 'ready');
  return tab;
}

export async function assertSent(page, ...messages) {
  assert.deepEqual(await page.evaluate(() => window.submitted), messages);
}
