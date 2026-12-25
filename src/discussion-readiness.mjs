const keys = ['taskId', 'stageIndex', 'guidanceRevision', 'readyForDecision'];
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

/** This protocol is a flat JSON object; decoded duplicate keys are rejected. */
function parseFlatObject(body) {
  if (body.length > 2048) return null;
  let at = 0;
  const whitespace = () => { while (/[\t\r\n ]/.test(body[at] || '') && at < body.length) at++; };
  const stringEnd = () => {
    if (body[at] !== '"') throw new Error('Expected string');
    const start = at++;
    while (at < body.length) {
      const character = body[at++];
      if (character === '\\') { at++; continue; }
      if (character === '"') return JSON.parse(body.slice(start, at));
    }
    throw new Error('Unclosed string');
  };
  try {
    whitespace();
    if (body[at++] !== '{') return null;
    whitespace();
    const value = Object.create(null);
    if (body[at] === '}') return null;
    for (;;) {
      whitespace();
      const key = stringEnd();
      if (!keys.includes(key) || Object.hasOwn(value, key)) return null;
      whitespace();
      if (body[at++] !== ':') return null;
      whitespace();
      if (body[at] === '"') value[key] = stringEnd();
      else {
        const start = at;
        while (at < body.length && body[at] !== ',' && body[at] !== '}') {
          if (body[at] === '{' || body[at] === '[') return null;
          at++;
        }
        value[key] = JSON.parse(body.slice(start, at));
      }
      whitespace();
      if (body[at] === '}') { at++; break; }
      if (body[at++] !== ',') return null;
    }
    whitespace();
    return at === body.length ? value : null;
  } catch { return null; }
}

/** Read only a stage-matched readiness hint; it cannot select a plan or execute. */
export function parseDiscussionReadiness(value, expected = {}) {
  const original = String(value ?? '');
  const marker = /```[ \t]*aichatroom-discussion/gi;
  const blocks = [];
  const parts = [];
  let through = 0, match;
  while ((match = marker.exec(original))) {
    parts.push(original.slice(through, match.index));
    const closing = /^[ \t]*```[ \t]*(?:\r?\n|$)/gm;
    closing.lastIndex = marker.lastIndex;
    const end = closing.exec(original);
    const stop = end ? end.index : original.length;
    const content = original.slice(match.index, stop);
    const header = content.match(/^```aichatroom-discussion[ \t]*\r?\n/);
    blocks.push(header && end ? content.slice(header[0].length) : null);
    through = end ? closing.lastIndex : original.length;
    marker.lastIndex = through;
    if (!end) break;
  }
  parts.push(original.slice(through));
  const text = parts.join('').trim();
  const invalid = { text, readyForDecision: false };
  if (blocks.length !== 1 || blocks[0] === null) return invalid;
  const control = parseFlatObject(blocks[0]);
  if (!control || Object.keys(control).length !== keys.length ||
      typeof control.taskId !== 'string' || !control.taskId || control.taskId.length > 200 ||
      !nonnegativeInteger(control.stageIndex) || !nonnegativeInteger(control.guidanceRevision) ||
      control.readyForDecision !== true ||
      typeof expected?.taskId !== 'string' || !expected.taskId ||
      !nonnegativeInteger(expected.stageIndex) || !nonnegativeInteger(expected.guidanceRevision) ||
      control.taskId !== expected.taskId || control.stageIndex !== expected.stageIndex ||
      control.guidanceRevision !== expected.guidanceRevision) return invalid;
  return { text, readyForDecision: true };
}
