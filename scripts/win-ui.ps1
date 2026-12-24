param(
    [string]$ArgsFile = '',
    [string]$ResultFile = '',
    [switch]$Server
)

# Windows UI automation engine (UIA accessibility tree + Win32 input/message injection).
# Two modes:
#   -Server : persistent worker. Reads one JSON request per stdin line, writes one JSON result per stdout line.
#   -ArgsFile/-ResultFile : one-shot mode (handy for tests).
# Windows PowerShell 5.1 compatible. Save this file as UTF-8 with BOM.

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public struct WinUiRect { public int Left, Top, Right, Bottom; }
public class WinUiNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out WinUiRect r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageStr(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll", EntryPoint="SendMessageW")] public static extern IntPtr SendMessageP(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageSB(IntPtr h, uint msg, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  public static string ReadWindowText(IntPtr h) {
    var sb = new StringBuilder(16384);
    SendMessageSB(h, 0x000D, (IntPtr)16384, sb);
    return sb.ToString();
  }
  public static string WindowClassName(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassName(h, sb, 256);
    return sb.ToString();
  }
}
"@
[void][WinUiNative]::SetProcessDPIAware()

$script:AE = [System.Windows.Automation.AutomationElement]
$script:CT = [System.Windows.Automation.ControlType]
$script:Cond = [System.Windows.Automation.Condition]::TrueCondition
$script:A = $null
$script:ControlTypeCache = @{}
$script:DefaultDeny = @('consent', 'logonui', 'lsass', 'winlogon', 'csrss', 'smss', 'services', 'lsaiso', 'memcompression', 'registry', 'system')

# Throw with a structured error code; the catch handlers read $ex.Data['winuiCode'].
function Fail([string]$code, [string]$msg) {
    $ex = New-Object System.Exception($msg)
    $ex.Data['winuiCode'] = $code
    throw $ex
}

function Format-Error($err) {
    $code = 'INTERNAL'
    try { if ($err.Data.Contains('winuiCode')) { $code = [string]$err.Data['winuiCode'] } } catch {}
    return [ordered]@{ ok = $false; code = $code; error = [string]$err.Message }
}

function HasProp($o, [string]$name) {
    if ($null -eq $o) { return $false }
    $p = $o.PSObject.Properties[$name]
    return ($null -ne $p -and $null -ne $p.Value)
}

function Truncate([string]$s, [int]$max) {
    if ($null -eq $s) { return '' }
    if ($s.Length -le $max) { return $s }
    return $s.Substring(0, $max) + [char]0x2026
}

