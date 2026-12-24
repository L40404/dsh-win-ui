import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const tools = new Map();
const disposers = [];
apply({
  tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name); } },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
}, {});
const signal = new AbortController().signal;

// First call includes engine startup (powerShell + Add-Type compile once).
let t = performance.now();
await tools.get('win_windows').execute({}, { signal });
console.log('first win_windows (incl. engine start):', Math.round(performance.now() - t), 'ms');

const times = [];
for (let i = 0; i < 20; i++) {
  const a = performance.now();
  await tools.get('win_windows').execute({}, { signal });
  times.push(performance.now() - a);
}
times.sort((a, b) => a - b);
console.log('warm win_windows x20: avg', Math.round(times.reduce((a, b) => a + b, 0) / times.length), 'ms, median', Math.round(times[10]), 'ms, min', Math.round(times[0]), 'ms');

const w = await tools.get('win_windows').execute({}, { signal });
const qq = w.windows.find((x) => x.processName === 'QQ' && x.title === 'QQ');
if (qq) {
  const tt = [];
  for (let i = 0; i < 10; i++) {
    const a = performance.now();
    const r = await tools.get('win_uia_tree').execute({ hwnd: qq.hwnd, controlType: 'Button', maxElements: 5 }, { signal });
    tt.push(performance.now() - a);
    if (i === 0) console.log('tree (controlType=Button) matched', r.matched, 'scanned', r.scanned);
  }
  console.log('warm win_uia_tree(Button) x10: avg', Math.round(tt.reduce((a, b) => a + b, 0) / tt.length), 'ms, min', Math.round(Math.min(...tt)), 'ms');
}

// Cost of the old one-shot model (fresh powershell + Add-Type per call) for comparison.
const eng = new URL('../scripts/win-ui.ps1', import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'winui-bench-'));
const af = join(dir, 'a.json');
const rf = join(dir, 'r.json');
writeFileSync(af, JSON.stringify({ action: 'windows' }), 'utf8');
try {
  const s = performance.now();
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', decodeURIComponent(eng.pathname).replace(/^\/([A-Za-z]:)/, '$1'), '-ArgsFile', af, '-ResultFile', rf], { windowsHide: true });
  console.log('one-shot mode (fresh process, Add-Type each call):', Math.round(performance.now() - s), 'ms; exit', r.status);
} finally { rmSync(dir, { recursive: true, force: true }); }

for (const d of disposers.reverse()) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } }
process.exit(0);
