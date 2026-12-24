# Changelog

## [0.2.0] — 2026-12-23

### Changed
- **Persistent PowerShell engine.** One `win-ui.ps1 -Server` process per plugin instance; `Add-Type` and UIAutomationClient load once; requests/results travel as newline-delimited JSON on stdin/stdout. Warm `win_windows` ≈ 56 ms vs ≈ 714 ms for the old spawn-per-call mode.
- Requests are queued in Node; timeout / `AbortSignal` kills the engine and the next call respawns it; plugin disposal kills the engine.
- `win_uia_tree` now reports `scanLimited` when the `maxScan` budget (default 4000) is hit.

### Added
- **UIA-side filtering.** Exact `name` / `controlType` / `automationId` predicates are sent to UIA as `PropertyCondition` / `AndCondition`; `win_uia_tree {controlType:"Button"}` on the QQ main window scans 43 candidates instead of 647.
- **`denyProcessNames`** safety list (default: consent, logonui, lsass, winlogon, csrss, smss, services, lsaiso, memcompression, registry, system). Input-injecting tools return `FORBIDDEN_PROCESS` for those targets. Configurable.
- **`requireEditableFocus`** guard for `win_type_text`: refuses Ctrl+V unless the focused control looks editable (Edit/Document/ComboBox, class name contains EDIT, or ValuePattern available); otherwise `NOT_EDITABLE_FOCUS`.
- **Structured error codes**: BAD_ARGS, NO_WINDOW, INVALID_HANDLE, NOT_FOUND, NOT_FOREGROUND, MINIMIZED, NOT_CLICKABLE, NOT_EDITABLE, NOT_EDITABLE_FOCUS, FORBIDDEN_PROCESS, CLIPBOARD_FAILED, TIMEOUT, ABORTED, ENGINE_*, INTERNAL. Message format `CODE: message`; `Error.code` is set.
- Tests: `tests/smoke.mjs`, `tests/ui-flow.mjs`, `tests/safety.mjs`, `tests/bench.mjs`; docs: architecture flowchart, mind map, 3D interactive view in `docs/`.

### Fixed
- Clipboard backup now snapshots **all formats** (text, images, file lists …) into a self-contained `DataObject` and restores it; a text-only fallback is used if snapshot restore fails, with a `warning`.
- Click centers use `Math.Floor` instead of banker's rounding.
- `win_uia_tree` returns full `name` / `className` / `automationId` values; only the rendered text is truncated for display.
- Removed the unused `diag`/`Note` plumbing.
- `ControlType` name lookup no longer relies on reflection over static properties.

## [0.1.0] — 2026-12-22

- First usable release: 8 `win_*` tools over UI Automation + Win32 input / window messages, `win-ui.ps1` one-shot engine, locale/icon metadata, Windows PowerShell 5.1 + .NET UIAutomationClient only (no third-party packages).
