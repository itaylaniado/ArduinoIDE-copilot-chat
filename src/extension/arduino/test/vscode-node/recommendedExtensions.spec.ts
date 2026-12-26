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

const ide = vi.hoisted(() => ({
	site: new Map<string, Buffer>(),
	installed: [] as { id: string }[],
	messages: [] as string[],
	labels: [] as (string | undefined)[],
	deployed: [] as { name: string; content: Buffer }[],
	onInstall: (): void => { },
}));
vi.mock('vscode', async () => {
	const { readFileSync } = await import('fs');
	const { basename } = await import('path');
	const show = async (message: string) => { ide.messages.push(message); };
	return {
		commands: {
			registerCommand: () => ({ dispose() { } }),
			executeCommand: async (_id: string, uri: { fsPath: string }) => {
				ide.deployed.push({ name: basename(uri.fsPath), content: readFileSync(uri.fsPath) });
				ide.onInstall();
			},
		},
		extensions: { get all() { return ide.installed; } },
		window: {
			showInformationMessage: show, showErrorMessage: show,
			showQuickPick: async (items: { description?: string }[]) => { ide.labels = items.map(i => i.description); return items[0]; },
			withProgress: (_: object, task: () => Promise<void>) => task(),
		},
		ProgressLocation: { Notification: 15 },
		Uri: { file: (fsPath: string) => ({ fsPath }) },
	};
});
vi.mock('../../services/vscode-node/httpsClient', () => {
	class HttpStatusError extends Error {
		constructor(readonly status: number) { super(); }
	}
	return {
		HttpStatusError,
		download: async (url: string) => {
			const file = ide.site.get(new URL(url).pathname);
			if (!file) {
				throw new HttpStatusError(404);
			}
			return file;
		},
	};
});

import { parseRecommendations } from '../../recommend/common/recommendations';
import { RecommendedExtensionsService } from '../../recommend/vscode-node/recommendedExtensionsService';

const entry = { id: 'Teacher.flowchart', name: 'Flowchart', description: '', version: '0.0.3', sha256: 'a'.repeat(64) };

describe('list of recommended extensions', () => {
	it('leaves out entries that are not valid', () => {
		const bad = [null, 'x', { ...entry, id: '../../x' }, { ...entry, id: 'a.b/c' }, { ...entry, version: 'latest' }, { ...entry, sha256: '' }, { ...entry, name: 5 }, { ...entry, id: 'teacher.FLOWCHART' }];
		expect(parseRecommendations(JSON.stringify({ extensions: [entry, ...bad] }))).toEqual([entry]);
		expect(() => parseRecommendations('[]')).toThrow();
	});
});

// `zip` is not part of Windows
describe.skipIf(process.platform === 'win32')('RecommendedExtensionsService', () => {
	let dir: string;
	let service: RecommendedExtensionsService;

	const publish = (manifest: object, change: Partial<typeof entry> = {}) => {
		fs.mkdirSync(path.join(dir, 'extension'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'extension', 'package.json'), JSON.stringify(manifest));
		execFileSync('zip', ['-qr', 'x.vsix', 'extension'], { cwd: dir });
		const vsix = fs.readFileSync(path.join(dir, 'x.vsix'));
		ide.site.set('/copilot/extensions/teacher.flowchart.vsix', vsix);
		ide.site.set('/copilot/extensions.json', Buffer.from(JSON.stringify({ extensions: [{ ...entry, sha256: createHash('sha256').update(vsix).digest('hex'), ...change }] })));
		return vsix;
	};
	const manifest = { publisher: 'teacher', name: 'flowchart', version: '0.0.3' };

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'txp-recommend-'));
		Object.assign(ide, { site: new Map(), installed: [], messages: [], deployed: [], onInstall: () => ide.installed.push({ id: 'teacher.flowchart' }) });
		service = new RecommendedExtensionsService();
	});
	afterEach(() => {
		service.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('has nothing to show until the list is on the site', async () => {
		const changed = vi.fn();
		service.onDidChange(changed);
		await service.refresh();
		expect([service.count, changed.mock.calls.length]).toEqual([0, 0]);
		publish(manifest);
		await service.refresh();
		await service.refresh();
		expect([service.count, changed.mock.calls.length]).toEqual([1, 1]);
	});

	it('installs the picked extension once', async () => {
		const vsix = publish(manifest);
		await service.pick();
		expect(ide.deployed).toEqual([{ name: 'teacher.flowchart.vsix', content: vsix }]);
		expect(ide.messages[0]).toContain('הותקן ומוכן');
		await service.pick();
		expect(ide.labels).toEqual(['✓ מותקן']);
		expect(ide.deployed).toHaveLength(1);
	});

	it.each<[string, object, Partial<typeof entry>]>([
		['a damaged file', manifest, { sha256: 'b'.repeat(64) }],
		['another extension', { ...manifest, name: 'other' }, {}],
		['another version', { ...manifest, version: '0.0.4' }, {}],
	])('does not install %s', async (_name, content, change) => {
		publish(content, change);
		await service.pick();
		expect(ide.deployed).toEqual([]);
		expect(ide.messages[0]).toContain('לא הותקן');
	});
});
