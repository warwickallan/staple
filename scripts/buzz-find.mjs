// GH-24. Read-only: finds a Buzz room by its name, and the messages in it that contain some text. `programme.mjs ready`
// uses it to post in the right room and never twice. Room ids are looked up, never written in this public repo.
//   node scripts/buzz-find.mjs <identity file> <buzz-bell dir> <room name> <since, unix seconds> <text>
// Prints {"channel": "<id>", "messages": ["..."]}. Exits 1, printing no list, if Buzz didn't give its whole answer:
// "I couldn't look" must never read as "nobody has asked yet". Never prints a key.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PAGE = 500, WAIT_MS = Number(process.env.BUZZ_FIND_WAIT_MS || 10000);

// One lookup, complete or an error (buzz-bell's own query() returns what it has when it times out).
function ask(ws, filter) {
  return new Promise((ok, no) => {
    const sub = 'q' + Math.random().toString(36).slice(2, 8), out = [];
    const end = (fn, v) => { clearTimeout(t); ws.off('message', h); fn(v); };
    const h = raw => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m[1] !== sub) return;
      if (m[0] === 'EVENT') out.push(m[2]);
      else if (m[0] === 'EOSE') { try { ws.send(JSON.stringify(['CLOSE', sub])); } catch { /* closing anyway */ } end(ok, out); }
      else if (m[0] === 'CLOSED') end(no, new Error(`Buzz refused the lookup: ${String(m[2] ?? '').slice(0, 120)}`));
    };
    const t = setTimeout(() => end(no, new Error('Buzz did not finish answering')), WAIT_MS);
    ws.on('message', h); ws.send(JSON.stringify(['REQ', sub, filter]));
  });
}
const tag = (e, n) => (e.tags.find(t => t[0] === n) ?? [])[1];

async function find([identity, dir, room, since, text]) {
  if (!identity || !dir || !room || !/^\d+$/.test(since ?? '') || !text) throw new Error('usage: buzz-find.mjs <identity> <buzz-bell dir> <room> <since> <text>');
  const { loadIdentity, connect } = await import(pathToFileURL(join(dir, 'lib.mjs')));
  const ws = await connect(loadIdentity(identity));
  const rooms = (await ask(ws, { kinds: [39000], limit: PAGE })).filter(e => tag(e, 'name') === room);
  if (rooms.length !== 1) throw new Error(`${rooms.length} Buzz rooms are called "${room}"; expected one this identity can see`);
  const channel = tag(rooms[0], 'd'), seen = new Map();
  for (let until; ;) {   // newest first, a page at a time, until a page brings nothing new
    const page = await ask(ws, { kinds: [9], '#h': [channel], since: Number(since), limit: PAGE, ...(until ? { until } : {}) });
    const fresh = page.filter(e => !seen.has(e.id));
    if (!fresh.length) break;
    for (const e of fresh) seen.set(e.id, e);
    until = Math.min(...page.map(e => e.created_at));
  }
  return { channel, messages: [...seen.values()].map(e => String(e.content)).filter(c => c.includes(text)) };
}
find(process.argv.slice(2)).then(r => { process.stdout.write(JSON.stringify(r), () => process.exit(0)); },
  e => { process.stderr.write(`${String(e.message).replace(/nsec1\w+/g, '[key]').slice(0, 300)}\n`, () => process.exit(1)); });
