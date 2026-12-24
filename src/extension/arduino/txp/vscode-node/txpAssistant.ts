/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { AgentTool } from '../../agent/vscode-node/agentTools';
import { ToolDefinition } from '../../services/common/chatMessages';
import { IStatsService } from '../../stats/vscode-node/statsService';
import { ITxpCourseService } from './txpCourseService';
import { TxpLesson } from '../common/txpParsing';

export const TXP_OPEN_SUMMARIES_COMMAND = 'txp.openSummaries';

/** Where the summaries viewer opens. */
export type TxpSummariesMode = 'split' | 'main';

export interface TxpOpenSummariesArgs {
	readonly lesson?: number;
	readonly section?: string;
	/** A full course-site URL to show (e.g. the circuit editor); wins over lesson/section. */
	readonly url?: string;
	readonly mode?: TxpSummariesMode;
}

export const SEARCH_COURSE_SUMMARIES_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'search_course_summaries',
		description: 'Search the TXP course lesson summaries (txpclass.com, written in Hebrew) and return the matching sections with their text and links. ' +
			'Call this whenever the student asks about a subject, term, example, assignment or anything "we learned in class", before answering from general knowledge. ' +
			'Queries can be in Hebrew or English; using both (e.g. "נגד פול-אפ INPUT_PULLUP") improves results.',
		parameters: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					description: 'Keywords to look for, Hebrew and/or English.'
				},
				lesson: {
					type: 'number',
					description: 'Optional lesson number to search only inside that lesson.'
				}
			},
			required: ['query']
		}
	}
};

export const OPEN_COURSE_SUMMARY_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'open_course_summary',
		description: 'Open a TXP lesson summary for the student inside the IDE, next to their code. Use it when the student asks to see / open / read a lesson, or when pointing them to a specific section is the best answer.',
		parameters: {
			type: 'object',
			properties: {
				lesson: {
					type: 'number',
					description: 'Lesson number to open.'
				},
				section: {
					type: 'string',
					description: 'Optional section id (anchor) inside the lesson, as returned by search_course_summaries.'
				}
			},
			required: ['lesson']
		}
	}
};

export const TXP_TOOLS: readonly ToolDefinition[] = [SEARCH_COURSE_SUMMARIES_TOOL, OPEN_COURSE_SUMMARY_TOOL];

function formatLessonList(lessons: readonly TxpLesson[], course: ITxpCourseService): string {
	return lessons
		.map(l => `- Lesson ${l.n}: ${l.title}${l.deck ? ' (slides only, no written summary yet)' : ''} - ${course.getLessonUrl(l.n)}`)
		.join('\n');
}

/**
 * The TXP part of the system prompt: the teacher's weekly course.txt, verbatim, plus how the IDE
 * integration works. Returns `undefined` when the TXP mode is off.
 */
export async function buildTxpSystemPrompt(course: ITxpCourseService): Promise<string | undefined> {
	if (!course.isEnabled()) {
		return undefined;
	}
	const [courseText, lessons] = await Promise.all([course.getCourseContext(), course.getLessons()]);
	const snapshot = course.getSnapshot();

	let prompt = `You are the TXP course assistant, embedded in the student's Arduino IDE.\n` +
		`The student is enrolled in the TXP physical computing course. Help them the way the course asks you to.\n\n`;

	if (courseText) {
		prompt += `### Course context (from ${snapshot.siteUrl}course.txt, updated by the teacher every week. Follow it; it overrides the generic guidelines further below)\n` +
			`<course_context>\n${courseText.trim()}\n</course_context>\n\n`;
	} else {
		prompt += `### Course context\nThe course context file could not be downloaded (the student may be offline). ` +
			`Assume a beginner who knows only basic Arduino (pinMode, digitalWrite, digitalRead, analogRead, delay, if, variables, Servo). ` +
			`Keep code short and explain it in plain Hebrew.\n\n`;
	}

	if (lessons.length > 0) {
		prompt += `### Lesson summaries available on the course site\n${formatLessonList(lessons, course)}\n\n`;
	}

	prompt += `### Using the lesson summaries inside the IDE\n` +
		`- When the student asks about a subject, a term, or "what we did in class", call \`search_course_summaries\` first and base the answer on what the summary says. ` +
		`Use the course's own words and examples, and cite the lesson and section as a markdown link (e.g. [שיעור 4 · כפתורים](${course.getLessonUrl(4)})).\n` +
		`- If the summaries do not cover it, say so in one sentence and then answer briefly within what the student already knows.\n` +
		`- When the student wants to see a lesson, or the summary explains it better than you could, call \`open_course_summary\` to open it next to their code.\n` +
		`- The IDE tools (replace_in_file, write_file, compile, upload) work on the student's real sketch; prefer explaining the change before editing, as the course asks.\n\n`;

	return prompt;
}

