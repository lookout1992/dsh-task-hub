import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveHelperExe, shouldStartHelper } from '../lib/hotkey.js'

test('resolveHelperExe points at helper/QuickAddHotkey.exe beside the module', () => {
	const url = new URL('file:///D:/some/plugins/task-hub/lib/hotkey.js')
	const path = resolveHelperExe(url)
	assert.match(path, /[\\/]helper[\\/]QuickAddHotkey\.exe$/)
})

test('shouldStartHelper requires the exe to exist unless disabled by config', () => {
	const dir = mkdtempSync(join(tmpdir(), 'th-hotkey-'))
	try {
		const exe = join(dir, 'QuickAddHotkey.exe')
		assert.equal(shouldStartHelper({}, exe), false, 'missing exe → skip')
		writeFileSync(exe, 'stub')
		assert.equal(shouldStartHelper({}, exe), true, 'exe present → start')
		assert.equal(shouldStartHelper(undefined, exe), true, 'no config object → start')
		assert.equal(shouldStartHelper({ quickAddHelper: false }, exe), false, 'explicit opt-out wins')
		assert.equal(shouldStartHelper({}, ''), false, 'empty path → skip')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
