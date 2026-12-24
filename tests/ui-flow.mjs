import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { apply } from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture.ps1');

const tools = new Map();
const disposers = [];
apply({
  tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name); } },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
}, {});
const signal = new AbortController().signal;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS', name, detail); } else { fail++; console.log('FAIL', name, detail); }
}

const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixture], { stdio: 'ignore' });

try {
  let win = null;
  for (let i = 0; i < 40 && !win; i++) {
    await sleep(500);
    const list = await tools.get('win_windows').execute({ filter: 'WinUI Fixture' }, { signal });
    win = list.windows.find((w) => w.title === 'DSH WinUI Fixture');
  }
  if (!win) throw new Error('fixture window did not appear');
  check('window listed', true, `hwnd=${win.hwnd} ${win.width}x${win.height}`);
  const hwnd = win.hwnd;

  const sel = { hwnd, classNameContains: 'WindowsForms10.EDIT', nth: 0 };
  const t1 = await tools.get('win_uia_tree').execute({ hwnd, classNameContains: 'WindowsForms10', maxElements: 10 }, { signal });
  console.log(tools.get('win_uia_tree').output.render({}, t1)[0].text);
  check('tree finds controls', t1.elements.some((e) => e.className.includes('WindowsForms10.EDIT')), `matched=${t1.matched}`);

  const s1 = await tools.get('win_set_text').execute({ ...sel, text: '你好 WinUI 123' }, { signal });
  console.log(tools.get('win_set_text').output.render({}, s1)[0].text);
  check('set text via WM_SETTEXT', s1.text === '你好 WinUI 123', `method=${s1.method}`);

  const g1 = await tools.get('win_get_text').execute(sel, { signal });
  check('get text roundtrip', g1.text === '你好 WinUI 123', `method=${g1.method} text=${JSON.stringify(g1.text)}`);

  const c1 = await tools.get('win_click').execute({ hwnd, name: '提交测试' }, { signal });
  console.log(tools.get('win_click').output.render({}, c1)[0].text);
  await sleep(500);
  const t2b = await tools.get('win_uia_tree').execute({ hwnd, nameContains: 'clicked', maxElements: 5 }, { signal });
  check('click changed label', t2b.matched >= 1, `matched=${t2b.matched}`);

  const c2 = await tools.get('win_click').execute({ ...sel }, { signal });
  check('click edit focus', c2.clicks === 1, `(${c2.x},${c2.y})`);
  await sleep(300);

  await tools.get('win_keys').execute({ hwnd, keys: ['End', 'Backspace', 'Backspace'] }, { signal });
  await sleep(500);
  const g2 = await tools.get('win_get_text').execute(sel, { signal });
  check('keys End+Backspace x2 removed tail', g2.text === '你好 WinUI 1', `text=${JSON.stringify(g2.text)}`);

  const tt = await tools.get('win_type_text').execute({ hwnd, text: '粘贴abc 你好' }, { signal });
  console.log('type_text:', tt);
  await sleep(700);
  const g3 = await tools.get('win_get_text').execute(sel, { signal });
  check('type_text via clipboard paste', g3.text === '你好 WinUI 1粘贴abc 你好', `text=${JSON.stringify(g3.text)}`);

  const w1 = await tools.get('win_window').execute({ hwnd, op: 'minimize' }, { signal });
  await sleep(500);
  check('minimize', w1.state === 'Minimized' || w1.state === '', `state=${w1.state}`);
  const w2 = await tools.get('win_window').execute({ hwnd, op: 'activate' }, { signal });
  check('activate from minimized', w2.state === 'Normal' || w2.state === 'Maximized', `state=${w2.state}`);

  const w3 = await tools.get('win_window').execute({ hwnd, op: 'close' }, { signal });
  let remaining = 1;
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    const after = await tools.get('win_windows').execute({ filter: 'WinUI Fixture' }, { signal });
    remaining = after.windows.length;
    if (remaining === 0) break;
  }
  check('close window', remaining === 0, `remaining=${remaining}`);
} catch (e) {
  fail++;
  console.log('ERROR', e);
} finally {
  try { proc.kill(); } catch {}
  for (const d of disposers.reverse()) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } }
  await sleep(300);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
