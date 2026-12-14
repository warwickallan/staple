// Test helper: a fetch that routes every call to handler({ method, path, query, body, headers }) -> [status, json] | undefined.
export function mockFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, val]) => [k.toLowerCase(), val]));
    calls.push({ method, path: u.pathname, search: u.search, body, headers });
    const out = await handler({ method, path: u.pathname, query: u.searchParams, body, headers });
    if (!out) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(out[1]), { status: out[0], headers: { 'content-type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}
export const collect = () => { const lines = []; const log = (l) => lines.push(String(l)); log.lines = lines; return log; };
