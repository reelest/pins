const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Integers and GUIDs become wildcards: /users/42/orders -> /users/*\/orders */
export function routeKey(route: string): string {
  return route.split('/').map(s => (/^\d+$/.test(s) || GUID.test(s) ? '*' : s)).join('/');
}

/** 2 for an exact match, 1 for a wildcard match, 0 otherwise. Used for ranking only. */
export function routeScore(pinRoute: string, route: string): number {
  if (pinRoute === route) return 2;
  return routeKey(pinRoute) === routeKey(route) ? 1 : 0;
}

/** Removes the toolbar token before a route is stored. */
export function normalizeRoute(href: string): string {
  const url = new URL(href, 'http://local');
  url.searchParams.delete('toolbar');
  const query = url.searchParams.toString();
  return url.pathname + (query ? `?${query}` : '');
}
