/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { download } from '../../services/vscode-node/httpsClient';
import { rtl } from '../../txp/common/rtl';
import { isNewerVersion, parseRelease, Release } from '../common/release';
import { readZip } from './zip';

export const CHECK_FOR_UPDATES_COMMAND = 'txp.checkForUpdates';

/** Fixed on purpose: a setting inside a sketch must not decide where code is installed from. */
const RELEASE_URL = 'https://txpclass.com/copilot/';
const PACKAGE = 'txp-copilot';
const POSTPONED_KEY = 'txp.postponedUpdate';
const ASK_AGAIN_MS = 20 * 60 * 60 * 1000;
/** The IDE often stays open for days. */
const CHECK_EVERY_MS = 60 * 60 * 1000;
/** Arduino IDE never shows a notification that arrives before its window is ready, it only counts it. */
const STARTUP_DELAY_MS = 15_000;

interface PostponedUpdate {
	readonly version: string;
	readonly at: number;
}

type Download = (url: string) => Promise<Buffer>;

/**
 * Looks for a newer TXP Copilot at every start and every hour, and installs it if the student agrees.
 * After "later" it does not ask about that version again until the next day.
 *
 * Arduino IDE unpacks ~/.arduinoIDE/plugins/txp-copilot.vsix only once, into deployedPlugins, and has no way
 * to update a plugin. So both the .vsix and the unpacked files are replaced here. The files are overwritten in
 * place, because the IDE keeps using that folder for every window until it is closed.
 */
export class TxpUpdater extends Disposable {
	private _busy = false;

	constructor(
		private readonly _context: Pick<vscode.ExtensionContext, 'extensionPath' | 'globalState'>,
		private readonly _download: Download = download
	) {
		super();
		this._register(vscode.commands.registerCommand(CHECK_FOR_UPDATES_COMMAND, () => this.check(true)));
	}

	/** The automatic checks, once the IDE has started. */
	checkAutomatically(): void {
		const start = setTimeout(() => void this.check(), STARTUP_DELAY_MS);
		const repeat = setInterval(() => void this.check(), CHECK_EVERY_MS);
		this._register({
			dispose: () => {
				clearTimeout(start);
				clearInterval(repeat);
			}
		});
	}

	/** @param askedByUser Also report when there is nothing new or the check failed. */
	async check(askedByUser = false): Promise<void> {
		if (this._busy) {
			return;
		}
		this._busy = true;
		try {
			const plugin = await findInstalledPlugin(this._context.extensionPath);
			if (!plugin) {
				if (askedByUser) {
					vscode.window.showInformationMessage(rtl('TXP Copilot לא הותקן בדרך הרגילה, ולכן אי אפשר לעדכן אותו מכאן.'));
				}
				return;
			}
			let release: Release;
			try {
				release = parseRelease((await this._download(`${RELEASE_URL}latest.json`)).toString('utf8'));
			} catch (err) {
				console.warn('[TxpUpdater] Could not check for updates:', err);
				if (askedByUser) {
					vscode.window.showWarningMessage(rtl('לא הצלחתי לבדוק אם יש עדכון. בדקו את החיבור לאינטרנט ונסו שוב.'));
				}
				return;
			}
			const current = await plugin.readVersion();
			if (!isNewerVersion(release.version, current)) {
				if (askedByUser) {
					vscode.window.showInformationMessage(rtl(`TXP Copilot מעודכן (גרסה ${current}).`));
				}
				return;
			}
			const postponed = this._context.globalState.get<PostponedUpdate>(POSTPONED_KEY);
			if (!askedByUser && postponed?.version === release.version && Date.now() - postponed.at < ASK_AGAIN_MS) {
				return;
			}
			const updateNow = 'לעדכן'; // Last, because Arduino IDE highlights the last button
			const answer = await vscode.window.showInformationMessage(rtl(`יש גרסה חדשה של TXP Copilot: ${release.version} (מותקנת ${current}). לעדכן עכשיו?`), 'אחר כך', updateNow);
			if (answer === updateNow) {
				await this._update(plugin, release);
			} else {
				await this._context.globalState.update(POSTPONED_KEY, { version: release.version, at: Date.now() } satisfies PostponedUpdate);
			}
		} finally {
			this._busy = false;
		}
	}

