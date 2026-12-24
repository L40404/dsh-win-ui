import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { apply } from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixture.ps1');
const signal = new AbortController().signal;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS', name, detail); } else { fail++; console.log('FAIL', name, detail); }
}

function makePlugin(config) {
  const tools = new Map();
  const disposers = [];
  apply({
    tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name); } },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
  }, config || {});
  return { tools, dispose() { for (const d of disposers.reverse()) { try { if (typeof d === 'function') d(); } catch {} } } };
}

async function expectCode(name, promise, expected) {
  try { const v = await promise; check(name, false, 'resolved instead of error: ' + JSON.stringify(v).slice(0, 100)); }
  catch (e) { check(name, e.code === expected, `code=${e.code} msg=${String(e.message).slice(0, 70)}`); }
}

function ps(command) {
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
}

const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixture], { stdio: 'ignore' });
let p1, p2;
try {
  p1 = makePlugin({});
  let win = null;
  for (let i = 0; i < 40 && !win; i++) {
    await sleep(500);
    const list = await p1.tools.get('win_windows').execute({ filter: 'WinUI Fixture' }, { signal });
    win = list.windows.find((w) => w.title === 'DSH WinUI Fixture');
  }
  if (!win) throw new Error('fixture window not found');
  const hwnd = win.hwnd;

  await expectCode('NOT_FOUND on missing selector', p1.tools.get('win_get_text').execute({ hwnd, name: '绝对不存在的控件xyz' }, { signal }), 'NOT_FOUND');

  // Focus a button (non-editable), then try to paste -> must refuse.
  await p1.tools.get('win_click').execute({ hwnd, name: '提交测试' }, { signal });
  await sleep(400);
  await expectCode('NOT_EDITABLE_FOCUS when button focused', p1.tools.get('win_type_text').execute({ text: '不应粘贴' }, { signal }), 'NOT_EDITABLE_FOCUS');

  // Focus the WinForms edit (Pane + class ...EDIT), paste must work; clipboard text restored.
  ps("Set-Clipboard -Value 'ORIGINAL-TEXT-123'");
  const sel = { hwnd, classNameContains: 'WindowsForms10.EDIT', nth: 0 };
  await p1.tools.get('win_click').execute({ ...sel }, { signal });
  await sleep(300);
  const tt = await p1.tools.get('win_type_text').execute({ hwnd, text: '你好OK' }, { signal });
  console.log('type_text returned:', tt);
  await sleep(500);
  const g = await p1.tools.get('win_get_text').execute(sel, { signal });
  check('paste worked on editable focus', g.text === '你好OK', JSON.stringify(g.text));
  const clip = ps('Get-Clipboard -Raw');
  check('clipboard text restored', clip === 'ORIGINAL-TEXT-123', JSON.stringify(clip));

  // Non-text clipboard: a copied file (FileDropList). After type_text it must still be the file.
  ps("Set-Clipboard -Path '" + fixture + "'");
  await sleep(300);
  const tt2 = await p1.tools.get('win_type_text').execute({ hwnd, text: '第二次' }, { signal });
  console.log('type_text (file clipboard) returned:', tt2);
  await sleep(500);
  let fdCount = '';
  try { fdCount = ps("[string]@(Get-Clipboard -Format FileDropList).Count"); } catch (e) { fdCount = 'ERR ' + e.message; }
  check('non-text (file drop) clipboard restored', String(fdCount).trim() === '1', 'FileDropList count=' + fdCount);
  ps("Set-Clipboard -Value 'AFTER-TESTS'");

  // Deny-list: second plugin instance with powershell.exe on the deny list; fixture is powershell.exe.
  p2 = makePlugin({ denyProcessNames: ['powershell.exe'] });
  await expectCode('FORBIDDEN_PROCESS on denied target', p2.tools.get('win_window').execute({ hwnd, op: 'activate' }, { signal }), 'FORBIDDEN_PROCESS');
  await expectCode('FORBIDDEN_PROCESS on click', p2.tools.get('win_click').execute({ hwnd, name: '提交测试' }, { signal }), 'FORBIDDEN_PROCESS');
} catch (e) {
  fail++;
  console.log('ERROR', e);
} finally {
  try { proc.kill(); } catch {}
  try { if (p1) p1.dispose(); } catch {}
  try { if (p2) p2.dispose(); } catch {}
  await sleep(300);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
