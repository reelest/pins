import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeRoute, routeKey, routeScore } from '../core/route';

test('integers and GUIDs in a route become wildcards', () => {
  assert.equal(routeKey('/users/42/orders'), '/users/*/orders');
  assert.equal(routeKey('/a/1b2c'), '/a/1b2c');
  assert.equal(routeKey('/x/3f2504e0-4f89-11d3-9a0c-0305e82c3301'), '/x/*');
});

test('route scores rank exact above wildcard above none', () => {
  assert.equal(routeScore('/users/42', '/users/42'), 2);
  assert.equal(routeScore('/users/42', '/users/7'), 1);
  assert.equal(routeScore('/users/42', '/about'), 0);
});

test('the toolbar token never reaches a stored route', () => {
  assert.equal(normalizeRoute('http://x.test/pricing?toolbar=abc&tab=2'), '/pricing?tab=2');
  assert.equal(normalizeRoute('http://x.test/pricing?toolbar=abc'), '/pricing');
});
