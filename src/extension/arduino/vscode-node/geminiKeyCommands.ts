/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { DisposableStore, IDisposable } from '../../../util/vs/base/common/lifecycle';
import { IChatModelService } from '../services/common/chatModelService';
import { AUTO_MODEL_ID } from '../services/common/copilotModels';
import { isGeminiKeyModel } from '../services/common/geminiModels';
import { IGeminiApiService } from '../services/vscode-node/geminiApiService';

export const SET_GEMINI_KEY_COMMAND = 'arduinoCopilot.setGeminiKey';
export const REMOVE_GEMINI_KEY_COMMAND = 'arduinoCopilot.removeGeminiKey';

const GET_KEY_URL = 'https://aistudio.google.com/apikey';

export function registerGeminiKeyCommands(gemini: IGeminiApiService, chat: IChatModelService, refreshModels: () => Promise<void>): IDisposable {
	const store = new DisposableStore();
	store.add(vscode.commands.registerCommand(SET_GEMINI_KEY_COMMAND, () => setKey(gemini, chat, refreshModels)));
	store.add(vscode.commands.registerCommand(REMOVE_GEMINI_KEY_COMMAND, async () => {
		await gemini.removeKey();
		if (isGeminiKeyModel(chat.getSelectedModel())) {
			await chat.setSelectedModel(AUTO_MODEL_ID);
		}
		await refreshModels();
		vscode.window.showInformationMessage('Gemini API key removed from this computer.');
	}));
	return store;
}

async function setKey(gemini: IGeminiApiService, chat: IChatModelService, refreshModels: () => Promise<void>): Promise<void> {
	const paste: vscode.QuickPickItem = { label: 'I have a Gemini API key', description: 'Paste it in the next step' };
	const create: vscode.QuickPickItem = { label: 'Get a key from Google AI Studio', description: 'Opens your browser' };
	const choice = await vscode.window.showQuickPick([paste, create], {
		placeHolder: 'Google requires you to be 18 or older. With a free key, it may use your chats and code to improve its products',
		ignoreFocusOut: true,
	});
	if (!choice) {
		return;
	}
	if (choice === create || choice.label === create.label) {
		await vscode.env.openExternal(vscode.Uri.parse(GET_KEY_URL));
	}
	const key = await vscode.window.showInputBox({
		prompt: 'Paste your Gemini API key. It is saved in secure storage on this computer and sent only to Google.',
		placeHolder: 'Gemini API key',
		password: true,
		ignoreFocusOut: true,
	});
	if (!key?.trim()) {
		return;
	}
	try {
		const [model] = await gemini.setKey(key);
		await chat.setSelectedModel(model.id);
		await refreshModels();
		vscode.window.showInformationMessage(`Gemini key saved. Chat now uses ${model.name}.`);
	} catch (err) {
		vscode.window.showErrorMessage(`Could not save the Gemini key. ${err instanceof Error ? err.message : String(err)}`);
	}
}
