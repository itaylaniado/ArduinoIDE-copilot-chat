/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What kind of help a student asked for (pure, no VS Code dependency).
 *
 * The model that answers also names the kind, in a hidden mark at the end of its answer. This way no extra
 * request is needed and the question itself never goes into the statistics.
 */

const KINDS = {
	code_edit: 'change, fix or extend code the student already has',
	full_code: 'write a complete program or a complete solution for them',
	code_question: 'explain or debug code without changing it',
	course_question: 'a topic, term or assignment that the course already covered',
	advanced_question: 'a technical topic that the course did not cover yet, or beyond the course',
	not_code: 'anything that is not about code, electronics or the course material',
} as const;

/** `other`: the model did not say. */
export type RequestKind = keyof typeof KINDS | 'other';

const START = '<!--kind:';
const END = '-->';
/** A mark that is longer than this is not ours. */
const MAX_LENGTH = 60;

export const REQUEST_KIND_PROMPT = `### Mark the kind of request
End every final answer with one hidden mark on its own line: ${START}KIND${END}
KIND is the one that fits the student's last message best:
${Object.entries(KINDS).map(([kind, meaning]) => `- ${kind}: ${meaning}`).join('\n')}
The student does not see the mark. Never mention it.

`;

/** Takes the mark out of a streamed answer. */
export class RequestKindFilter {
	private _held = '';
	private _kind: RequestKind | undefined;

	get kind(): RequestKind | undefined {
		return this._kind;
	}

	/** Returns the text to show. Text that may be the start of a mark is held back until it is clear. */
	push(chunk: string): string {
		let text = this._held + chunk;
		let shown = '';
		this._held = '';
		for (let start = text.indexOf(START); start >= 0; start = text.indexOf(START)) {
			const end = text.indexOf(END, start);
			if (end < 0 && text.length - start <= MAX_LENGTH) {
				this._held = text.slice(start);
				return shown + text.slice(0, start);
			}
			if (end < 0 || end - start > MAX_LENGTH) {
				shown += text.slice(0, start + START.length);
				text = text.slice(start + START.length);
				continue;
			}
			const kind = text.slice(start + START.length, end).trim();
			if (Object.prototype.hasOwnProperty.call(KINDS, kind)) {
				this._kind = kind as RequestKind;
			}
			shown += text.slice(0, start);
			text = text.slice(end + END.length);
		}
		for (let length = Math.min(START.length - 1, text.length); length > 0; length--) {
			if (START.startsWith(text.slice(-length))) {
				this._held = text.slice(-length);
				return shown + text.slice(0, -length);
			}
		}
		return shown + text;
	}

	/** The answer is complete: returns what was held back, unless it is a mark that was cut off. */
	end(): string {
		const rest = this._held.startsWith(START) ? '' : this._held;
		this._held = '';
		return rest;
	}
}
