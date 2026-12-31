import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { adviceFor, deadPointers, lookThrough, needsWarwick, sentencesOf } from './needs-warwick.mjs';

const lines = (text, more) => needsWarwick(text, more).map(x => x.line);

test('a line that says something needs Warwick is listed when nothing beside it says where that came from', () => {
  for (const s of ["Changing that pointer needs Warwick's yes.", 'A go to plant or dig needs Warwick’s own word.', "Don't start until his say-so.", 'It waits on Warwick\'s approval, which opens the gate', 'Nobody plants without Warwick\'s go-ahead.', 'Only after Warwick\'s OK.', "The shed awaits Warwick's words"])
    assert.deepEqual(lines(s), [1], s);
  for (const s of ['Warwick likes the pond.', "Marley passes on Warwick's word.", 'Ask Marley before you dig.', "Until spring the gate stays shut and everybody who works in the garden may use the shed. Warwick's yes is on the card."])
    assert.deepEqual(lines(s), [], s);
});

test('a source counts in the same sentence or the one before, and never from elsewhere in a long line', () => {
  const need = "Start nothing on it without Warwick's word.", notes = new Set(['2026-12-20-dig-pond']);
  for (const before of ['The pond is on hold (Warwick, 23 Dec 2026: "Hold on that").', 'See 2026-12-20-dig-pond.', 'The house rules say so.', 'Limits covers it.']) assert.deepEqual(lines(`${before} ${need}`, { notes }), [], before);
  // Warwick's name, the date and the words have to stand together. A date or a quotation about something else is no source.
  for (const before of ['Warwick, 23 Dec 2026: "Hold on that". The frogs came back.', 'On 23 Dec 2026 the frogs came back.', 'Fern said "hold on that" on 23 Dec 2026.', 'See 2026-12-20-dig-lake.']) assert.deepEqual(lines(`${before} ${need}`, { notes }), [1], before);
  assert.deepEqual(lines(`${need}\nWarwick, 23 Dec 2026: "Hold on that".`), [1], 'nor the line after');
  assert.deepEqual(sentencesOf('Warwick, 23 Dec: "No. Stop; wait." Then go; and see a.md now.'), ['Warwick, 23 Dec: "No. Stop; wait." Then go;', 'and see a.md now.']);
});

test("what Limits keeps for Warwick, the Limits themselves, code and lines that say nothing is waiting aren't listed", () => {
  for (const s of ["Spending needs Warwick's yes.", "Deleting a bed needs Warwick's own word.", "Real mail waits for Warwick's yes.", "Nothing here waits on Warwick's yes.", "It doesn't need Warwick's yes."]) assert.deepEqual(lines(s), [], s);
  const page = "# Rules\nPlanting needs Warwick's yes.\n## Limits\nDigging needs Warwick's yes.\n## After\nSowing needs Warwick's yes.\n```\nIt needs Warwick's yes.\n```";
  assert.deepEqual(lines(page, { skipLimits: true }), [2, 6]); assert.deepEqual(lines(page), [2, 4, 6]);
});

test('buying, paying and renting are spending, and paying attention is not', () => {
  for (const s of ["No pay-per-use model, no rented computer and nothing bought without Warwick's own yes.", "Buying seed needs Warwick's yes.", "A paid gardener needs Warwick's yes.", "Renting a digger waits for Warwick's yes."]) assert.deepEqual(lines(s), [], s);
  assert.deepEqual(lines("Pay attention: planting needs Warwick's yes."), [1]);
});

test('a second-hand source counts when it says so, with its date and where the record is', () => {
  const need = "No automatic deploys and no new CI/CD without Warwick's yes";
  for (const s of [`${need} (11 Dec 2026, second-hand: "Warwick's yes via GPT", on the map).`, `Second-hand, 11 Dec 2026, STA-1. ${need}.`, `${need} (second-hand, 2026-12-11, Fern's chat).`]) assert.deepEqual(lines(s), [], s);
  for (const s of [`${need} (second-hand, on the map).`, `${need} (11 Dec 2026, second-hand).`, `${need} (11 Dec 2026, on the map).`, `Second-hand, 11 Dec 2026, STA-1. The frogs came back. ${need}.`]) assert.deepEqual(lines(s), [1], s);
});

test('a line that guards live, money, keys or private data is never one to take out', () => {
  const advice = s => needsWarwick(s).map(adviceFor);
  for (const s of ["No automatic deploys without Warwick's yes.", "Nothing goes on live without Warwick's yes.", "The password list is shut. The shed is too. Opening it needs Warwick's yes."]) assert.deepEqual(advice(s), ['add the best source we have, and mark it second-hand if it is'], s);
  assert.deepEqual(advice("Planting needs Warwick's yes."), ['add the source or take it out']);
});

