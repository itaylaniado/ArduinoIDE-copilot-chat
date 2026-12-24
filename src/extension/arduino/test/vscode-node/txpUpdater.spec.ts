/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ answer: undefined as string | undefined, messages: [] as string[] }));
vi.mock('vscode', () => {
	const show = async (message: string) => {
		ui.messages.push(message);
		return ui.answer;
	};
	return {
		commands: { registerCommand: () => ({ dispose() { } }) },
		window: { showInformationMessage: show, showWarningMessage: show, showErrorMessage: show, withProgress: (_: object, task: () => Promise<void>) => task() },
		ProgressLocation: { Notification: 15 },
	};
});

import { isNewerVersion, parseRelease } from '../../update/common/release';
import { TxpUpdater } from '../../update/vscode-node/txpUpdater';

describe('release info', () => {
	it('compares versions as numbers', () => {
		expect(isNewerVersion('1.10.0', '1.9.9')).toBe(true);
		expect(isNewerVersion('1.1.0', '1.1.0')).toBe(false);
		expect(isNewerVersion('1.0.9', '1.1.0')).toBe(false);
	});

	it('rejects anything unexpected', () => {
		for (const text of ['<html>', 'null', '{}', '{"version":"1.1","sha256":"x"}']) {
			expect(() => parseRelease(text)).toThrow();
		}
	});
});

