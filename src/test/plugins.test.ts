import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture } from '../core/capture';
import { clearPlugins, registerPlugin, runCaptureHooks, runRestoreHooks, stateMarkers } from '../core/plugins';
import { el, META, pageDoc, pricingHtml, root } from './helpers';

test('a capture hook writes state markers that get captured with the pin', async () => {
  clearPlugins();
  registerPlugin({
    name: 'tabs',
    onBeforeCaptureState(ctx) {
      (ctx.element as Element).setAttribute('data-pins-state-tab', '2');
      ctx.data.tab = 2;
    },
  });
  const doc = pageDoc(pricingHtml());
  const target = el(doc, '#cta');
  const ctx = { type: 'click' as const, element: doc.querySelector('#cta'), route: META.route, viewport: META.viewport, data: {} as Record<string, unknown> };
  await runCaptureHooks(ctx);
  const cap = capture(target, root(doc), META);

  assert.equal(ctx.data.tab, 2);
  assert.deepEqual(stateMarkers({ full: cap.full }), { tab: '2' });
  clearPlugins();
});

test('restore hooks receive the saved type, data and markers', async () => {
  clearPlugins();
  let seen: unknown;
  registerPlugin({ name: 'probe', onBeforeRestoreState(ctx) { seen = ctx; } });
  await runRestoreHooks({ type: 'click', data: { tab: 2 }, markers: { tab: '2' } });
  assert.deepEqual(seen, { type: 'click', data: { tab: 2 }, markers: { tab: '2' } });
  clearPlugins();
});