	private async _update(plugin: InstalledPlugin, release: Release): Promise<void> {
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: rtl('מעדכן את TXP Copilot…') }, async () => {
				if (!isNewerVersion(release.version, await plugin.readVersion())) {
					return; // Another window already did it
				}
				// The version in the address avoids an old copy from the web server's cache.
				const vsix = await this._download(`${RELEASE_URL}${PACKAGE}.vsix?v=${release.version}`);
				if (createHash('sha256').update(vsix).digest('hex') !== release.sha256) {
					throw new Error('ההורדה לא הושלמה, או שעדכון מתפרסם ממש עכשיו. נסו שוב בעוד 10 דקות.');
				}
				await plugin.install(vsix, release.version);
			});
		} catch (err) {
			vscode.window.showErrorMessage(rtl(`TXP Copilot לא עודכן, והגרסה הקודמת נשארה. ${err instanceof Error ? err.message : String(err)}`));
			return;
		}
		vscode.window.showInformationMessage(rtl(`TXP Copilot עודכן לגרסה ${release.version}. סגרו את Arduino IDE לגמרי ופתחו אותו שוב כדי להשתמש בה.`));
	}
}

interface InstalledPlugin {
	/** From disk: after an update this is already the new version, although the old one still runs. */
	readVersion(): Promise<string>;
	install(vsix: Buffer, version: string): Promise<void>;
}

/** Undefined unless it runs from the place where the TXP installer puts it. */
async function findInstalledPlugin(extensionPath: string): Promise<InstalledPlugin | undefined> {
	const unpacked = path.dirname(extensionPath);
	const deployed = path.dirname(unpacked);
	const vsixPath = path.join(path.dirname(deployed), 'plugins', `${PACKAGE}.vsix`);
	if (path.basename(extensionPath) !== 'extension' || path.basename(unpacked) !== PACKAGE || path.basename(deployed) !== 'deployedPlugins' || !fs.existsSync(vsixPath)) {
		return undefined;
	}
	return {
		readVersion: async () => (JSON.parse(await fs.promises.readFile(path.join(extensionPath, 'package.json'), 'utf8')) as { version: string }).version,
		install: async (vsix, version) => {
			const files = readZip(vsix);
			const manifest = JSON.parse(files.get('extension/package.json')?.toString('utf8') ?? '{}') as { name?: string; version?: string };
			if (manifest.name !== PACKAGE || manifest.version !== version || !files.has('extension/dist/extension.js')) {
				throw new Error('The downloaded file is not the expected version of TXP Copilot.');
			}
			await replaceFiles(new Map([
				[vsixPath, vsix],
				...[...files].map(([name, data]) => [path.join(unpacked, name), data] as const),
			]));
		},
	};
}

/** Write all files, or put everything back as it was. */
async function replaceFiles(files: ReadonlyMap<string, Buffer>): Promise<void> {
	const previous = new Map<string, Buffer | undefined>();
	for (const file of files.keys()) {
		previous.set(file, await fs.promises.readFile(file).catch((err: NodeJS.ErrnoException) => {
			if (err.code === 'ENOENT') {
				return undefined;
			}
			throw err;
		}));
	}
	const touched: string[] = [];
	try {
		for (const [file, data] of files) {
			touched.push(file);
			await fs.promises.mkdir(path.dirname(file), { recursive: true });
			await fs.promises.writeFile(file, data);
		}
	} catch (err) {
		for (const file of touched) {
			const old = previous.get(file);
			await (old ? fs.promises.writeFile(file, old) : fs.promises.rm(file, { force: true })).catch(() => { });
		}
		throw err;
	}
}