/**
 * Run a TXP tool call. Returns the tool result text to send back to the model,
 * or `undefined` when the call is not a TXP tool.
 */
export async function executeTxpTool(course: ITxpCourseService, name: string, rawArgs: string, stats?: IStatsService): Promise<string | undefined> {
	if (name !== SEARCH_COURSE_SUMMARIES_TOOL.function.name && name !== OPEN_COURSE_SUMMARY_TOOL.function.name) {
		return undefined;
	}
	let args: { query?: string; lesson?: number; section?: string };
	try {
		args = JSON.parse(rawArgs || '{}');
	} catch {
		return 'Error: the tool arguments were not valid JSON.';
	}

	if (name === SEARCH_COURSE_SUMMARIES_TOOL.function.name) {
		const query = (args.query ?? '').trim();
		if (!query) {
			return 'Error: query is required.';
		}
		const hits = await course.searchSummaries(query, typeof args.lesson === 'number' ? args.lesson : undefined);
		if (hits.length === 0) {
			return `No section of the lesson summaries matched "${query}". Try other words (Hebrew or English), or answer from the course context.`;
		}
		stats?.record({ event: 'topic', lesson: hits[0].section.lesson, section: hits[0].section.id });
		return hits.map(h => {
			const s = h.section;
			return `## Lesson ${s.lesson} · ${s.title}\nsection id: ${s.id || '(top)'}\nurl: ${course.getLessonUrl(s.lesson, s.id || undefined)}\n\n${h.snippet}`;
		}).join('\n\n---\n\n');
	}

	const lesson = Number(args.lesson);
	if (!Number.isFinite(lesson) || lesson <= 0) {
		return 'Error: lesson must be a positive number.';
	}
	const openArgs: TxpOpenSummariesArgs = { lesson, section: args.section || undefined, mode: 'split' };
	await vscode.commands.executeCommand(TXP_OPEN_SUMMARIES_COMMAND, openArgs);
	return `Opened lesson ${lesson}${args.section ? ` at #${args.section}` : ''} next to the student's code.`;
}

/** The TXP course tools in the agent's tool format (the bridge offers them only while TXP mode is on). */
export function createTxpAgentTools(course: ITxpCourseService, stats?: IStatsService): AgentTool[] {
	const run = async (name: string, args: Readonly<Record<string, unknown>>): Promise<string> =>
		(await executeTxpTool(course, name, JSON.stringify(args), stats)) ?? `Error: unknown tool ${name}.`;
	return [
		{
			definition: SEARCH_COURSE_SUMMARIES_TOOL,
			label: args => `Search lesson summaries${typeof args.query === 'string' ? `: ${args.query}` : ''}`,
			invoke: args => run(SEARCH_COURSE_SUMMARIES_TOOL.function.name, args),
		},
		{
			definition: OPEN_COURSE_SUMMARY_TOOL,
			label: args => `Open lesson ${typeof args.lesson === 'number' ? args.lesson : ''}`.trim(),
			invoke: args => run(OPEN_COURSE_SUMMARY_TOOL.function.name, args),
		},
	];
}