function Get-ProcName([int]$processId) {
    try { return [string](Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch { return '' }
}

# ---------------- Win32 helpers ----------------

function Get-ForegroundDesc {
    $fg = [int][WinUiNative]::GetForegroundWindow()
    $title = ''
    try { $fe = $script:AE::FromHandle([IntPtr]$fg); $title = [string]$fe.Current.Name } catch {}
    return ('hwnd=' + $fg + ' "' + (Truncate $title 80) + '"')
}

function Activate-Window([int]$hwnd) {
    $h = [IntPtr]$hwnd
    if ([WinUiNative]::IsIconic($h)) { [void][WinUiNative]::ShowWindow($h, 9) }
    if ([int][WinUiNative]::GetForegroundWindow() -eq $hwnd) { return $true }
    [void][WinUiNative]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 200
    if ([int][WinUiNative]::GetForegroundWindow() -ne $hwnd) {
        # Foreground lock workaround; only when the window is really not in front.
        [WinUiNative]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
        [WinUiNative]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
        [void][WinUiNative]::SetForegroundWindow($h)
        Start-Sleep -Milliseconds 250
    }
    Start-Sleep -Milliseconds 200
    return ([int][WinUiNative]::GetForegroundWindow() -eq $hwnd)
}

function Send-KeyChord([string]$chord) {
    $parts = @($chord -split '\+')
    if ($parts.Count -eq 0) { return }
    $key = $parts[$parts.Count - 1].Trim()
    $mods = @()
    for ($i = 0; $i -lt $parts.Count - 1; $i++) {
        $m = $parts[$i].Trim().ToLower()
        if ($m -eq 'ctrl' -or $m -eq 'control') { $mods += [byte]0x11 }
        elseif ($m -eq 'alt') { $mods += [byte]0x12 }
        elseif ($m -eq 'shift') { $mods += [byte]0x10 }
        elseif ($m -eq 'win') { $mods += [byte]0x5B }
        else { Fail 'BAD_ARGS' ("未知修饰键: " + $parts[$i]) }
    }
    $map = @{
        'enter' = 0x0D; 'return' = 0x0D; 'esc' = 0x1B; 'escape' = 0x1B; 'tab' = 0x09; 'space' = 0x20;
        'backspace' = 0x08; 'bs' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'home' = 0x24;
        'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22; 'left' = 0x25; 'up' = 0x26; 'right' = 0x27;
        'down' = 0x28; 'plus' = 0xBB; 'minus' = 0xBD; 'comma' = 0xBC; 'period' = 0xBE; 'slash' = 0xBF
    }
    $vk = 0
    $lk = $key.ToLower()
    if ($map.ContainsKey($lk)) { $vk = [int]$map[$lk] }
    elseif ($lk -match '^f([1-9]|1[0-2])$') { $vk = 0x6F + [int]$Matches[1] }
    elseif ($key.Length -eq 1) { $vk = [int][char]::ToUpperInvariant($key[0]) }
    else { Fail 'BAD_ARGS' ("未知按键: " + $key) }

    $sc = [byte]([WinUiNative]::MapVirtualKey([uint32]$vk, 0))
    foreach ($mod in $mods) { [WinUiNative]::keybd_event($mod, 0, 0, [UIntPtr]::Zero) }
    Start-Sleep -Milliseconds 20
    [WinUiNative]::keybd_event([byte]$vk, $sc, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [WinUiNative]::keybd_event([byte]$vk, $sc, 2, [UIntPtr]::Zero)
    for ($i = $mods.Count - 1; $i -ge 0; $i--) { [WinUiNative]::keybd_event($mods[$i], 0, 2, [UIntPtr]::Zero) }
    Start-Sleep -Milliseconds 60
}

# ---------------------------------------------------------------------------
# Process safety boundary: never inject input into UAC / security / system windows.
# ---------------------------------------------------------------------------
function Assert-ProcessAllowed([int]$hwnd) {
    if ($hwnd -eq 0) { return }
    $procId = [uint32]0
    try { [void][WinUiNative]::GetWindowThreadProcessId([IntPtr]$hwnd, [ref]$procId) } catch { return }
    if ($procId -eq 0) { return }
    $pname = [string](Get-ProcName ([int]$procId))
    $lname = ($pname -replace '\.exe$', '').ToLowerInvariant()
    $list = $script:DefaultDeny
    if (HasProp $script:A 'denyProcessNames') { $list = @($script:A.denyProcessNames) }
    $deny = @{}
    foreach ($n in $list) {
        $s = ([string]$n).Trim().ToLowerInvariant() -replace '\.exe$', ''
        if ($s) { $deny[$s] = $true }
    }
    if ($deny.ContainsKey($lname)) {
        Fail 'FORBIDDEN_PROCESS' ("目标窗口的进程 " + $pname + " 在拒绝名单中（UAC / 系统安全进程默认拒绝）。已阻止输入注入；可在插件配置 denyProcessNames 调整。")
    }
}

# ---------------------------------------------------------------------------
# UIA helpers: exact predicates go to UIA as PropertyCondition (native filtering).
# ---------------------------------------------------------------------------

function Get-ControlTypeByName([string]$name) {
    if (-not $name) { return $null }
    $n = ($name -replace '^ControlType\.', '').Trim()
    $key = $n.ToLowerInvariant()
    if ($script:ControlTypeCache.ContainsKey($key)) { return $script:ControlTypeCache[$key] }
    $ct = $null
    switch ($key) {
        'button'        { $ct = [System.Windows.Automation.ControlType]::Button }
        'calendar'      { $ct = [System.Windows.Automation.ControlType]::Calendar }
        'checkbox'      { $ct = [System.Windows.Automation.ControlType]::CheckBox }
        'combobox'      { $ct = [System.Windows.Automation.ControlType]::ComboBox }
        'edit'          { $ct = [System.Windows.Automation.ControlType]::Edit }
        'hyperlink'     { $ct = [System.Windows.Automation.ControlType]::Hyperlink }
        'image'         { $ct = [System.Windows.Automation.ControlType]::Image }
        'listitem'      { $ct = [System.Windows.Automation.ControlType]::ListItem }
        'list'          { $ct = [System.Windows.Automation.ControlType]::List }
        'menu'          { $ct = [System.Windows.Automation.ControlType]::Menu }
        'menubar'       { $ct = [System.Windows.Automation.ControlType]::MenuBar }
        'menuitem'      { $ct = [System.Windows.Automation.ControlType]::MenuItem }
        'progressbar'   { $ct = [System.Windows.Automation.ControlType]::ProgressBar }
        'radiobutton'   { $ct = [System.Windows.Automation.ControlType]::RadioButton }
        'scrollbar'     { $ct = [System.Windows.Automation.ControlType]::ScrollBar }
        'slider'        { $ct = [System.Windows.Automation.ControlType]::Slider }
        'spinner'       { $ct = [System.Windows.Automation.ControlType]::Spinner }
        'statusbar'     { $ct = [System.Windows.Automation.ControlType]::StatusBar }
        'tab'           { $ct = [System.Windows.Automation.ControlType]::Tab }
        'tabitem'       { $ct = [System.Windows.Automation.ControlType]::TabItem }
        'text'          { $ct = [System.Windows.Automation.ControlType]::Text }
        'toolbar'       { $ct = [System.Windows.Automation.ControlType]::ToolBar }
        'tooltip'       { $ct = [System.Windows.Automation.ControlType]::ToolTip }
        'tree'          { $ct = [System.Windows.Automation.ControlType]::Tree }
        'treeitem'      { $ct = [System.Windows.Automation.ControlType]::TreeItem }
        'custom'        { $ct = [System.Windows.Automation.ControlType]::Custom }
        'group'         { $ct = [System.Windows.Automation.ControlType]::Group }
        'thumb'         { $ct = [System.Windows.Automation.ControlType]::Thumb }
        'datagrid'      { $ct = [System.Windows.Automation.ControlType]::DataGrid }
        'dataitem'      { $ct = [System.Windows.Automation.ControlType]::DataItem }
        'document'      { $ct = [System.Windows.Automation.ControlType]::Document }
        'splitbutton'   { $ct = [System.Windows.Automation.ControlType]::SplitButton }
        'window'        { $ct = [System.Windows.Automation.ControlType]::Window }
        'pane'          { $ct = [System.Windows.Automation.ControlType]::Pane }
        'header'        { $ct = [System.Windows.Automation.ControlType]::Header }
        'headeritem'    { $ct = [System.Windows.Automation.ControlType]::HeaderItem }
        'table'         { $ct = [System.Windows.Automation.ControlType]::Table }
        'titlebar'      { $ct = [System.Windows.Automation.ControlType]::TitleBar }
        'separator'     { $ct = [System.Windows.Automation.ControlType]::Separator }
        'semanticzoom'  { $ct = [System.Windows.Automation.ControlType]::SemanticZoom }
        'appbar'        { $ct = [System.Windows.Automation.ControlType]::AppBar }
    }
    $script:ControlTypeCache[$key] = $ct
    return $ct
}

function New-ExactCondition($src) {
    $conds = New-Object System.Collections.Generic.List[object]
    if (HasProp $src 'name') {
        $conds.Add((New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::NameProperty, [string]$src.name)))
    }
    if (HasProp $src 'controlType') {
        $ct = Get-ControlTypeByName ([string]$src.controlType)
        if ($null -eq $ct) { Fail 'BAD_ARGS' ("未知控件类型: " + [string]$src.controlType) }
        $conds.Add((New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ct)))
    }
    if (HasProp $src 'automationId') {
        $conds.Add((New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$src.automationId)))
    }
    if ($conds.Count -eq 0) { return $script:Cond }
    if ($conds.Count -eq 1) { return $conds[0] }
    $arr = $conds.ToArray()
    return (New-Object System.Windows.Automation.AndCondition -ArgumentList (,$arr))
}

