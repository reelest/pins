import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture, captureLasso } from '../core/capture';
import { findByPin, maxWeight } from '../core/matcher';
import { renderSegment } from '../core/selector';
import { el, META, pageDoc, pricingHtml, root } from './helpers';

test('a target with an id trims down to that id', () => {
  const doc = pageDoc(pricingHtml());
  const cap = capture(el(doc, '#cta'), root(doc), META);
  assert.deepEqual(cap.path, [{ tag: '*', id: 'cta' }]);
});

test('the trimmed path still selects only the target', () => {
  const doc = pageDoc(pricingHtml());
  const cap = capture(el(doc, '#cta'), root(doc), META);
  const hits = doc.querySelectorAll(cap.path.map(renderSegment).join(' '));
  assert.equal(hits.length, 1);
  assert.equal(hits[0], doc.querySelector('#cta'));
});

test('the full capture keeps every ancestor from body down, plus the text', () => {
  const doc = pageDoc(pricingHtml());
  const cap = capture(el(doc, '#cta'), root(doc), META);
  assert.deepEqual(cap.full.path.map(s => s.tag), ['body', 'main', 'div', 'button']);
  assert.equal(cap.full.text, 'Start free trial');
});

test('without an id, the trimmed path keeps at least 8 weight of markers', () => {
  const doc = pageDoc('<body><div><span class="price">9</span></div></body>');
  const cap = capture(el(doc, 'span'), root(doc), META);
  const weight = cap.path.reduce((sum, seg) => sum + maxWeight(seg), 0);
  assert.ok(weight >= 8, `weight was ${weight}`);
  assert.equal(doc.querySelectorAll(cap.path.map(renderSegment).join(' ')).length, 1);
});

test('identical siblings are told apart with :nth-child on the target', () => {
  const doc = pageDoc('<body><main><p class="item">Same</p><p class="item">Same</p></main></body>');
  const second = doc.querySelectorAll('p')[1];
  const cap = capture(second as unknown as ReturnType<typeof el>, root(doc), META);
  assert.equal(cap.path[cap.path.length - 1].pos, 2);
  const m = findByPin(root(doc), cap);
  assert.equal(m.candidates[0].element, second);
});

test('plugin state markers survive trimming and are used for matching', () => {
  const doc = pageDoc('<body><div><span data-pins-state-tab="2" class="a">x</span><span class="a">y</span></div></body>');
  const cap = capture(el(doc, 'span'), root(doc), META);
  assert.equal(cap.path[cap.path.length - 1].state?.tab, '2');
  assert.equal(cap.full.path[cap.full.path.length - 1].state?.tab, '2');
});

test('a lasso keeps only the outermost elements, each captured on its own', () => {
  const doc = pageDoc('<body><main><div class="a"><span>1</span></div><div class="b">2</div></main></body>');
  const rects = new Map<string, { x: number; y: number; w: number; h: number }>([
    ['main', { x: 5, y: 5, w: 300, h: 300 }],
  ]);
  const rectOf = (node: unknown) => rects.get((node as Element).tagName.toLowerCase()) ?? { x: 0, y: 0, w: 1, h: 1 };
  const picked = [el(doc, 'div.a'), el(doc, 'span'), el(doc, 'div.b')];
  const lasso = captureLasso(picked, root(doc), META, { x: 10, y: 10, w: 200, h: 200 }, rectOf as never);
  assert.equal(lasso.items.length, 2);
  assert.deepEqual(lasso.outline, { x: 5, y: 5, w: 200, h: 200 });
});

test('a lasso with nothing picked throws', () => {
  const doc = pageDoc(pricingHtml());
  assert.throws(() => captureLasso([], root(doc), META, { x: 0, y: 0, w: 1, h: 1 }, () => ({ x: 0, y: 0, w: 1, h: 1 })));
});
