import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { capture } from '../core/capture';
import { latestEdits, mountOverlay, parseFrame, readToken, stripToken } from '../overlay/overlay';
import { META, el, pageDoc, pricingHtml, root } from './helpers';
import { harness, login, tick } from './harness';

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

test('a changed event refreshes the toolbar without a manual refresh', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    let push: (frame: string) => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        push = frame => controller.enqueue(new TextEncoder().encode(frame));
      },
    });
    await mountOverlay({
      server: h.base,
      doc: dom.window.document,
      win: dom.window as unknown as Window,
      storage: dom.window.sessionStorage,
      local: dom.window.localStorage,
      live: true,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/events')) {
          return Promise.resolve(new Response(stream, { status: 200 }));
        }
        return fetch(input as never, init);
      }) as typeof fetch,
    });
    const doc = dom.window.document;
    assert.equal(doc.querySelectorAll('.pins-marker').length, 0);

    const sam = await login(h, 'Sam');
    const src = pageDoc(pricingHtml());
    const cap = capture(el(src, '#cta'), root(src), META);
    await h.api.request('POST', '/api/comments', sam, { body: 'New comment', pin: { ...cap, kind: 'element' } });
    push('event: changed\ndata: {}\n\n');

    const deadline = Date.now() + 3000;
    while (doc.querySelectorAll('.pins-marker').length === 0 && Date.now() < deadline) await tick();
    assert.equal(doc.querySelectorAll('.pins-marker').length, 1);
  } finally {
    await h.close();
  }
});

test('the toolbar follows the host theme and later changes', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    const doc = dom.window.document;
    doc.documentElement.dataset.theme = 'dark';
    await mountOn(dom, h.base);
    const toolbar = doc.getElementById('pins-root')!;
    assert.ok(toolbar.classList.contains('pins-theme-dark'));

    doc.documentElement.dataset.theme = 'light';
    await tick();
    assert.ok(!toolbar.classList.contains('pins-theme-dark'));
  } finally {
    await h.close();
  }
});

test('an explicit theme choice is kept when the host theme changes', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    const doc = dom.window.document;
    await mountOn(dom, h.base);
    const toolbar = doc.getElementById('pins-root')!;
    assert.ok(!toolbar.classList.contains('pins-theme-dark'));

    toolbar.querySelector<HTMLButtonElement>('[aria-label="Switch to dark mode"]')!.click();
    assert.ok(toolbar.classList.contains('pins-theme-dark'));
    doc.documentElement.dataset.theme = 'dark';
    await tick();
    assert.ok(toolbar.classList.contains('pins-theme-dark'));
    doc.documentElement.dataset.theme = 'light';
    await tick();
    assert.ok(toolbar.classList.contains('pins-theme-dark'));
  } finally {
    await h.close();
  }
});

test('the list icon toggles the review panel open and closed', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    const listButton = doc.querySelector<HTMLButtonElement>('[aria-label="Open review pins"]')!;
    const panel = doc.querySelector<HTMLElement>('#pins-root .pins-panel')!;
    listButton.click();
    assert.ok(!panel.hidden);
    assert.ok(panel.classList.contains('pins-list-panel'));
    listButton.click();
    assert.ok(panel.hidden);
  } finally {
    await h.close();
  }
});

test('deleted pins are hidden from the list unless the deleted filter is chosen', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const src = pageDoc(pricingHtml());
    const cap = capture(el(src, '#cta'), root(src), META);
    const gone = await h.api.request<{ pinId: string }>('POST', '/api/comments', sam, { body: 'drop', pin: { ...cap, kind: 'element' } });
    await h.api.request('POST', '/api/comments', sam, { body: 'keep', pin: { ...cap, kind: 'element' } });
    await h.api.request('PATCH', `/api/pins/${gone!.pinId}`, sam, { status: 'deleted' });

    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>('[aria-label="Open review pins"]')!.click();
    const rows = () => doc.querySelectorAll('#pins-root .pins-row');
    assert.equal(rows().length, 1);
    assert.equal(doc.querySelector('[data-list-control="status"]'), null);
    doc.querySelector<HTMLButtonElement>('[aria-label="Filter issues"]')!.click();
    const select = doc.querySelector<HTMLSelectElement>('[data-filter-control="status"]')!;
    select.value = 'deleted';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    doc.querySelector<HTMLButtonElement>('.pins-btn.primary')!.click();
    assert.equal(rows().length, 1);
    assert.ok(rows()[0].querySelector('.pins-pill.deleted'));
  } finally {
    await h.close();
  }
});

