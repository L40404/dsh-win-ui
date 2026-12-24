import { apply, inject, name } from '../index.js';

const tools = new Map();
const disposers = [];
const ctx = {
  tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name); } },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
};
apply(ctx, {});

console.log('plugin:', name, '| inject:', inject.join(','));
console.log('tools:', [...tools.keys()].join(', '));

const signal = new AbortController().signal;

// 1) read-only: list windows through the full JS path
const windows = await tools.get('win_windows').execute({}, { signal });
console.log('windows:', windows.count);
for (const w of windows.windows.slice(0, 5)) console.log('  ', w.hwnd, w.processName, JSON.stringify(w.title));

// 2) read-only: tree through the full JS path, on the QQ main window if present
const qq = windows.windows.find((w) => w.processName === 'QQ' && w.title === 'QQ');
if (qq) {
  const tree = await tools.get('win_uia_tree').execute({ hwnd: qq.hwnd, controlType: 'Button', maxElements: 3 }, { signal });
  console.log('tree:', tree.matched, 'buttons; title=', tree.title);
  console.log(tools.get('win_uia_tree').output.render({}, tree)[0].text);
}

// 3) argument validation
try {
  await tools.get('win_windows').execute({ bogus: 1 }, { signal });
  console.log('ERROR: unknown argument was accepted');
} catch (e) {
  console.log('validation ok:', e.message);
}
for (const [tool, args] of [
  ['win_set_text', { text: 'x' }],
  ['win_get_text', { hwnd: 1, nth: 0 }],
  ['win_click', { hwnd: 1, nth: 0 }],
]) {
  try {
    await tools.get(tool).execute(args, { signal });
    console.log('ERROR: locator-less call accepted by', tool);
  } catch (e) {
    console.log('locator validation ok:', tool, '-', e.message.slice(0, 70));
  }
}

// 4) check every tool has the required definition surface
let bad = 0;
for (const [n, t] of tools) {
  if (typeof t.description !== 'string' || !t.description) { console.log('missing description', n); bad++; }
  if (!t.parameters || t.parameters.type !== 'object') { console.log('bad parameters', n); bad++; }
  if (!t.output || typeof t.output.render !== 'function' || !t.output.schema) { console.log('bad output', n); bad++; }
  if (typeof t.execute !== 'function') { console.log('missing execute', n); bad++; }
}
console.log('surface check bad=', bad);

// dispose so the persistent engine child is killed and Node can exit
for (const d of disposers.reverse()) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } }
process.exit(0);
