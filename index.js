import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'win-ui.ps1');

export const name = 'win-ui';
export const inject = ['tools'];

const DEFAULTS = Object.freeze({
  powershell: 'powershell.exe',
  windowsTimeoutMs: 20000,
  treeTimeoutMs: 30000,
  clickTimeoutMs: 30000,
  textTimeoutMs: 30000,
  keysTimeoutMs: 30000,
  typeTimeoutMs: 30000,
  windowTimeoutMs: 30000,
  // Never inject input into UAC / security / system processes. Configurable (replaces the list).
  denyProcessNames: ['consent', 'logonui', 'lsass', 'winlogon', 'csrss', 'smss', 'services', 'lsaiso', 'memcompression', 'registry', 'system'],
  // win_type_text refuses Ctrl+V unless the focused control looks like an editable text input.
  requireEditableFocus: true,
});

// ---------------------------------------------------------------------------
// Engine bridge: one persistent Windows PowerShell 5.1 process per plugin
// instance. It loads UIAutomationClient and compiles the P/Invoke helper once,
// then serves newline-delimited JSON requests on stdin/stdout. This removes the
// per-call process spawn + Add-Type compile cost (~0.3-0.6s per call).
// ---------------------------------------------------------------------------

function codedError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function createEngine(settings) {
  let child = null;
  let readyPromise = null;
  let resolveReady = null;
  let rejectReady = null;
  let buffer = '';
  let stderrTail = '';
  let nextId = 1;
  let disposed = false;
  let tail = Promise.resolve();
  const pending = new Map();

  function start() {
    if (child) return;
    buffer = '';
    stderrTail = '';
    const proc = spawn(
      settings.powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ENGINE, '-Server'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child = proc;
    readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

    const readyTimer = setTimeout(() => {
      if (child !== proc) return;
      try { rejectReady(codedError('ENGINE_START_FAILED', 'Windows PowerShell engine did not become ready within 30s')); } catch { /* settled */ }
      try { proc.kill(); } catch { /* ignore */ }
    }, 30000);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/^\uFEFF/, '').trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.ready === true) {
          clearTimeout(readyTimer);
          if (child === proc && resolveReady) resolveReady();
          continue;
        }
        const entry = pending.get(msg && msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        if (msg.ok === true) entry.ok(msg);
        else entry.fail(codedError(msg.code || 'ENGINE_ERROR', msg.error || 'Windows UI action failed'));
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrTail += chunk;
      if (stderrTail.length > 3000) stderrTail = stderrTail.slice(-3000);
    });
    proc.on('error', (error) => {
      if (child !== proc) return;
      try { if (rejectReady) rejectReady(codedError('ENGINE_START_FAILED', error.message)); } catch { /* settled */ }
    });
    proc.on('exit', (code) => {
      if (child !== proc) return;
      child = null;
      readyPromise = null;
      clearTimeout(readyTimer);
      try { if (rejectReady) rejectReady(codedError('ENGINE_EXITED', `Windows PowerShell engine exited before it was ready (code ${code})`)); } catch { /* settled */ }
      const tailNote = stderrTail.trim() ? `: ${stderrTail.trim().slice(-300)}` : '';
      for (const [id, entry] of [...pending]) {
        pending.delete(id);
        entry.fail(codedError('ENGINE_EXITED', `Windows PowerShell engine exited (code ${code})${tailNote}`));
      }
    });
  }

  function ensureReady() {
    if (disposed) return Promise.reject(codedError('ENGINE_DISPOSED', 'The plugin instance has been disposed'));
    if (!child) start();
    return readyPromise;
  }

  async function requestOnce(payload, timeoutMs, signal) {
    if (signal && signal.aborted) throw codedError('ABORTED', 'aborted');
    await ensureReady();
    if (signal && signal.aborted) throw codedError('ABORTED', 'aborted');
    if (!child) throw codedError('ENGINE_EXITED', 'engine is not running');
    const id = nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const settle = (err, msg) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        pending.delete(id);
        if (err) reject(err); else resolve(msg);
      };
      const onAbort = () => {
        try { if (child) child.kill(); } catch { /* ignore */ }
        settle(codedError('ABORTED', 'Windows UI action aborted'));
      };
      timer = setTimeout(() => {
        try { if (child) child.kill(); } catch { /* ignore */ }
        settle(codedError('TIMEOUT', `Windows UI action timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, { ok: (msg) => settle(null, msg), fail: (err) => settle(err) });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (error) {
        settle(codedError('ENGINE_WRITE_FAILED', String(error && error.message || error)));
      }
    });
  }

  function request(action, payload, timeoutMs, signal) {
    const full = {
      action,
      denyProcessNames: settings.denyProcessNames,
      requireEditableFocus: settings.requireEditableFocus !== false,
      ...payload,
    };
    const run = tail.then(() => requestOnce(full, timeoutMs, signal));
    tail = run.then(() => {}, () => {});
    return run;
  }

  function dispose() {
    disposed = true;
    const proc = child;
    child = null;
    readyPromise = null;
    for (const [id, entry] of [...pending]) {
      pending.delete(id);
      entry.fail(codedError('ENGINE_DISPOSED', 'plugin disposed'));
    }
    try { if (proc) proc.kill(); } catch { /* ignore */ }
  }

  return { request, dispose };
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

function asObject(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw codedError('BAD_ARGS', 'arguments must be an object');
  return args;
}
function rejectUnknown(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw codedError('BAD_ARGS', `unexpected argument: ${key}`);
  }
}
function optionalString(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw codedError('BAD_ARGS', `${key} must be a string`);
  return v;
}
function requiredString(args, key) {
  const v = optionalString(args, key);
  if (v === undefined) throw codedError('BAD_ARGS', `missing required argument: ${key}`);
  return v;
}
function optionalInt(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) throw codedError('BAD_ARGS', `${key} must be an integer`);
  return v;
}
function optionalBool(args, key) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw codedError('BAD_ARGS', `${key} must be a boolean`);
  return v;
}

const SELECTOR_KEYS = ['name', 'nameContains', 'classNameContains', 'controlType', 'automationId', 'nth'];
const CRITERIA_KEYS = ['name', 'nameContains', 'classNameContains', 'controlType', 'automationId'];
const SELECTOR_PROPERTIES = {
  hwnd: { type: 'number', description: '窗口句柄（win_windows 返回的 hwnd）。省略时使用当前前台窗口。' },
  name: { type: 'string', description: '控件 Name 完全相等。' },
  nameContains: { type: 'string', description: '控件 Name 包含该文本（忽略大小写）。' },
  classNameContains: { type: 'string', description: '控件 ClassName 包含该文本（忽略大小写）。' },
  controlType: { type: 'string', description: '控件类型名，如 Button、Edit、Text、ListItem、Window。' },
  automationId: { type: 'string', description: 'AutomationId 完全相等。' },
  nth: { type: 'integer', description: '从 0 开始，取第几个匹配控件；默认 0。' },
};
const SELECTOR_ALLOWED = ['hwnd', 'name', 'nameContains', 'classNameContains', 'controlType', 'automationId', 'nth'];

function pickSelector(args) {
  const out = {};
  for (const key of SELECTOR_ALLOWED) {
    if (key === 'hwnd') { const v = optionalInt(args, 'hwnd'); if (v !== undefined) out.hwnd = v; continue; }
    if (key === 'nth') { const v = optionalInt(args, 'nth'); if (v !== undefined) out.nth = v; continue; }
    const v = optionalString(args, key);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output normalizers
// ---------------------------------------------------------------------------

function normElements(list) {
  return (Array.isArray(list) ? list : []).map((e) => ({
    controlType: String(e.controlType ?? ''),
    name: String(e.name ?? ''),
    className: String(e.className ?? ''),
    automationId: String(e.automationId ?? ''),
    x: Number(e.x ?? 0),
    y: Number(e.y ?? 0),
    width: Number(e.width ?? 0),
    height: Number(e.height ?? 0),
    offscreen: Boolean(e.offscreen),
    enabled: e.enabled !== false,
  }));
}

const ELEMENT_SCHEMA = {
  type: 'object',
  properties: {
    controlType: { type: 'string' },
    name: { type: 'string' },
    className: { type: 'string' },
    automationId: { type: 'string' },
    x: { type: 'integer' },
    y: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    offscreen: { type: 'boolean' },
    enabled: { type: 'boolean' },
  },
  required: ['controlType', 'name', 'x', 'y', 'width', 'height'],
};

function shortText(s, max) {
  const str = String(s ?? '');
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function elementLine(e) {
  let line = `[${e.controlType}] ${JSON.stringify(shortText(e.name, 140))}`;
  if (e.className) line += `  class=${e.className}`;
  if (e.automationId) line += `  id=${e.automationId}`;
  line += `  rect=${e.x},${e.y} ${e.width}x${e.height}`;
  if (e.offscreen) line += '  (offscreen)';
  if (e.enabled === false) line += '  (disabled)';
  return line;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS };
  if (config && typeof config.powershell === 'string' && config.powershell.trim()) settings.powershell = config.powershell.trim();
  for (const key of Object.keys(DEFAULTS)) {
    if (key === 'powershell') continue;
    if (config && typeof config[key] === 'number' && Number.isFinite(config[key]) && config[key] > 0) settings[key] = config[key];
  }
  if (config && Array.isArray(config.denyProcessNames)) settings.denyProcessNames = config.denyProcessNames.map((x) => String(x));
  if (config && typeof config.requireEditableFocus === 'boolean') settings.requireEditableFocus = config.requireEditableFocus;

  // One persistent engine per plugin instance; disposed with the plugin.
  const engine = createEngine(settings);
  ctx.effect(() => () => engine.dispose());
  const callEngine = async (action, payload, timeoutMs, signal) => {
    const raw = await engine.request(action, payload, timeoutMs, signal);
    if (!raw || raw.ok !== true) throw codedError(raw && raw.code ? raw.code : 'ENGINE_ERROR', raw && raw.error ? raw.error : 'Windows UI action failed');
    return raw;
  };

  // ---- win_windows --------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_windows',
    description: '列出 Windows 桌面的顶层窗口（句柄 hwnd、标题、进程、位置大小、是否前台）。只读。用它找到要操作的窗口句柄，再交给其他 win_* 工具。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: '只保留标题或进程名包含该文本（忽略大小写）的窗口。' },
        all: { type: 'boolean', description: '为 true 时也包含无标题窗口（默认 false，只列有标题的）。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          windows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                hwnd: { type: 'number' }, title: { type: 'string' }, className: { type: 'string' },
                pid: { type: 'integer' }, processName: { type: 'string' },
                x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' },
                state: { type: 'string' }, foreground: { type: 'boolean' },
              },
              required: ['hwnd', 'title', 'processName'],
            },
          },
        },
        required: ['count', 'windows'],
      },
      render: (_args, value) => {
        const lines = value.windows.map((w) => {
          const mark = w.foreground ? '* ' : '  ';
          const state = w.state ? `  ${w.state}` : '';
          return `${mark}hwnd=${w.hwnd}  [${w.processName}]  ${JSON.stringify(shortText(w.title, 80))}  ${w.width}x${w.height}${state}`;
        });
        const header = `共 ${value.count} 个顶层窗口（* 为当前前台）：`;
        return [{ type: 'text', text: lines.length ? `${header}\n${lines.join('\n')}` : `${header}\n（没有匹配的窗口）` }];
      },
    },
    timeoutMs: settings.windowsTimeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, ['filter', 'all']);
      const payload = {};
      const filter = optionalString(a, 'filter'); if (filter !== undefined) payload.filter = filter;
      const all = optionalBool(a, 'all'); if (all !== undefined) payload.all = all;
      const raw = await callEngine('windows', payload, settings.windowsTimeoutMs, exec.signal);
      const windows = (Array.isArray(raw.windows) ? raw.windows : []).map((w) => ({
        hwnd: Number(w.hwnd), title: String(w.title ?? ''), className: String(w.className ?? ''),
        pid: Number(w.pid ?? 0), processName: String(w.processName ?? ''),
        x: Number(w.x ?? 0), y: Number(w.y ?? 0), width: Number(w.width ?? 0), height: Number(w.height ?? 0),
        state: String(w.state ?? ''), foreground: Boolean(w.foreground),
      }));
      return { count: windows.length, windows };
    },
  }));

  // ---- win_uia_tree -------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_uia_tree',
    description: '读取窗口的 UI Automation 控件树（只读）。返回每个匹配控件的类型（controlType）、Name、ClassName、AutomationId 和屏幕矩形（物理像素）。用 name/nameContains/controlType/classNameContains/visibleOnly 过滤。返回的字段可作为 win_click / win_set_text / win_get_text 的定位条件。注意：WinForms 等旧控件在 UIA 里可能显示为 Pane（或 Custom）且 AutomationId 为空，此时用 classNameContains 定位，不要默认 controlType=Edit/Button。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        hwnd: { type: 'number', description: '窗口句柄（win_windows 返回）。省略时使用当前前台窗口。' },
        name: { type: 'string', description: '控件 Name 完全相等。' },
        nameContains: { type: 'string', description: '控件 Name 包含该文本（忽略大小写）。' },
        classNameContains: { type: 'string', description: '控件 ClassName 包含该文本（忽略大小写）。' },
        controlType: { type: 'string', description: '控件类型，如 Button、Edit、Text、Group、ListItem。' },
        automationId: { type: 'string', description: 'AutomationId 完全相等。' },
        visibleOnly: { type: 'boolean', description: '只返回未标记 offscreen 的控件。' },
        maxElements: { type: 'integer', description: '最多返回多少个匹配控件，默认 120，上限 2000。' },
        maxScan: { type: 'integer', description: '最多扫描多少个候选控件，默认 4000（防止超大/无过滤的树耗尽时间）。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          hwnd: { type: 'number' }, title: { type: 'string' }, className: { type: 'string' }, processName: { type: 'string' },
          matched: { type: 'integer' }, returned: { type: 'integer' }, scanned: { type: 'integer' }, truncated: { type: 'boolean' }, scanLimited: { type: 'boolean' },
          elements: { type: 'array', items: ELEMENT_SCHEMA },
        },
        required: ['hwnd', 'title', 'matched', 'elements'],
      },
      render: (_args, value) => {
        const lines = value.elements.map(elementLine);
        const head = `窗口 hwnd=${value.hwnd} ${JSON.stringify(shortText(value.title, 80))} [${value.processName}] — 匹配 ${value.matched} 个控件，显示 ${value.returned} 个（扫描 ${value.scanned} 个${value.scanLimited ? '；已达 maxScan 上限，结果可能不完整，请加过滤条件' : value.truncated ? '；已截断，可用 maxElements 或过滤条件缩小' : ''}）：`;
        return [{ type: 'text', text: lines.length ? `${head}\n${lines.join('\n')}` : `${head}\n（没有匹配的控件）` }];
      },
    },
    timeoutMs: settings.treeTimeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const a = asObject(args);
      const allowed = ['hwnd', 'name', 'nameContains', 'classNameContains', 'controlType', 'automationId', 'visibleOnly', 'maxElements', 'maxScan'];
      rejectUnknown(a, allowed);
      const payload = {};
      const hwnd = optionalInt(a, 'hwnd'); if (hwnd !== undefined) payload.hwnd = hwnd;
      for (const k of ['name', 'nameContains', 'classNameContains', 'controlType', 'automationId']) {
        const v = optionalString(a, k); if (v !== undefined) payload[k] = v;
      }
      const vo = optionalBool(a, 'visibleOnly'); if (vo !== undefined) payload.visibleOnly = vo;
      const me = optionalInt(a, 'maxElements'); if (me !== undefined) payload.maxElements = me;
      const ms = optionalInt(a, 'maxScan'); if (ms !== undefined) payload.maxScan = ms;
      const raw = await callEngine('tree', payload, settings.treeTimeoutMs, exec.signal);
      const elements = normElements(raw.elements);
      return {
        hwnd: Number(raw.hwnd ?? 0), title: String(raw.title ?? ''), className: String(raw.className ?? ''),
        processName: String(raw.processName ?? ''), matched: Number(raw.matched ?? elements.length), returned: Number(raw.returned ?? elements.length),
        scanned: Number(raw.scanned ?? 0), truncated: Boolean(raw.truncated), scanLimited: Boolean(raw.scanLimited), elements,
      };
    },
  }));

  // ---- win_click ----------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_click',
    description: '用真实的系统鼠标点击一个控件或屏幕坐标。会抢占前台并移动鼠标，调用期间不要让用户操作电脑。定位方式二选一：给 hwnd + 控件条件（name / nameContains / classNameContains / controlType / automationId，配合 nth），或直接给屏幕物理像素 x 和 y。默认先激活目标窗口（activate=false 可关闭）。clicks=2 为双击；button 可选 left / right / middle。目标进程若在拒绝名单（默认含 consent.exe、LogonUI.exe、lsass.exe 等系统进程）会被拒绝并返回 FORBIDDEN_PROCESS。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        ...SELECTOR_PROPERTIES,
        x: { type: 'number', description: '屏幕物理像素 X；与 y 一起给出时忽略控件条件。' },
        y: { type: 'number', description: '屏幕物理像素 Y。' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left。' },
        clicks: { type: 'integer', description: '1（单击，默认）或 2（双击）。' },
        activate: { type: 'boolean', description: '点击前是否激活目标窗口，默认 true。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          hwnd: { type: 'number' }, x: { type: 'integer' }, y: { type: 'integer' },
          button: { type: 'string' }, clicks: { type: 'integer' }, element: ELEMENT_SCHEMA,
        },
        required: ['hwnd', 'x', 'y', 'button', 'clicks'],
      },
      render: (_args, value) => {
        const target = value.element ? ` → ${elementLine(value.element)}` : '';
        return [{ type: 'text', text: `已点击屏幕 (${value.x}, ${value.y})，${value.button} × ${value.clicks}${target}` }];
      },
    },
    timeoutMs: settings.clickTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = asObject(args);
      const allowed = [...SELECTOR_ALLOWED, 'x', 'y', 'button', 'clicks', 'activate'];
      rejectUnknown(a, allowed);
      const payload = pickSelector(a);
      const x = optionalInt(a, 'x'); if (x !== undefined) payload.x = x;
      const y = optionalInt(a, 'y'); if (y !== undefined) payload.y = y;
      if ((x === undefined) !== (y === undefined)) throw codedError('BAD_ARGS', 'x and y must be given together');
      if (x === undefined && !Object.keys(payload).some((k) => CRITERIA_KEYS.includes(k))) {
        throw codedError('BAD_ARGS', 'provide either x/y or at least one control selector (name, nameContains, classNameContains, controlType, automationId)');
      }
      const button = optionalString(a, 'button'); if (button !== undefined) payload.button = button;
      const clicks = optionalInt(a, 'clicks'); if (clicks !== undefined) payload.clicks = clicks;
      const activate = optionalBool(a, 'activate'); if (activate !== undefined) payload.activate = activate;
      const raw = await callEngine('click', payload, settings.clickTimeoutMs, exec.signal);
      const value = {
        hwnd: Number(raw.hwnd ?? 0), x: Number(raw.x ?? 0), y: Number(raw.y ?? 0),
        button: String(raw.button ?? 'left'), clicks: Number(raw.clicks ?? 1),
      };
      if (raw.element) value.element = normElements([raw.element])[0];
      return value;
    },
  }));

  // ---- win_window ---------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_window',
    description: '改变窗口状态：activate（激活并前置；最小化时会还原）、minimize、maximize、restore、close。需要 hwnd（来自 win_windows）。返回操作后的窗口状态。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        hwnd: { type: 'number', description: '窗口句柄。' },
        op: { type: 'string', enum: ['activate', 'minimize', 'maximize', 'restore', 'close'], description: '窗口操作。' },
      },
      required: ['hwnd', 'op'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          hwnd: { type: 'number' }, op: { type: 'string' }, state: { type: 'string' }, closed: { type: 'boolean' },
        },
        required: ['hwnd', 'op'],
      },
      render: (_args, value) => {
        if (value.op === 'close') {
          const text = value.closed === true
            ? `hwnd=${value.hwnd} 窗口已关闭。`
            : `已向 hwnd=${value.hwnd} 发送关闭请求，但窗口仍存在（可能弹出了保存确认或被阻止）。当前状态：${value.state || '(未知)'}`;
          return [{ type: 'text', text }];
        }
        return [{ type: 'text', text: `已对 hwnd=${value.hwnd} 执行 ${value.op}${value.state ? `，窗口状态：${value.state}` : ''}` }];
      },
    },
    timeoutMs: settings.windowTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, ['hwnd', 'op']);
      const hwnd = optionalInt(a, 'hwnd');
      if (hwnd === undefined) throw codedError('BAD_ARGS', 'missing required argument: hwnd');
      const op = requiredString(a, 'op');
      if (!['activate', 'minimize', 'maximize', 'restore', 'close'].includes(op)) throw codedError('BAD_ARGS', `unsupported op: ${op}`);
      const raw = await callEngine('window', { hwnd, op }, settings.windowTimeoutMs, exec.signal);
      const value = { hwnd: Number(raw.hwnd ?? hwnd), op: String(raw.op ?? op), state: String(raw.state ?? '') };
      if (raw.closed !== undefined) value.closed = Boolean(raw.closed);
      return value;
    },
  }));

  // ---- win_set_text -------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_set_text',
    description: '给一个控件设置文本。原生 Win32 编辑框（如文件对话框里的文件名输入框）用 WM_SETTEXT 写入（支持中文）；其他控件尝试 UI Automation 的 ValuePattern。返回实际写入方式与回读的文本。Chromium 自绘输入区通常两种方式都不支持：请先 win_click 聚焦，再用 win_type_text 粘贴。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        ...SELECTOR_PROPERTIES,
        text: { type: 'string', description: '要写入的文本，可为空字符串。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          method: { type: 'string' }, text: { type: 'string' }, controlType: { type: 'string' },
          name: { type: 'string' }, nativeHwnd: { type: 'number' },
        },
        required: ['method', 'text'],
      },
      render: (args, value) => [{ type: 'text', text: `已设置文本（${value.method}，${value.controlType}），回读 ${JSON.stringify(value.text).slice(0, 300)}` }],
    },
    timeoutMs: settings.textTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, [...SELECTOR_ALLOWED, 'text']);
      const payload = pickSelector(a);
      if (!CRITERIA_KEYS.some((k) => k in payload)) throw codedError('BAD_ARGS', 'provide a control selector: name, nameContains, classNameContains, controlType or automationId');
      payload.text = requiredString(a, 'text');
      const raw = await callEngine('setText', payload, settings.textTimeoutMs, exec.signal);
      return {
        method: String(raw.method ?? ''), text: String(raw.text ?? ''), controlType: String(raw.controlType ?? ''),
        name: String(raw.name ?? ''), nativeHwnd: Number(raw.nativeHwnd ?? 0),
      };
    },
  }));

  // ---- win_get_text -------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_get_text',
    description: '读取控件里的文本。原生控件走 WM_GETTEXT（跨进程可靠），其他控件走 UIA ValuePattern，最后回落到控件的 Name。返回 text 与读取方式 method。',
    host: 'independent',
    parameters: { type: 'object', properties: { ...SELECTOR_PROPERTIES }, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          method: { type: 'string' }, text: { type: 'string' }, controlType: { type: 'string' },
          name: { type: 'string' }, nativeHwnd: { type: 'number' },
        },
        required: ['method', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: `${JSON.stringify(value.text).slice(0, 1000)}（方式 ${value.method}，${value.controlType}）` }],
    },
    timeoutMs: settings.textTimeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, SELECTOR_ALLOWED);
      const payload = pickSelector(a);
      if (!CRITERIA_KEYS.some((k) => k in payload)) throw codedError('BAD_ARGS', 'provide a control selector: name, nameContains, classNameContains, controlType or automationId');
      const raw = await callEngine('getText', payload, settings.textTimeoutMs, exec.signal);
      return {
        method: String(raw.method ?? ''), text: String(raw.text ?? ''), controlType: String(raw.controlType ?? ''),
        name: String(raw.name ?? ''), nativeHwnd: Number(raw.nativeHwnd ?? 0),
      };
    },
  }));

  // ---- win_keys -----------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_keys',
    description: '向目标窗口发送按键或组合键（Win32 keybd_event 注入）。keys 是字符串数组，如 ["End", "Backspace", "Enter"]；可用字母、数字、F1–F12，以及 Enter、Esc、Tab、Space、Backspace、Delete、方向键、Home、End、PageUp、PageDown 等，修饰键用 Ctrl / Alt / Shift / Win 加 "+"。给 hwnd 会先激活并前置该窗口（切不到前台会报错）；不给则发给当前前台窗口。注意：不是所有程序都实现 Ctrl+A 这类快捷键（例如 WinForms TextBox 不支持），发送后请用 win_get_text 验证结果。目标/前台进程若在拒绝名单（UAC、系统安全进程等）会被拒绝并返回 FORBIDDEN_PROCESS。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        hwnd: { type: 'number', description: '目标窗口句柄；省略则发给当前前台窗口。' },
        keys: { type: 'array', items: { type: 'string' }, description: '依次发送的按键或组合键。' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { sent: { type: 'integer' }, keys: { type: 'array', items: { type: 'string' } } },
        required: ['sent'],
      },
      render: (_args, value) => [{ type: 'text', text: `已发送 ${value.sent} 个按键：${(value.keys || []).join(' → ')}` }],
    },
    timeoutMs: settings.keysTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, ['hwnd', 'keys']);
      if (!Array.isArray(a.keys) || a.keys.length === 0 || a.keys.some((k) => typeof k !== 'string' || !k.trim())) {
        throw codedError('BAD_ARGS', 'keys must be a non-empty array of strings');
      }
      const payload = { keys: a.keys };
      const hwnd = optionalInt(a, 'hwnd'); if (hwnd !== undefined) payload.hwnd = hwnd;
      const raw = await callEngine('keys', payload, settings.keysTimeoutMs, exec.signal);
      return { sent: Number(raw.sent ?? a.keys.length), keys: a.keys };
    },
  }));

  // ---- win_type_text ------------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'win_type_text',
    description: '向当前焦点控件输入任意文本（含中文）：把文本放入系统剪贴板并发送 Ctrl+V 粘贴。发送前会校验焦点控件是否像可编辑文本输入（ControlType Edit/Document/ComboBox、类名含 EDIT、或支持 ValuePattern），否则拒绝并返回 NOT_EDITABLE_FOCUS，避免把内容粘贴到别的位置。会完整备份原剪贴板数据（文本/图片/文件等）并尝试还原，失败会在结果里说明。调用前先用 win_click 让目标输入框获得焦点；若传 hwnd，会先激活该窗口（切不到前台会报 NOT_FOREGROUND）。工具只负责发送粘贴，不保证目标控件接受输入——调用后用 win_get_text 或 win_uia_tree 验证。',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要输入的文本。' },
        hwnd: { type: 'number', description: '可选：先激活这个窗口再粘贴。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          chars: { type: 'integer' }, method: { type: 'string' },
          clipboardRestored: { type: 'boolean' }, warning: { type: 'string' },
        },
        required: ['chars'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已发送 Ctrl+V：${value.chars} 个字符经剪贴板发往当前焦点控件。请用 win_get_text 验证是否真的插入成功。${value.clipboardRestored === false || value.warning ? ` 注意：${value.warning || '未能还原剪贴板原内容。'}` : ''}`,
      }],
    },
    timeoutMs: settings.typeTimeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const a = asObject(args);
      rejectUnknown(a, ['text', 'hwnd']);
      const payload = { text: requiredString(a, 'text') };
      const hwnd = optionalInt(a, 'hwnd'); if (hwnd !== undefined) payload.hwnd = hwnd;
      const raw = await callEngine('typeText', payload, settings.typeTimeoutMs, exec.signal);
      return {
        chars: Number(raw.chars ?? payload.text.length), method: String(raw.method ?? 'clipboard_paste'),
        clipboardRestored: raw.clipboardRestored !== false, warning: String(raw.warning ?? ''),
      };
    },
  }));
}
