import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

test('closing a local account test drains an intercepted browser request before disposing its Worker', { timeout: 30000 }, async () => {
  const fixture = await startEditorFixture();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const dispatch = fixture.runtime.dispatchFetch.bind(fixture.runtime);
  const dispose = fixture.runtime.dispose.bind(fixture.runtime);
  let disposing = false, served = false;
  fixture.runtime.dispatchFetch = async (...args) => {
    if (new URL(args[0]).pathname !== '/theme.css') return dispatch(...args);
    entered.resolve();
    await release.promise;
    const response = await dispatch(...args);
    served = response.ok;
    return response;
  };
  fixture.runtime.dispose = (...args) => { disposing = true; return dispose(...args); };
  try {
    const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 }, true);
    const page = await context.newPage();
    await page.route(admin + '/fixture-lifecycle', route => route.fulfill({ contentType: 'text/html', body: '<title>Local account</title>' }));
    await page.goto(admin + '/fixture-lifecycle');
    await page.evaluate(() => {
      // The page may close before Chromium delivers the reply to its JavaScript.
      void fetch('/theme.css').catch(() => {});
    });
    await entered.promise;
    const stopped = fixture.stop();
    try { assert.equal(disposing, false, 'the browser still has a request in the Worker'); }
    finally { release.resolve(); }
    await stopped;
    assert.equal(served, true);
    assert.equal(disposing, true);
    assert.equal(page.isClosed(), true);
    await fixture.stop();
  } finally {
    release.resolve();
    await browser.close();
    await fixture.stop();
  }
});
