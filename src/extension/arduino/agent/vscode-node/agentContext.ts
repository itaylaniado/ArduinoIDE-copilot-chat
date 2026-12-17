/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure prompt/history helpers for the Arduino agent (unit-testable, no VS Code dependency).
 */

import { ChatMessageParam } from '../../services/vscode-node/copilotApiService';

export interface SkillSummary {
	readonly id: string;
	readonly name: string;
	readonly description: string;
}

/**
 * The system prompt is intentionally static (no board, port or code) so the provider can cache it
 * across turns. Volatile state goes into a per-turn context block instead.
 */
export function buildSystemPrompt(skills: readonly SkillSummary[]): string {
	const lines = [
		'You are Arduino Copilot, an agent inside Arduino IDE that writes, builds, uploads and tests embedded C++ on real hardware.',
		'',
		'Work like a careful embedded engineer:',
		'- Make minimal edits with replace_in_file (read_file first if unsure of exact text). Use write_file only for new or tiny files.',
		'- After editing code, call compile and fix errors until it builds. Do not upload unless the user asked to run/test on the board.',
		'- To test or calibrate on hardware: upload, serial_connect, then drive the sketch with serial_exchange and measure with serial_capture_stats. Prefer these over reading raw lines.',
		'- Respect the board logic level, pin capabilities and memory limits. On AVR use F() for string literals. Avoid blocking delay() in loop().',
		'- Warn before anything that could damage hardware or move actuators.',
		'- Keep replies short. Do not repeat code you already applied with a tool; summarize the change instead.',
		'',
		'Each user message starts with a <context> block describing the board, port, serial state and sketch files. File contents are included only when new or changed.',
	];
	if (skills.length > 0) {
		lines.push('', 'Skills (call load_skill with the id when relevant):');
		for (const skill of skills) {
			lines.push(`- ${skill.id}: ${skill.description}`);
		}
	}
	return lines.join('\n');
}

export interface SketchFileSnapshot {
	readonly name: string;
	readonly content: string;
}

export interface TurnContextInput {
	readonly boardLine: string;
	readonly port: string | undefined;
	readonly serialLine: string;
	readonly sketchFolder: string | undefined;
	readonly activeFile: string | undefined;
	readonly files: readonly SketchFileSnapshot[];
}

/** Cheap stable string hash (FNV-1a) used to detect file changes between turns. */
export function hashText(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16);
}

/**
 * Builds the per-turn context block. Only files whose content differs from `sentHashes` are inlined,
 * within `budgetChars`; the rest are listed so the model can read_file them.
 */
export function buildTurnContext(input: TurnContextInput, sentHashes: ReadonlyMap<string, string>, budgetChars = 12000): { readonly text: string; readonly inlined: ReadonlyMap<string, string> } {
	const out = [
		'<context>',
		`Board: ${input.boardLine}`,
		`Port: ${input.port ?? 'none'} | Serial: ${input.serialLine}`,
	];
	if (!input.sketchFolder) {
		out.push('Sketch: none open');
		out.push('</context>');
		return { text: out.join('\n'), inlined: new Map() };
	}

	const fileList = input.files.map(f => `${f.name} (${f.content.split('\n').length} lines)`).join(', ');
	out.push(`Sketch folder: ${input.sketchFolder}`);
	out.push(`Files: ${fileList || 'none'}${input.activeFile ? ` | Active: ${input.activeFile}` : ''}`);

	const inlined = new Map<string, string>();
	let budget = budgetChars;
	// Active file first, then the rest in order.
	const ordered = [...input.files].sort((a, b) => (a.name === input.activeFile ? -1 : b.name === input.activeFile ? 1 : 0));
	const skipped: string[] = [];
	for (const file of ordered) {
		const hash = hashText(file.content);
		if (sentHashes.get(file.name) === hash) {
			continue;
		}
		if (file.content.length > budget) {
			skipped.push(file.name);
			continue;
		}
		budget -= file.content.length;
		inlined.set(file.name, hash);
		out.push(`<file name="${file.name}">\n${file.content}\n</file>`);
	}
	if (skipped.length > 0) {
		out.push(`Changed but not shown (too large, use read_file): ${skipped.join(', ')}`);
	}
	out.push('</context>');
	return { text: out.join('\n'), inlined };
}

function messageSize(message: ChatMessageParam): number {
	let size = (message.content ?? '').length;
	if (message.role === 'assistant' && message.tool_calls) {
		for (const call of message.tool_calls) {
			size += call.function.arguments.length + call.function.name.length;
		}
	}
	return size;
}

/**
 * Keep the conversation under `budgetChars`: first shorten old tool results, then drop the oldest
 * whole turns (a turn starts at a user message, so tool call/result pairs are never split).
 * Never touches the last `keepTurns` turns.
 */
export function trimHistory(history: readonly ChatMessageParam[], budgetChars = 60000, keepTurns = 2): ChatMessageParam[] {
	let messages = [...history];
	const total = () => messages.reduce((n, m) => n + messageSize(m), 0);
	if (total() <= budgetChars) {
		return messages;
	}

	const turnStarts = messages.map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0);
	const protectedFrom = turnStarts.length > keepTurns ? turnStarts[turnStarts.length - keepTurns] : 0;

	messages = messages.map((m, i) => {
		if (i < protectedFrom && m.role === 'tool' && m.content.length > 300) {
			return { ...m, content: `${m.content.slice(0, 280)}… [truncated]` };
		}
		if (i < protectedFrom && m.role === 'user' && m.content.includes('<context>')) {
			return { ...m, content: m.content.replace(/<context>[\s\S]*?<\/context>\n*/, '') };
		}
		return m;
	});

	while (total() > budgetChars) {
		const starts = messages.map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0);
		if (starts.length <= keepTurns) {
			break;
		}
		messages = messages.slice(starts[1]);
	}
	return messages;
}