test("a page whose paths are on another machine has them listed as not checked, never as gone", () => {
  const there = () => false, found = text => deadPointers(text, { there });
  assert.deepEqual(found('# Moss\nPaths below are on the Beast.\n\nYour garden is `C:\\Garden\\moss\\`, then `archive/plan.md`.'), [{ line: 4, path: 'C:\\Garden\\moss\\', elsewhere: 'Beast' }, { line: 4, path: 'archive/plan.md', why: 'is named as retired' }]);
  // Said far down the page, or of something else, it covers nothing.
  for (const top of ['# Moss\nThe pond is on the Beast.', `# Moss${'\n'.repeat(12)}Paths are on the Beast.`]) assert.deepEqual(found(`${top}\nRead C:/Garden/plan.md.`).map(x => x.why), ['is gone'], top);
});

test('a pointer to a file that is gone or named as retired is listed by its name alone', () => {
  const asked = [], there = p => { asked.push(p); return /gone/.test(p) ? false : /unknown/.test(p) ? null : true; };
  const dead = text => deadPointers(text, { there }).map(x => `${x.line} ${x.path} ${x.why}`);
  assert.deepEqual(dead('Read C:/Garden/gone.md first.\nThen `notes/plan.md.bak-20201226`, [the old plan](archive/plan.md) and C:\\Garden\\plan.md.'), ['1 C:/Garden/gone.md is gone', '2 notes/plan.md.bak-20201226 is named as retired', '2 archive/plan.md is named as retired']);
  assert.deepEqual(asked, ['C:/Garden/gone.md', 'notes/plan.md.bak-20201226', 'archive/plan.md', 'C:\\Garden\\plan.md']);
  for (const s of ['Sources: C:/Garden/gone.md', '- **Who, when:** C:/Garden/gone.md', 'https://garden.test/gone.md', 'Yours is C:/Garden/<you>/gone.md', '`copies/gone-*.md`', 'the golden folder', '`unknown/plan.md`', 'C:/Garden/golden/holder.md']) assert.deepEqual(dead(s), [], s);
});

test('every page is looked at where it is kept, a repo on its main branch, and one that cannot be read is named', t => {
  const dir = mkdtempSync(join(tmpdir(), 'needs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, 'vault'), agents = join(dir, 'agents'), put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const bad = "Planting needs Warwick's yes.";
  for (const f of ['Home.md', 'Agents/Fern/contract.md', 'Agents/Veritas/contract.md', 'Skills/dig/SKILL.md', 'Skills/cap-safe-handoff/SKILL.md', 'Skills/constructor/SKILL.md', 'Projects/Staple/Pond/Pond.md', 'Projects/Staple/CAP/CAP.md', 'Projects/Commercial/Commercial.md']) put(join(vault, f), bad);
  put(join(vault, 'Agents/Fern/contract.md.bak-1'), bad); for (const n of ['Fern', 'Veritas', 'Stranger']) put(join(agents, n, 'CLAUDE.md'), bad);
  const calls = [], b64 = s => Buffer.from(s).toString('base64');
  const github = args => { calls.push(args[1]); if (args[1].includes('g/down')) throw new Error('HTTP 404\nmore'); return JSON.stringify(args[1].includes('/trees/') ? { tree: [{ path: 'AGENTS.md' }, { path: 'docs/other.md' }] } : { content: b64(`${bad}\n## Limits\n${bad}`) }); };
  const r = lookThrough({ vault, agents, github, notes: new Set(), repos: { 'g/up': 'Moss', 'g/down': 'Ivy' } }), at = r.needs.map(x => `${x.where.replace(dir.replaceAll('\\', '/'), '')}:${x.line} ${x.owner}`);
  assert.deepEqual(at.sort(), ['/agents/Fern/CLAUDE.md:1 Fern', '/vault/Agents/Fern/contract.md:1 Fern', '/vault/Agents/Veritas/contract.md:1 Veritas', '/vault/Home.md:1 Marley', '/vault/Projects/Staple/Pond/Pond.md:1 Marley', '/vault/Skills/cap-safe-handoff/SKILL.md:1 Travers', '/vault/Skills/constructor/SKILL.md:1 Silas', '/vault/Skills/dig/SKILL.md:1 Silas', 'g/up AGENTS.md:1 Moss']);
  assert.deepEqual([r.unread, r.pages], [[{ where: 'g/down', why: 'HTTP 404' }], 9]);
  put(join(vault, 'Home.md'), 'These paths are on the Beast.\nRead C:/Garden/none/plan.md.');
  const far = lookThrough({ vault, agents, github, notes: new Set(), repos: {} });
  assert.deepEqual([far.dead, far.elsewhere.map(x => [x.line, x.owner, x.path, x.elsewhere])], [[], [[2, 'Marley', 'C:/Garden/none/plan.md', 'Beast']]]);
  assert.ok(calls.every(c => /^repos\/g\/(?:up|down)\/(?:git\/trees\/HEAD\?recursive=1|contents\/AGENTS\.md)$/.test(c)), 'it only reads');
  assert.throws(() => lookThrough({ vault: join(dir, 'none'), agents, github, notes: new Set(), repos: {} }), /no page was found/);
});
