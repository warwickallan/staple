// GH-568: one list of headings that start a finish line. The brief, prove, finish, the board check
// and programme.mjs's point count all read from here, so a card headed "Finished when" or "Done means"
// is checked like one headed "Done when".
export const FINISH_HEADINGS = Object.freeze([
  'Done when',
  'Finished when',
  'Done means',
  'Acceptance criteria',
  'Acceptance',
  'Finish line',
]);

const escape = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Alternation of the finish headings, longest first so "Acceptance criteria" is not cut short. */
export const FINISH_HEADING_ALT = [...FINISH_HEADINGS].sort((a, b) => b.length - a.length).map(escape).join('|');

const TITLE = new RegExp(`^(?:${FINISH_HEADING_ALT})\\b`, 'i');
const PROGRAMME_LINE = new RegExp(`^\\s*(?:#{1,6}\\s+|\\*\\*)\\s*(?:${FINISH_HEADING_ALT})\\b`, 'i');

/** True when a heading's title is a finish line, after the same stripping classifyHeading already does. */
export function isFinishHeadingTitle(title) {
  return TITLE.test(String(title ?? '').replace(/[:*`.]/g, '').trim());
}

/** True when a line is a markdown or bold finish heading, as programme.mjs already looked for "Done when". */
export function isProgrammeFinishHeading(line) {
  return PROGRAMME_LINE.test(String(line ?? ''));
}