function Get-TargetRoot {
    $h = 0
    if (HasProp $script:A 'hwnd') { $h = [int]$script:A.hwnd } else { $h = [int][WinUiNative]::GetForegroundWindow() }
    if ($h -eq 0) { Fail 'NO_WINDOW' '没有可用的窗口句柄（当前没有前台窗口）。' }
    try { $root = $script:AE::FromHandle([IntPtr]$h) } catch { Fail 'INVALID_HANDLE' ("无效的窗口句柄: " + $h) }
    if ($null -eq $root) { Fail 'INVALID_HANDLE' ("无效的窗口句柄: " + $h) }
    return $root
}

# Full, untruncated values: the model may use name for exact matching. Display truncation happens in index.js.
function Get-ElementInfo($e) {
    $c = $e.Current
    return [ordered]@{
        controlType  = [string]($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
        name         = [string]$c.Name
        className    = [string]$c.ClassName
        automationId = [string]$c.AutomationId
        x            = [int]$c.BoundingRectangle.X
        y            = [int]$c.BoundingRectangle.Y
        width        = [int]$c.BoundingRectangle.Width
        height       = [int]$c.BoundingRectangle.Height
        offscreen    = [bool]$c.IsOffscreen
        enabled      = [bool]$c.IsEnabled
    }
}

# Find the nth element matching selector fields in the given root's descendants.
function Resolve-Target($root, $sel) {
    $hasCriteria = $false
    foreach ($k in @('name', 'nameContains', 'classNameContains', 'controlType', 'automationId')) {
        if (HasProp $sel $k) { $hasCriteria = $true; break }
    }
    if (-not $hasCriteria) { Fail 'BAD_ARGS' '缺少控件定位条件：需要 name、nameContains、classNameContains、controlType 或 automationId 之一（nth 不能单独使用）。' }
    $nth = 0
    if (HasProp $sel 'nth') { $nth = [int]$sel.nth }
    $cond = New-ExactCondition $sel
    $candidates = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $seen = 0
    foreach ($e in $candidates) {
        try {
            $c = $e.Current
            # exact filters are already in the UIA condition; re-check defensively (cheap local property reads)
            if (HasProp $sel 'controlType') {
                $t = [string]($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
                if ($t -ne ([string]$sel.controlType -replace '^ControlType\.', '')) { continue }
            }
            if (HasProp $sel 'name') { if ([string]$c.Name -ne [string]$sel.name) { continue } }
            if (HasProp $sel 'nameContains') { if (-not ([string]$c.Name).ToLowerInvariant().Contains(([string]$sel.nameContains).ToLowerInvariant())) { continue } }
            if (HasProp $sel 'classNameContains') { if (-not ([string]$c.ClassName).ToLowerInvariant().Contains(([string]$sel.classNameContains).ToLowerInvariant())) { continue } }
            if (HasProp $sel 'automationId') { if ([string]$c.AutomationId -ne [string]$sel.automationId) { continue } }
            if ($seen -eq $nth) { return $e }
            $seen++
        } catch {}
    }
    return $null
}

function Require-Target($root, $sel) {
    $el = Resolve-Target $root $sel
    if ($null -eq $el) { Fail 'NOT_FOUND' '找不到匹配的控件。可以先用 win_uia_tree 查看窗口内的控件（name / className / controlType）。' }
    return $el
}

# ---------------- actions ----------------

function Invoke-Windows {
    $fg = [int][WinUiNative]::GetForegroundWindow()
    $rows = New-Object System.Collections.Generic.List[object]
    $procCache = @{}
    foreach ($w in $script:AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $script:Cond)) {
        try {
            $c = $w.Current
            $hwnd = [int]$c.NativeWindowHandle
            if ($hwnd -eq 0) { continue }
            $title = [string]$c.Name
            $pname = ''
            $procId = [int]$c.ProcessId
            if ($procCache.ContainsKey($procId)) { $pname = $procCache[$procId] } else { $pname = Get-ProcName $procId; $procCache[$procId] = $pname }
            if (-not $script:A.all) { if (-not $title) { continue } }
            if (HasProp $script:A 'filter') {
                $f = [string]$script:A.filter
                if ($f -ne '' -and -not ($title.ToLowerInvariant().Contains($f.ToLowerInvariant()) -or $pname.ToLowerInvariant().Contains($f.ToLowerInvariant()))) { continue }
            }
            $rect = New-Object WinUiRect
            $got = $false
            try { $got = [WinUiNative]::GetWindowRect([IntPtr]$hwnd, [ref]$rect) } catch {}
            if (-not $got) { $b = $c.BoundingRectangle; $rect.Left = [int]$b.X; $rect.Top = [int]$b.Y; $rect.Right = [int]($b.X + $b.Width); $rect.Bottom = [int]($b.Y + $b.Height) }
            $state = ''
            try {
                $wp = $null
                if ($w.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $state = [string]$wp.Current.WindowVisualState }
            } catch {}
            $rows.Add([ordered]@{
                hwnd        = $hwnd
                title       = $title
                className   = [string]$c.ClassName
                pid         = $procId
                processName = $pname
                x           = $rect.Left
                y           = $rect.Top
                width       = $rect.Right - $rect.Left
                height      = $rect.Bottom - $rect.Top
                state       = $state
                foreground  = ($hwnd -eq $fg)
            })
        } catch {}
    }
    return [ordered]@{ ok = $true; foreground = $fg; count = $rows.Count; windows = @($rows.ToArray()) }
}

function Invoke-Tree {
    $root = Get-TargetRoot
    $c0 = $root.Current
    $hwnd = [int]$c0.NativeWindowHandle
    $maxEl = 120
    if (HasProp $script:A 'maxElements') { $maxEl = [Math]::Max(1, [Math]::Min(2000, [int]$script:A.maxElements)) }
    $maxScan = 4000
    if (HasProp $script:A 'maxScan') { $maxScan = [Math]::Max(50, [int]$script:A.maxScan) }
    $out = New-Object System.Collections.Generic.List[object]
    $scanned = 0
    $matchedTotal = 0
    $scanLimited = $false
    $cond = New-ExactCondition $script:A
    $candidates = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    foreach ($e in $candidates) {
        if ($scanned -ge $maxScan) { $scanLimited = $true; break }
        $scanned++
        try {
            $c = $e.Current
            $t = [string]($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
            if (HasProp $script:A 'controlType') { if ($t -ne ([string]$script:A.controlType -replace '^ControlType\.', '')) { continue } }
            if (HasProp $script:A 'name') { if ([string]$c.Name -ne [string]$script:A.name) { continue } }
            if (HasProp $script:A 'nameContains') { if (-not ([string]$c.Name).ToLowerInvariant().Contains(([string]$script:A.nameContains).ToLowerInvariant())) { continue } }
            if (HasProp $script:A 'classNameContains') { if (-not ([string]$c.ClassName).ToLowerInvariant().Contains(([string]$script:A.classNameContains).ToLowerInvariant())) { continue } }
            if (HasProp $script:A 'automationId') { if ([string]$c.AutomationId -ne [string]$script:A.automationId) { continue } }
            if ($script:A.visibleOnly -and $c.IsOffscreen) { continue }
            $matchedTotal++
            if ($out.Count -lt $maxEl) { $out.Add((Get-ElementInfo $e)) }
        } catch {}
    }
    return [ordered]@{
        ok          = $true
        hwnd        = $hwnd
        title       = [string]$c0.Name
        className   = [string]$c0.ClassName
        processName = Get-ProcName ([int]$c0.ProcessId)
        matched     = $matchedTotal
        returned    = $out.Count
        scanned     = $scanned
        scanLimited = $scanLimited
        truncated   = (($matchedTotal -gt $out.Count) -or $scanLimited)
        elements    = @($out.ToArray())
    }
}

function Invoke-Click {
    $root = Get-TargetRoot
    $hwnd = [int]$root.Current.NativeWindowHandle
    Assert-ProcessAllowed $hwnd
    $doActivate = (-not (HasProp $script:A 'activate')) -or ($script:A.activate -ne $false)
    if ($doActivate) {
        if (-not (Activate-Window $hwnd)) { Fail 'NOT_FOREGROUND' ('无法把目标窗口切到前台。当前前台：' + (Get-ForegroundDesc)) }
        $root = $script:AE::FromHandle([IntPtr]$hwnd)
    }
    $px = 0; $py = 0
    $elInfo = $null
    if ((HasProp $script:A 'x') -and (HasProp $script:A 'y')) {
        $px = [int]$script:A.x
        $py = [int]$script:A.y
    } else {
        if ([WinUiNative]::IsIconic([IntPtr]$hwnd)) { Fail 'MINIMIZED' '目标窗口处于最小化状态：请用 activate=true，或先调用 win_window activate。' }
        $el = Require-Target $root $script:A
        $r = $el.Current.BoundingRectangle
        if ($r.Width -le 0 -or $r.Height -le 0) { Fail 'NOT_CLICKABLE' '控件没有可点击的屏幕区域（可能不可见）。' }
        $px = [int][Math]::Floor($r.X + $r.Width / 2)
        $py = [int][Math]::Floor($r.Y + $r.Height / 2)
        $elInfo = Get-ElementInfo $el
    }
    $button = 'left'
    if (HasProp $script:A 'button') { $button = ([string]$script:A.button).ToLower() }
    $down = 0x0002; $up = 0x0004
    if ($button -eq 'right') { $down = 0x0008; $up = 0x0010 }
    elseif ($button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
    $clicks = 1
    if (HasProp $script:A 'clicks') { $clicks = [int]$script:A.clicks }
    [void][WinUiNative]::SetCursorPos($px, $py)
    Start-Sleep -Milliseconds 220
    for ($i = 0; $i -lt $clicks; $i++) {
        [WinUiNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 85
        [WinUiNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        if ($i -lt $clicks - 1) { Start-Sleep -Milliseconds 90 }
    }
    return [ordered]@{ ok = $true; hwnd = $hwnd; x = $px; y = $py; button = $button; clicks = $clicks; element = $elInfo }
}

function Invoke-Window {
    $root = Get-TargetRoot
    $hwnd = [int]$root.Current.NativeWindowHandle
    Assert-ProcessAllowed $hwnd
    $op = 'activate'
    if (HasProp $script:A 'op') { $op = ([string]$script:A.op).ToLower() }
    if ($op -eq 'close') {
        [void][WinUiNative]::PostMessage([IntPtr]$hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
        $closed = $false
        for ($i = 0; $i -lt 14; $i++) {
            Start-Sleep -Milliseconds 300
            if (-not [WinUiNative]::IsWindow([IntPtr]$hwnd)) { $closed = $true; break }
        }
        $state = ''
        if (-not $closed) {
            try { $wp = $null; if ($root.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $state = [string]$wp.Current.WindowVisualState } } catch {}
        }
        return [ordered]@{ ok = $true; hwnd = $hwnd; op = 'close'; closed = $closed; state = $state }
    }
    switch ($op) {
        'activate'  { if (-not (Activate-Window $hwnd)) { Fail 'NOT_FOREGROUND' ('无法把目标窗口切到前台。当前前台：' + (Get-ForegroundDesc)) } }
        'minimize'  { [void][WinUiNative]::ShowWindow([IntPtr]$hwnd, 6) }
        'maximize'  { [void][WinUiNative]::ShowWindow([IntPtr]$hwnd, 3) }
        'restore'   { [void][WinUiNative]::ShowWindow([IntPtr]$hwnd, 9) }
        default     { Fail 'BAD_ARGS' ("unknown window op: " + $op) }
    }
    Start-Sleep -Milliseconds 450
    $state = ''
    try {
        $wp = $null
        if ($root.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $state = [string]$wp.Current.WindowVisualState }
    } catch {}
    return [ordered]@{ ok = $true; hwnd = $hwnd; op = $op; state = $state }
}

function Invoke-SetText {
    if (-not (HasProp $script:A 'text')) { Fail 'BAD_ARGS' '缺少 text 参数。' }
    $root = Get-TargetRoot
    $hwnd = [int]$root.Current.NativeWindowHandle
    Assert-ProcessAllowed $hwnd
    $el = Require-Target $root $script:A
    $text = [string]$script:A.text
    $info = Get-ElementInfo $el
    $nat = [int]$el.Current.NativeWindowHandle
    if ($nat -ne 0) {
        [void][WinUiNative]::SendMessageStr([IntPtr]$nat, 0x000C, [IntPtr]::Zero, $text)
        Start-Sleep -Milliseconds 200
        $back = [WinUiNative]::ReadWindowText([IntPtr]$nat)
        if ($back -eq $text) {
            return [ordered]@{ ok = $true; method = 'wm_settext'; text = $back; controlType = $info.controlType; name = $info.name; nativeHwnd = $nat }
        }
    }
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        try {
            $vp.SetValue($text)
            Start-Sleep -Milliseconds 150
            $back = [string]$vp.Current.Value
            if ($back -eq $text) {
                return [ordered]@{ ok = $true; method = 'uia_value'; text = $back; controlType = $info.controlType; name = $info.name; nativeHwnd = $nat }
            }
        } catch {}
    }
    Fail 'NOT_EDITABLE' '未能设置文本：控件不是原生 Edit，也不支持 UIA ValuePattern。可先 win_click 聚焦，再用 win_type_text 粘贴文本。'
}

function Invoke-GetText {
    $root = Get-TargetRoot
    $el = Require-Target $root $script:A
    $info = Get-ElementInfo $el
    $nat = [int]$el.Current.NativeWindowHandle
    if ($nat -ne 0) {
        $t = [WinUiNative]::ReadWindowText([IntPtr]$nat)
        return [ordered]@{ ok = $true; method = 'wm_gettext'; text = $t; controlType = $info.controlType; name = $info.name; nativeHwnd = $nat }
    }
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        try {
            $v = [string]$vp.Current.Value
            return [ordered]@{ ok = $true; method = 'uia_value'; text = $v; controlType = $info.controlType; name = $info.name; nativeHwnd = $nat }
        } catch {}
    }
    return [ordered]@{ ok = $true; method = 'name'; text = [string]$el.Current.Name; controlType = $info.controlType; name = $info.name; nativeHwnd = $nat }
}

function Invoke-Keys {
    if (-not (HasProp $script:A 'keys')) { Fail 'BAD_ARGS' '缺少 keys 参数。' }
    $keys = @($script:A.keys)
    if ($keys.Count -eq 0) { Fail 'BAD_ARGS' 'keys 不能为空。' }
    if (HasProp $script:A 'hwnd') {
        $root = Get-TargetRoot
        $hwnd = [int]$root.Current.NativeWindowHandle
        Assert-ProcessAllowed $hwnd
        if (-not (Activate-Window $hwnd)) { Fail 'NOT_FOREGROUND' ('无法把目标窗口切到前台。当前前台：' + (Get-ForegroundDesc)) }
    } else {
        Assert-ProcessAllowed ([int][WinUiNative]::GetForegroundWindow())
    }
    foreach ($k in $keys) { Send-KeyChord ([string]$k) }
    return [ordered]@{ ok = $true; sent = $keys.Count; keys = @($keys) }
}

# Refuse to paste unless the focused element looks like an editable text control.
function Assert-EditableFocus {
    $focusEl = $null
    try { $focusEl = $script:AE::FocusedElement } catch {}
    if ($null -eq $focusEl) { Fail 'NOT_EDITABLE_FOCUS' '无法读取当前焦点控件，已拒绝发送 Ctrl+V。请先用 win_click 点击目标输入框。' }
    $fc = $focusEl.Current
    $ft = [string]($fc.ControlType.ProgrammaticName -replace '^ControlType\.', '')
    $fclass = [string]$fc.ClassName
    $editable = ($ft -eq 'Edit' -or $ft -eq 'Document' -or $ft -eq 'ComboBox')
    if (-not $editable -and $fclass -match '(?i)EDIT') { $editable = $true }
    if (-not $editable) {
        try {
            $vpOk = $focusEl.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)
            if ($vpOk -eq $true) { $editable = $true }
        } catch {}
    }
    if (-not $editable) {
        Fail 'NOT_EDITABLE_FOCUS' ("当前焦点控件不是可编辑的文本输入（ControlType=" + $ft + "，class=" + $fclass + "）。已拒绝发送 Ctrl+V，避免把文本粘贴到错误位置。请先用 win_click 点击目标输入框。")
    }
}

function Invoke-TypeText {
    if (-not (HasProp $script:A 'text')) { Fail 'BAD_ARGS' '缺少 text 参数。' }
    $text = [string]$script:A.text
    if ($text.Length -eq 0) {
        return [ordered]@{ ok = $true; chars = 0; method = 'clipboard_paste'; clipboardRestored = $true; warning = '文本为空，没有发送粘贴。' }
    }
    if (HasProp $script:A 'hwnd') {
        $root = Get-TargetRoot
        $hwnd = [int]$root.Current.NativeWindowHandle
        Assert-ProcessAllowed $hwnd
        if (-not (Activate-Window $hwnd)) { Fail 'NOT_FOREGROUND' ('无法把目标窗口切到前台。当前前台：' + (Get-ForegroundDesc)) }
    } else {
        Assert-ProcessAllowed ([int][WinUiNative]::GetForegroundWindow())
    }
    $requireEditable = $true
    if (HasProp $script:A 'requireEditableFocus') { $requireEditable = [bool]$script:A.requireEditableFocus }
    if ($requireEditable) { Assert-EditableFocus }

    # Snapshot ALL clipboard formats (text, images, files ...) into a self-contained DataObject.
    # A DataObject straight from GetDataObject() is a live view that cannot be put back after
    # the clipboard changes, so each format's data is copied out first.
    $oldObj = $null
    $hadData = $false
    $snapshot = $null
    try {
        $oldObj = [System.Windows.Forms.Clipboard]::GetDataObject()
        if ($null -ne $oldObj) {
            $hadData = $true
            $snapshot = New-Object System.Windows.Forms.DataObject
            foreach ($fmt in $oldObj.GetFormats($false)) {
                try { $val = $oldObj.GetData($fmt); $snapshot.SetData($fmt, $val) } catch {}
            }
        }
    } catch {}
    $clipSet = $false
    for ($i = 0; $i -lt 8; $i++) {
        try { [System.Windows.Forms.Clipboard]::SetText($text); $clipSet = $true; break } catch { Start-Sleep -Milliseconds 220 }
    }
    if (-not $clipSet) { Fail 'CLIPBOARD_FAILED' '无法写入系统剪贴板（可能被其他程序占用），请稍后重试。' }
    Start-Sleep -Milliseconds 180
    Send-KeyChord 'Ctrl+v'
    Start-Sleep -Milliseconds 450
    $restoreOk = $true
    $warn = ''
    if ($hadData) {
        $restored = $false
        if ($null -ne $snapshot -and $snapshot.GetFormats($false).Length -gt 0) {
            for ($i = 0; $i -lt 8; $i++) {
                try { [System.Windows.Forms.Clipboard]::SetDataObject($snapshot, $true); $restored = $true; break } catch { Start-Sleep -Milliseconds 220 }
            }
        }
        if (-not $restored) {
            # last resort: put the old text back if the snapshot could not be restored
            try {
                $oldText = $oldObj.GetData('UnicodeText')
                if ($oldText -is [string] -and $oldText.Length -gt 0) {
                    for ($i = 0; $i -lt 6; $i++) { try { [System.Windows.Forms.Clipboard]::SetText($oldText); $restored = $true; break } catch { Start-Sleep -Milliseconds 220 } }
                    if ($restored) { $warn = '仅还原了原剪贴板的文本内容，其他格式未还原。' }
                }
            } catch {}
        }
        if (-not $restored) { $restoreOk = $false; $warn = '未能还原剪贴板的原有内容（可能是图片、文件等非文本数据）。' }
    }
    return [ordered]@{ ok = $true; chars = $text.Length; method = 'clipboard_paste'; clipboardRestored = $restoreOk; warning = $warn }
}

# ---------------- entry ----------------

function Invoke-Request($req) {
    $script:A = $req
    $action = [string]$script:A.action
    switch ($action) {
        'windows'  { return (Invoke-Windows) }
        'tree'     { return (Invoke-Tree) }
        'click'    { return (Invoke-Click) }
        'window'   { return (Invoke-Window) }
        'setText'  { return (Invoke-SetText) }
        'getText'  { return (Invoke-GetText) }
        'keys'     { return (Invoke-Keys) }
        'typeText' { return (Invoke-TypeText) }
        default    { Fail 'BAD_ARGS' ("unknown action: " + $action) }
    }
}

if ($Server) {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::Out.WriteLine('{"ready":true}')
    [Console]::Out.Flush()
    while ($true) {
        $line = $null
        try { $line = [Console]::In.ReadLine() } catch { break }
        if ($null -eq $line) { break }
        if ($line.Trim() -eq '') { continue }
        $outObj = $null
        $reqId = $null
        try {
            $req = $line | ConvertFrom-Json
            if ($req.PSObject.Properties['id']) { $reqId = $req.id }
            $outObj = Invoke-Request $req
        } catch {
            $outObj = Format-Error $_.Exception
        }
        if ($null -ne $reqId) { $outObj['id'] = $reqId }
        $json = $outObj | ConvertTo-Json -Depth 12 -Compress
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    }
    exit 0
}

try {
    $rawArgs = [System.IO.File]::ReadAllText($ArgsFile, [System.Text.Encoding]::UTF8)
    $req = $rawArgs | ConvertFrom-Json
    $res = Invoke-Request $req
    $json = $res | ConvertTo-Json -Depth 12 -Compress
    [System.IO.File]::WriteAllText($ResultFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    exit 0
} catch {
    $e = Format-Error $_.Exception
    try { [System.IO.File]::WriteAllText($ResultFile, ($e | ConvertTo-Json -Depth 4 -Compress), (New-Object System.Text.UTF8Encoding($false))) } catch {}
    exit 1
}
