// R-WS1, R-WS2. Only the query and the result count cross this boundary.
const offering = Object.freeze({ id: 'web-search', kind: 'search', price_in: 0, price_out: 1000,
  default_max_tokens: 1_000_000, routes: Object.freeze(['search']) });
const count = 8;
const plain = (s, max) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';

function rows(results) {
  const out = [];
  for (const item of results) {
    if (typeof item?.url !== 'string' || item.url.length > 2048) continue;
    let link;
    try { link = new URL(item.url); } catch { continue; }
    if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password || link.href.length > 2048) continue;
    out.push({ title: plain(item.title, 256), url: link.href, snippet: plain(item.snippet, 1000) });
    if (out.length === count) break;
  }
  return out;
}

export function createSearch({ key, post = fetch, now = Date.now }) {
  if (!key) return null;
  const starts = [];
  return {
    spec: { offering },
    catalog: { offering: offering.id, price: offering.price_out },
    takes: (p) => p.offering === offering.id && !!p.query.trim(),
    // One shared operator account. Enforce its rolling one-second limit at dispatch.
    place() {
      const at = now();
      while (starts.length && starts[0] <= at - 1000) starts.shift();
      if (starts.length >= 100) return false;
      starts.push(at);
      return true;
    },
    async run(query, signal) {
      const response = await post('https://api.deepseek.com/v1/tools/search', {
        method: 'POST', signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ query: query.trim(), count }),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error('search unavailable');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 1024 * 1024) throw new Error('response too large');
        chunks.push(chunk);
      }
      const { results } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(results)) throw new Error('invalid search response');
      return { billable: results.length > 0, results: rows(results) };
    },
  };
}
