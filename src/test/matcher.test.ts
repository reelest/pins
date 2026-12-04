import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture, captureLasso, screenPin } from '../core/capture';
import { checkPin, findByPin, uniqueness } from '../core/matcher';
import type { Pin } from '../core/types';
import { META, el, pageDoc, pricingHtml, root } from './helpers';

test('uniqueness matches the spec table', () => {
  assert.ok(Math.abs(uniqueness(1, 0.4) - 1) < 0.01);
  assert.ok(Math.abs(uniqueness(1, 0.9) - 0.65) < 0.01);
  assert.equal(uniqueness(1, 1), 0);
  assert.ok(Math.abs(uniqueness(0.7, 0.2) - 0.7) < 0.01);
  assert.equal(uniqueness(0, 0), 0);
});

test('an unchanged page matches its own pin with no rival', () => {
  const doc = pageDoc(pricingHtml());
  const pin = capture(el(doc, '#cta'), root(doc), META);
  const m = findByPin(root(pageDoc(pricingHtml())), pin);
  assert.ok(m.B > 0.999, `B was ${m.B}`);
  assert.equal(m.stale, false);
  assert.equal(m.candidates[0].element.tagName, 'BUTTON');
});

test('a pin on one of two identical cards is stale on the unchanged page', () => {
  const html = '<body><main><article class="card"><button>Choose</button></article>' +
    '<article class="card"><button>Choose</button></article></main></body>';
  const doc = pageDoc(html);
  const pin = capture(doc.querySelector('button') as unknown as ReturnType<typeof el>, root(doc), META);
  const result = findByPin(root(pageDoc(html)), pin);
  assert.equal(result.stale, true);
  assert.ok(result.B >= 0.8, `B was ${result.B}`);
  assert.ok(result.S < 0.5, `S was ${result.S}`);
});

test('a target moved into a new wrapper still matches', () => {
  const doc = pageDoc(pricingHtml());
  const pin = capture(el(doc, '#cta'), root(doc), META);
  const m = findByPin(root(pageDoc(pricingHtml({ wrapCta: true }))), pin);
  assert.equal(m.stale, false);
  assert.ok(m.B > 0.9, `B was ${m.B}`);
  assert.equal(m.candidates[0].element.tagName, 'BUTTON');
});

test('a text edit alone does not make the pin stale', () => {
  const doc = pageDoc(pricingHtml());
  const pin = capture(el(doc, '#cta'), root(doc), META);
  const m = findByPin(root(pageDoc(pricingHtml({ ctaText: 'Start now' }))), pin);
  assert.equal(m.stale, false);
  assert.ok(m.B > 0.8 && m.B < 1, `B was ${m.B}`);
});

test('a class change alone does not make the pin stale', () => {
  const doc = pageDoc(pricingHtml());
  const pin = capture(el(doc, '#cta'), root(doc), META);
  const m = findByPin(root(pageDoc(pricingHtml({ ctaClass: 'btn btn-red' }))), pin);
  assert.equal(m.stale, false);
});

test('a removed target is stale with no candidates', () => {
  const doc = pageDoc(pricingHtml());
  const pin = capture(el(doc, '#cta'), root(doc), META);
  const m = findByPin(root(pageDoc(pricingHtml({ noCta: true }))), pin);
  assert.equal(m.B, 0);
  assert.equal(m.S, 0);
  assert.equal(m.stale, true);
  assert.equal(m.candidates.length, 0);
});

test('a screen pin is never stale', () => {
  const pin = { ...screenPin(META), id: 'pin_s', status: 'open', comments: [], created: '', updatedAt: '' } as Pin;
  assert.equal(checkPin(root(pageDoc(pricingHtml({ noCta: true }))), pin).stale, false);
});

test('a lasso pin is stale when one of its elements is gone', () => {
  const html = '<body><main><p class="a">One</p><p class="b">Two</p></main></body>';
  const doc = pageDoc(html);
  const rect = () => ({ x: 0, y: 0, w: 1, h: 1 });
  const lasso = captureLasso([el(doc, 'p.a'), el(doc, 'p.b')], root(doc), META, { x: 0, y: 0, w: 10, h: 10 }, rect);
  const pin = { ...screenPin(META), kind: 'lasso', lasso, id: 'pin_l', status: 'open', comments: [], created: '', updatedAt: '' } as Pin;

  assert.equal(checkPin(root(pageDoc(html)), pin).stale, false);
  const withoutB = pageDoc('<body><main><p class="a">One</p></main></body>');
  const res = checkPin(root(withoutB), pin);
  assert.equal(res.stale, true);
  assert.equal(res.parts?.length, 2);
});
