/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/** One line of extensions.json, which script/txp/recommend.ts creates. */
export interface Recommendation {
	/** Publisher and name, e.g. "itaylaniado.arduino-flowchart". */
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly version: string;
	readonly sha256: string;
}

const RULES: Record<keyof Recommendation, RegExp> = {
	id: /^[a-z0-9][\w-]*\.[a-z0-9][\w-]*$/i,
	name: /^.{1,80}$/,
	description: /^.{0,300}$/,
	version: /^\d+\.\d+\.\d+$/,
	sha256: /^[0-9a-f]{64}$/,
};

/** Entries that are not valid are left out, so one mistake does not hide the whole list. */
export function parseRecommendations(text: string): Recommendation[] {
	const list = (JSON.parse(text) as { extensions?: unknown } | null)?.extensions;
	if (!Array.isArray(list)) {
		throw new Error('extensions.json is not valid.');
	}
	const valid = (list as (Partial<Record<keyof Recommendation, unknown>> | null)[]).filter((entry): entry is Recommendation =>
		!!entry && Object.entries(RULES).every(([key, rule]) => {
			const value = entry[key as keyof Recommendation];
			return typeof value === 'string' && rule.test(value);
		}));
	return valid.filter((entry, i) => valid.findIndex(other => isSameId(other.id, entry.id)) === i);
}

export function isSameId(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

/** Has no version, because Arduino IDE names the installed folder after the file. */
export function fileNameOf(id: string): string {
	return `${id.toLowerCase()}.vsix`;
}