test('the detail screen can delete a pin and offer to restore it', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const src = pageDoc(pricingHtml());
    const cap = capture(el(src, '#cta'), root(src), META);
    await h.api.request('POST', '/api/comments', sam, { body: 'delete me', pin: { ...cap, kind: 'element' } });

    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>('[aria-label="Open review pins"]')!.click();
    doc.querySelector<HTMLButtonElement>('.pins-row .pins-link')!.click();
    const actions = () => [...doc.querySelectorAll<HTMLButtonElement>('.pins-detail-actions .pins-btn')].map(button => button.textContent);
    assert.ok(actions().includes('Delete pin'));
    [...doc.querySelectorAll<HTMLButtonElement>('.pins-detail-actions .pins-btn')]
      .find(button => button.textContent === 'Delete pin')!.click();
    await tick();
    const nameInput = doc.querySelector<HTMLInputElement>('#pins-root input[placeholder="Your name"]');
    if (nameInput) {
      nameInput.value = 'Sam';
      doc.querySelector<HTMLButtonElement>('#pins-root .pins-btn.primary')!.click();
    }
    const deadline = Date.now() + 3000;
    while (!actions().includes('Restore pin') && Date.now() < deadline) await tick();
    assert.ok(actions().includes('Restore pin'));
    assert.ok(!actions().includes('Delete pin'));
  } finally {
    await h.close();
  }
});

test('search matches pin text, routes and comment bodies', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const src = pageDoc(pricingHtml());
    const cap = capture(el(src, '#cta'), root(src), META);
    const first = await h.api.request<{ pinId: string }>('POST', '/api/comments', sam, {
      body: 'needle in a comment', pin: { ...cap, kind: 'element' },
    });
    await h.api.request('POST', '/api/comments', sam, { body: 'unrelated', pin: { ...cap, kind: 'element' } });

    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>('[aria-label="Open review pins"]')!.click();
    const rows = () => doc.querySelectorAll('#pins-root .pins-row');
    assert.equal(rows().length, 2);

    const search = doc.querySelector<HTMLInputElement>('[data-list-control="search"]')!;
    search.value = 'needle';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].getAttribute('data-pin-id'), first!.pinId);
  } finally {
    await h.close();
  }
});

test('the filter modal applies author, current page and updated date filters', async () => {
  const h = await harness();
  try {
    const sam = await login(h, 'Sam');
    const other = await login(h, 'Other');
    const src = pageDoc(pricingHtml());
    const cap = capture(el(src, '#cta'), root(src), META);
    const mine = await h.api.request<{ pinId: string }>('POST', '/api/comments', sam, {
      body: 'mine', pin: { ...cap, kind: 'element' },
    });
    await h.api.request('POST', '/api/comments', other, { body: 'theirs', pin: { ...cap, kind: 'element' } });
    const elsewhere = capture(el(src, '#cta'), root(src), { route: '/other', viewport: META.viewport });
    await h.api.request('POST', '/api/comments', sam, { body: 'elsewhere', pin: { ...elsewhere, kind: 'screen' } });

    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>('[aria-label="Open review pins"]')!.click();
    const rows = () => doc.querySelectorAll('#pins-root .pins-row');
    const openFilters = (): void => doc.querySelector<HTMLButtonElement>('[aria-label="Filter issues"]')!.click();
    const apply = (): void => doc.querySelector<HTMLButtonElement>('.pins-btn.primary')!.click();
    assert.equal(rows().length, 3);

    openFilters();
    assert.ok(doc.querySelector('[data-filter-control="status"]'));
    assert.ok(doc.querySelector('[data-filter-control="attention"]'));
    assert.ok(doc.querySelector('[data-filter-control="sort"]'));
    const author = doc.querySelector<HTMLInputElement>('[data-filter-author="1"]')!;
    author.checked = true;
    author.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    apply();
    assert.equal(rows().length, 2);

    openFilters();
    const current = doc.querySelector<HTMLInputElement>('[data-filter-current]')!;
    current.checked = true;
    current.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    apply();
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].getAttribute('data-pin-id'), mine!.pinId);

    openFilters();
    const from = doc.querySelector<HTMLInputElement>('[data-filter-date="from"]')!;
    from.value = '2099-01-01';
    from.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    apply();
    assert.equal(rows().length, 0);
  } finally {
    await h.close();
  }
});

