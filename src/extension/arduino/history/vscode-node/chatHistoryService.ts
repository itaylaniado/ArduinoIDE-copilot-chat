/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createServiceIdentifier } from '../../../../util/common/services';
import { ChatSummary, isChatId, parseChat, SavedChat, serializeChat } from '../common/chatSession';

/** Hidden, so Arduino IDE does not show it as tabs and arduino-cli does not compile it. */
const CHAT_FOLDER = '.txp';

/** Keeps each chat as a JSON file in the `.txp` folder of the open sketch. */
export interface IChatHistoryService {
	readonly _serviceBrand: undefined;
	/** Newest first; empty if no sketch is open. */
	list(): Promise<ChatSummary[]>;
	load(id: string): Promise<SavedChat | undefined>;
	/** Does nothing if no sketch is open. Throws if the sketch folder cannot be written. */
	save(chat: SavedChat): Promise<void>;
}

export const IChatHistoryService = createServiceIdentifier<IChatHistoryService>('IChatHistoryService');

export class ChatHistoryService implements IChatHistoryService {
	declare _serviceBrand: undefined;

	/** Saves run one after the other, so an older version never replaces a newer one. */
	private _lastSave: Promise<void> = Promise.resolve();

	async list(): Promise<ChatSummary[]> {
		const folder = await this._getFolder();
		if (!folder) {
			return [];
		}
		let files: string[];
		try {
			files = await fs.promises.readdir(folder);
		} catch {
			return []; // No chats yet
		}
		const ids = files.filter(f => f.endsWith('.json')).map(f => f.slice(0, -'.json'.length)).filter(isChatId);
		const chats = await Promise.all(ids.map(id => this._read(folder, id)));
		return chats
			.filter(chat => chat !== undefined)
			.map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
			.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
	}

	async load(id: string): Promise<SavedChat | undefined> {
		const folder = await this._getFolder();
		return folder && isChatId(id) ? this._read(folder, id) : undefined;
	}

	save(chat: SavedChat): Promise<void> {
		const text = serializeChat(chat); // Now: the chat may change while an earlier save runs
		const save = this._lastSave.then(() => this._write(chat.id, text));
		this._lastSave = save.catch(() => { });
		return save;
	}

	private async _write(id: string, text: string): Promise<void> {
		const folder = await this._getFolder();
		if (!folder) {
			return;
		}
		// Not recursive: a sketch folder that was deleted or renamed must not come back.
		await fs.promises.mkdir(folder).catch((err: NodeJS.ErrnoException) => {
			if (err.code !== 'EEXIST') {
				throw err;
			}
		});
		// Rename at the end, so closing the IDE in the middle never leaves half a file.
		const file = path.join(folder, `${id}.json`);
		await fs.promises.writeFile(`${file}.tmp`, text, 'utf8');
		await fs.promises.rename(`${file}.tmp`, file);
	}

	private async _read(folder: string, id: string): Promise<SavedChat | undefined> {
		try {
			return parseChat(id, await fs.promises.readFile(path.join(folder, `${id}.json`), 'utf8'));
		} catch {
			return undefined;
		}
	}

	/**
	 * Uses the sketch the window was opened for, not the active editor: that may show a library file,
	 * and chats must not end up in the library's folder.
	 */
	private async _getFolder(): Promise<string | undefined> {
		for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
			const files = await fs.promises.readdir(uri.fsPath).catch(() => []);
			if (files.some(f => f.endsWith('.ino'))) {
				return path.join(uri.fsPath, CHAT_FOLDER);
			}
		}
		return undefined;
	}
}