// `zip` is not part of Windows
describe.skipIf(process.platform === 'win32')('TxpUpdater', () => {
	let ide: string;
	let unpacked: string;
	let published: { version: string; vsix: Buffer; sha256: string };
	let requests: string[];
	let state: Map<string, unknown>;
	let updater: TxpUpdater;

	const createFiles = (dir: string, version: string, code: string) => {
		fs.mkdirSync(path.join(dir, 'extension', 'dist'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'extension', 'package.json'), JSON.stringify({ name: 'txp-copilot', version }));
		fs.writeFileSync(path.join(dir, 'extension', 'dist', 'extension.js'), code);
	};
	const publish = (version: string, code: string, extra?: string) => {
		const dir = fs.mkdtempSync(path.join(ide, 'build-'));
		createFiles(dir, version, code);
		if (extra) {
			fs.writeFileSync(path.join(dir, 'extension', extra), 'extra');
		}
		execFileSync('zip', ['-qr', 'out.vsix', 'extension'], { cwd: dir });
		const vsix = fs.readFileSync(path.join(dir, 'out.vsix'));
		published = { version, vsix, sha256: createHash('sha256').update(vsix).digest('hex') };
	};
	const installed = () => fs.readFileSync(path.join(unpacked, 'extension', 'dist', 'extension.js'), 'utf8');
	const vsix = () => fs.readFileSync(path.join(ide, 'plugins', 'txp-copilot.vsix'));

	beforeEach(() => {
		ide = fs.mkdtempSync(path.join(os.tmpdir(), 'txp-update-'));
		unpacked = path.join(ide, 'deployedPlugins', 'txp-copilot');
		createFiles(unpacked, '1.1.0', 'old');
		fs.mkdirSync(path.join(ide, 'plugins'));
		fs.writeFileSync(path.join(ide, 'plugins', 'txp-copilot.vsix'), 'old vsix');
		publish('1.2.0', 'new'.repeat(1000), 'added.txt');
		ui.answer = 'לעדכן';
		ui.messages = [];
		requests = [];
		state = new Map();
		const globalState = { get: (k: string, d: unknown) => state.get(k) ?? d, update: async (k: string, v: unknown) => { state.set(k, v); } };
		updater = new TxpUpdater({ extensionPath: path.join(unpacked, 'extension'), globalState: globalState as never }, async url => {
			requests.push(url);
			return url.endsWith('latest.json') ? Buffer.from(JSON.stringify({ version: published.version, sha256: published.sha256 })) : published.vsix;
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		updater.dispose();
		fs.rmSync(ide, { recursive: true, force: true });
	});

	it('replaces the .vsix and the unpacked files after the student agrees', async () => {
		await updater.check();
		expect(installed()).toBe('new'.repeat(1000));
		expect(fs.existsSync(path.join(unpacked, 'extension', 'added.txt'))).toBe(true);
		expect(vsix().equals(published.vsix)).toBe(true);
		expect(ui.messages.at(-1)).toContain('עודכן לגרסה 1.2.0');
		// Until the restart the old code still runs, but it must not offer the same update again.
		ui.messages = [];
		await updater.check(true);
		expect(ui.messages).toEqual([expect.stringContaining('TXP Copilot מעודכן (גרסה 1.2.0).')]);
	});

	it('downloads nothing without permission, and asks again the next day or for a newer version', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: 0 });
		ui.answer = undefined;
		await updater.check();
		await updater.check();
		expect(ui.messages).toHaveLength(1);
		vi.setSystemTime(21 * 60 * 60 * 1000);
		await updater.check();
		expect(ui.messages).toHaveLength(2);
		publish('1.3.0', 'newer');
		await updater.check();
		expect(ui.messages).toHaveLength(3);
		expect(new Set(requests)).toEqual(new Set(['https://txpclass.com/copilot/latest.json']));
		expect(installed()).toBe('old');
	});

	it('finds a version published while the IDE is open, without being asked', async () => {
		const newer = published;
		publish('1.1.0', 'same');
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
		updater.checkAutomatically();
		vi.advanceTimersByTime(15_000);
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await new Promise(resolve => setImmediate(resolve));
		expect(ui.messages).toEqual([]);
		published = newer;
		vi.advanceTimersByTime(60 * 60 * 1000);
		vi.useRealTimers();
		await vi.waitFor(() => expect(ui.messages.at(-1)).toContain('עודכן לגרסה 1.2.0'));
	});

	it('is silent when there is nothing new or no connection', async () => {
		publish('1.1.0', 'same');
		await updater.check();
		updater.dispose();
		const offline = new TxpUpdater({ extensionPath: path.join(unpacked, 'extension'), globalState: { get: () => 0, update: async () => { } } as never }, async () => { throw new Error('offline'); });
		await offline.check();
		offline.dispose();
		expect(ui.messages).toEqual([]);
	});

	it.each([
		['the checksum is wrong', () => { published.sha256 = '0'.repeat(64); }],
		['the package is another version', () => { publish('9.9.9', 'x'); published.version = '1.2.0'; }],
	])('keeps the old version when %s', async (_name, damage) => {
		damage();
		await updater.check();
		expect(installed()).toBe('old');
		expect(vsix().toString()).toBe('old vsix');
		expect(ui.messages.at(-1)).toContain('לא עודכן');
	});

	it('puts everything back when a file cannot be written', async () => {
		// A file where the new version needs a folder
		const dir = fs.mkdtempSync(path.join(ide, 'build-'));
		createFiles(dir, '1.2.0', 'new');
		fs.mkdirSync(path.join(dir, 'extension', 'zz'));
		fs.writeFileSync(path.join(dir, 'extension', 'zz', 'file'), 'x');
		execFileSync('zip', ['-qr', 'out.vsix', 'extension'], { cwd: dir });
		const blocked = fs.readFileSync(path.join(dir, 'out.vsix'));
		published = { version: '1.2.0', vsix: blocked, sha256: createHash('sha256').update(blocked).digest('hex') };
		fs.mkdirSync(path.join(unpacked, 'extension', 'zz'), { mode: 0o555 });
		await updater.check();
		expect(ui.messages.at(-1)).toContain('לא עודכן');
		expect(installed()).toBe('old');
		expect(vsix().toString()).toBe('old vsix');
	});

	it('does nothing when it runs from another place', async () => {
		fs.rmSync(path.join(ide, 'plugins', 'txp-copilot.vsix'));
		await updater.check();
		expect(requests).toEqual([]);
	});
});