test('the toolbar uses the system dark preference when the host has no theme', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), `#toolbar=${h.token}`);
    Object.defineProperty(dom.window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('prefers-color-scheme: dark'),
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    await mountOn(dom, h.base);
    assert.ok(dom.window.document.getElementById('pins-root')!.classList.contains('pins-theme-dark'));
  } finally {
    await h.close();
  }
});

test('stored toolbar:true from another tab is ignored without a token or explicit toolbar param', async () => {
  const server = 'http://localhost:8787';
  const dom = page(pricingHtml(), '');
  dom.window.localStorage.setItem(`pins:toolbar:${server}`, 'true');

  await mountOn(dom, server);
  const doc = dom.window.document;
  assert.equal(doc.getElementById('pins-token-gate'), null);
  assert.equal(doc.getElementById('pins-root'), null);
  assert.equal(dom.window.location.search, '');

  // Pressing the shortcut in this tab still opens the token gate on demand.
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    altKey: true, shiftKey: true, code: 'KeyP', bubbles: true,
  }));
  await tick();
  assert.ok(doc.getElementById('pins-token-gate'));
  assert.equal(dom.window.location.search, '?toolbar=true');
});

test('the token gate hides on shortcut and can be dismissed via button, Escape, or backdrop', async () => {
  const server = 'http://localhost:8787';
  const dom = page(pricingHtml(), '');
  await mountOn(dom, server);
  const doc = dom.window.document;
  const pressShortcut = () => doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    altKey: true, shiftKey: true, code: 'KeyP', bubbles: true,
  }));

  // Open via shortcut, then toggle hidden via shortcut and ensure CSS hides [hidden].
  pressShortcut();
  await tick();
  const gate = doc.getElementById('pins-token-gate')!;
  assert.ok(gate);
  assert.match(doc.getElementById('pins-token-style')?.textContent ?? '', /#pins-token-gate\[hidden\]\s*\{\s*display:\s*none;\s*\}/);

  pressShortcut();
  assert.equal(gate.hidden, true);
  assert.equal(dom.window.localStorage.getItem(`pins:toolbar:${server}`), 'false');
  assert.equal(dom.window.location.search, '');

  pressShortcut();
  assert.equal(gate.hidden, false);
  assert.equal(dom.window.location.search, '?toolbar=true');

  // Dismiss via Cancel button.
  gate.querySelector<HTMLButtonElement>('.pins-token-cancel')!.click();
  assert.equal(doc.getElementById('pins-token-gate'), null);
  assert.equal(dom.window.localStorage.getItem(`pins:toolbar:${server}`), 'false');
  assert.equal(dom.window.location.search, '');

  // Re-open via shortcut and dismiss via Escape.
  pressShortcut();
  await tick();
  assert.ok(doc.getElementById('pins-token-gate'));
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(doc.getElementById('pins-token-gate'), null);

  // Re-open via shortcut and dismiss via backdrop click.
  pressShortcut();
  await tick();
  const gateAgain = doc.getElementById('pins-token-gate')!;
  gateAgain.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(doc.getElementById('pins-token-gate'), null);
});

test('a fresh token in the hash replaces an existing token gate', async () => {
  const h = await harness();
  try {
    const dom = page(pricingHtml(), '?toolbar=true');
    await mountOn(dom, h.base);
    const doc = dom.window.document;
    assert.ok(doc.getElementById('pins-token-gate'));

    dom.window.location.hash = `#toolbar=${h.token}`;
    await mountOn(dom, h.base);
    assert.equal(doc.getElementById('pins-token-gate'), null);
    assert.ok(doc.getElementById('pins-root'));
  } finally {
    await h.close();
  }
});
