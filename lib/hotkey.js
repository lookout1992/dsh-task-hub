/**
 * Windows quick-add hotkey helper (optional resident sidecar).
 *
 * `helper/QuickAddHotkey.exe` registers the system-wide hotkey (default
 * Ctrl+Alt+N), focuses the DSH desktop window, and sends F13 — client.js
 * listens for F13 at document level and opens the new-task drawer. No app
 * binds F13 by default, so the signal key never collides.
 *
 * The Host's only job here is launching the exe and letting it live:
 *   - child_process.spawn = CreateProcess, deliberately NOT ShellExecute,
 *     so SmartScreen never intercepts the unsigned helper binary.
 *   - The exe guards itself with a single-instance mutex, so every DSH
 *     start can re-attempt the launch harmlessly.
 *   - We never kill the child: it survives a DSH restart/exit on purpose,
 *     so the hotkey stays armed and can cold-start DSH via dsh://open.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Absolute path of the helper exe that ships beside this module
 * (`<plugin>/helper/QuickAddHotkey.exe`), derived from a module URL so the
 * resolution works from the installed plugin location without config.
 * @param {string | URL} [moduleUrl] - this module's URL (overridable for tests).
 * @returns {string} absolute exe path.
 */
export function resolveHelperExe(moduleUrl = import.meta.url) {
	return fileURLToPath(new URL('../helper/QuickAddHotkey.exe', moduleUrl))
}

/**
 * Whether the helper should be launched: config `quickAddHelper: false`
 * opts out; otherwise the exe must exist on disk (colleagues who never
 * compiled it simply skip this feature).
 * @param {object} config - row config.
 * @param {string} exePath - candidate exe path.
 * @returns {boolean} start it or not.
 */
export function shouldStartHelper(config, exePath) {
	if (config?.quickAddHelper === false) return false
	if (typeof exePath !== 'string' || exePath.length === 0) return false
	return existsSync(exePath)
}

/**
 * Launch the helper once. Never throws — a broken sidecar must not fail
 * the plugin row. Returns the child process, or null when nothing started.
 * @param {{exePath: string, logger?: object}} options
 * @returns {import('node:child_process').ChildProcess | null}
 */
export function startHelper({ exePath, logger }) {
	try {
		const child = spawn(exePath, [], { stdio: 'ignore', windowsHide: true })
		child.once('error', (error) => {
			logger?.warn?.(`task-hub: 快捷键助手启动失败（${exePath}）：${error instanceof Error ? error.message : String(error)}`)
		})
		// Detach from the parent's lifetime: the helper outlives this plugin row.
		child.unref()
		return child
	} catch (error) {
		logger?.warn?.(`task-hub: 快捷键助手启动失败（${exePath}）：${error instanceof Error ? error.message : String(error)}`)
		return null
	}
}
