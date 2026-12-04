import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { capture } from '../core/capture';
import { latestEdits, mountOverlay, parseFrame, readToken, stripToken } from '../overlay/overlay';
import { META, el, pageDoc, pricingHtml, root } from './helpers';
import { harness, login } from './harness';

function page(html: string, hash: string) {
  return new JSDOM(html, { url: `http://localhost/pricing${hash}` });
}

function mountOn(dom: JSDOM, server: string) {
  return mountOverlay({
    server,
    doc: dom.window.document,
    win: dom.window as unknown as Window,
    storage: dom.window.sessionStorage,
    local: dom.window.localStorage,
    live: false,
  });
}

test('the token is read from the fragment and removed from the address', () => {
  assert.equal(readToken('#toolbar=abc'), 'abc');
  assert.equal(readToken('#/pricing'), undefined);
  assert.equal(stripToken('#toolbar=abc'), '');
  assert.equal(stripToken('#a=1&toolbar=abc'), '#a=1');
});

test('parseFrame reads an SSE frame', () => {
  assert.deepEqual(parseFrame('event: screenshot\ndata: {"a":1}'), { event: 'screenshot', data: { a: 1 } });
  assert.equal(parseFrame(': ping'), undefined);
});

test('latestEdits keeps the first source and latest destination per property', () => {
  const pin = {
    comments: [
      { updatedAt: '2026-01-01T00:00:01Z', edit: { property: 'text', from: 'a', to: 'b' } },
      { updatedAt: '2026-01-01T00:00:02Z', edit: { property: 'text', from: 'b', to: 'c' } },
    ],
  } as never;
  assert.equal(latestEdits(pin).get('text')?.from, 'a');
  assert.equal(latestEdits(pin).get('text')?.to, 'c');
});

test('with no token, the toolbar does not appear', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), '');
    await mountOn(dom, h.base);
    assert.equal(dom.window.document.getElementById('pins-root'), null);
  } finally {
    await h.close();
  }
});

test('the Option+Shift+P shortcut works when macOS reports the Option symbol', async () => {
  const dom = page(pricingHtml(), '');
  await mountOn(dom, 'http://localhost:8787');

  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    altKey: true,
    shiftKey: true,
    key: '∏',
    code: 'KeyP',
    bubbles: true,
  }));

  assert.ok(dom.window.document.getElementById('pins-token-gate'));
});

test('a token in the URL is stored for the tab and removed from the address bar', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    assert.equal(dom.window.location.hash, '');
    assert.equal(dom.window.sessionStorage.getItem(`pins:token:${h.base}`), h.token);
    assert.ok(dom.window.document.getElementById('pins-root'));
  } finally {
    await h.close();
  }
});

test('mount waits for body when its script runs in the document head', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    const doc = dom.window.document;
    doc.body.remove();
    Object.defineProperty(doc, 'readyState', { configurable: true, value: 'loading' });
    const mounting = mountOn(dom, h.base);
    await Promise.resolve();
    assert.equal(doc.getElementById('pins-root'), null);
    doc.documentElement.append(doc.createElement('body'));
    doc.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await mounting;
    assert.ok(doc.getElementById('pins-root'));
  } finally {
    await h.close();
  }
});

test('pins are shown as markers, and a past text edit is re-applied', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const src = pageDoc(pricingHtml({ ctaText: 'Hello' }));
    const cap = capture(el(src, '#cta'), root(src), META);
    await h.api.request('POST', '/api/comments', sam, {
      body: 'Hello → Hello World',
      pin: { ...cap, kind: 'element' },
      edit: { property: 'text', from: 'Hello', to: 'Hello World' },
    });

    const dom = page(pricingHtml({ ctaText: 'Hello' }), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    assert.equal(doc.querySelector('#cta')!.textContent, 'Hello World');
    assert.equal(doc.querySelectorAll('.pins-marker').length, 1);
  } finally {
    await h.close();
  }
});
