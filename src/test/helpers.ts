import { JSDOM } from 'jsdom';
import type { DomLike, QueryRoot } from '../core/dom';

export const META = { route: '/pricing', viewport: { w: 1280, h: 800 } };

export function pricingHtml(o: { wrapCta?: boolean; ctaText?: string; ctaClass?: string; noCta?: boolean } = {}): string {
  const cta = o.noCta
    ? ''
    : `<button id="cta" class="${o.ctaClass ?? 'btn btn-blue'}">${o.ctaText ?? 'Start free trial'}</button>`;
  const hero = `<h1>Pricing</h1>${o.wrapCta && !o.noCta ? `<div class="wrapper">${cta}</div>` : cta}`;
  return `<!doctype html><html><body><main class="container"><div class="hero">${hero}</div>` +
    `<section class="plans"><div class="card">Starter</div></section></main></body></html>`;
}

export function pageDoc(html: string, url = 'http://localhost/pricing'): Document {
  return new JSDOM(html, { url }).window.document;
}

export const root = (doc: Document): QueryRoot => doc as unknown as QueryRoot;

export function el(doc: Document, sel: string): DomLike {
  const hit = doc.querySelector(sel);
  if (!hit) throw new Error(`no element ${sel}`);
  return hit as unknown as DomLike;
}
