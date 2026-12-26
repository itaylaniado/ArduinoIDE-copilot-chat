/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createServiceIdentifier } from '../../../../util/common/services';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { download, HttpStatusError } from '../../services/vscode-node/httpsClient';
import { rtl } from '../../txp/common/rtl';
import { readZip } from '../../update/vscode-node/zip';
import { fileNameOf, isSameId, parseRecommendations, Recommendation } from '../common/recommendations';

export const RECOMMENDED_EXTENSIONS_COMMAND = 'txp.recommendedExtensions';

/** Fixed on purpose, like the update address: a setting must not decide where code is installed from. */
const LIST_URL = 'https://txpclass.com/copilot/extensions.json';
const FILES_URL = 'https://txpclass.com/copilot/extensions/';
/** Arduino IDE has no screen for this, but the command is there. It installs a local .vsix file without a restart. */
const INSTALL_COMMAND = 'workbench.extensions.installExtension';
const STARTUP_DELAY_MS = 5_000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const SHOW_UP_TIMEOUT_MS = 10_000;

export interface IRecommendedExtensionsService {
	readonly _serviceBrand: undefined;
	/** The number of extensions in the list changed. */
	readonly onDidChange: Event<void>;
	readonly count: number;
}

export const IRecommendedExtensionsService = createServiceIdentifier<IRecommendedExtensionsService>('IRecommendedExtensionsService');

/** For the full extension, which is not for students. */
export class NoRecommendedExtensionsService implements IRecommendedExtensionsService {
	declare _serviceBrand: undefined;
	readonly onDidChange = Event.None;
	readonly count = 0;
}

/** Lets the student install extensions that the teacher picked. There is nothing to see until the list is on the site. */
export class RecommendedExtensionsService extends Disposable implements IRecommendedExtensionsService {
	declare _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;
	private _list: readonly Recommendation[] = [];
	private readonly _installing = new Set<string>();

	constructor() {
		super();
		this._register(vscode.commands.registerCommand(RECOMMENDED_EXTENSIONS_COMMAND, () => this.pick()));
		const start = setTimeout(() => void this.refresh(), STARTUP_DELAY_MS);
		const repeat = setInterval(() => void this.refresh(), CHECK_EVERY_MS);
		this._register({
			dispose: () => {
				clearTimeout(start);
				clearInterval(repeat);
			}
		});
	}

	get count(): number {
		return this._list.length;
	}

	async refresh(): Promise<void> {
		const before = this.count;
		try {
			this._list = parseRecommendations((await download(LIST_URL)).toString('utf8'));
		} catch (err) {
			if (err instanceof HttpStatusError && err.status === 404) {
				this._list = [];
			} else {
				console.warn('[RecommendedExtensions] Could not read the list:', err); // Keep the list that worked last time
			}
		}
		if (this.count !== before) {
			this._onDidChange.fire();
		}
	}

	async pick(): Promise<void> {
		await this.refresh();
		if (this.count === 0) {
			vscode.window.showInformationMessage(rtl('עדיין אין תוספים מומלצים.'));
			return;
		}
		const items = this._list.map(extension => ({
			label: extension.name,
			description: isInstalled(extension.id) ? '✓ מותקן' : undefined,
			detail: extension.description,
			extension,
		}));
		const picked = await vscode.window.showQuickPick(items, { placeHolder: 'איזה תוסף להתקין?', matchOnDetail: true });
		if (!picked) {
			return;
		}
		const { extension } = picked;
		if (isInstalled(extension.id)) {
			vscode.window.showInformationMessage(rtl(`${extension.name} כבר מותקן.`));
		} else if (!this._installing.has(extension.id)) {
			this._installing.add(extension.id);
			try {
				await this._install(extension);
			} finally {
				this._installing.delete(extension.id);
			}
		}
	}

	private async _install(extension: Recommendation): Promise<void> {
		let isRunning = false;
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: rtl(`מתקין את ${extension.name}…`) }, async () => {
				const vsix = await download(`${FILES_URL}${fileNameOf(extension.id)}?v=${extension.version}`);
				checkPackage(vsix, extension);
				const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'txp-extension-'));
				try {
					const file = path.join(dir, fileNameOf(extension.id));
					await fs.promises.writeFile(file, vsix);
					await vscode.commands.executeCommand(INSTALL_COMMAND, vscode.Uri.file(file));
					isRunning = await waitUntilInstalled(extension.id);
				} finally {
					await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { });
				}
			});
		} catch (err) {
			vscode.window.showErrorMessage(rtl(`${extension.name} לא הותקן. ${err instanceof Error ? err.message : String(err)}`));
			return;
		}
		vscode.window.showInformationMessage(rtl(isRunning
			? `${extension.name} הותקן ומוכן לשימוש.`
			: `${extension.name} הותקן. סגרו את Arduino IDE לגמרי ופתחו אותו שוב כדי להשתמש בו.`));
	}
}

/** Throws unless the file is exactly the extension in the list. */
function checkPackage(vsix: Buffer, { id, version, sha256 }: Recommendation): void {
	if (createHash('sha256').update(vsix).digest('hex') !== sha256) {
		throw new Error('ההורדה לא הושלמה, או שהרשימה מתעדכנת ממש עכשיו. נסו שוב בעוד 10 דקות.');
	}
	const manifest = JSON.parse(readZip(vsix).get('extension/package.json')?.toString('utf8') ?? '{}') as { publisher?: string; name?: string; version?: string };
	if (!isSameId(`${manifest.publisher}.${manifest.name}`, id) || manifest.version !== version) {
		throw new Error('הקובץ באתר הוא לא התוסף שמופיע ברשימה.');
	}
}

function isInstalled(id: string): boolean {
	return vscode.extensions.all.some(extension => isSameId(extension.id, id));
}

/** The command finishes before the extension is loaded. */
async function waitUntilInstalled(id: string): Promise<boolean> {
	for (const end = Date.now() + SHOW_UP_TIMEOUT_MS; Date.now() < end;) {
		if (isInstalled(id)) {
			return true;
		}
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	return false;
}
