/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** The newest student package, as published in latest.json by script/txp/release.sh. */
export interface Release {
	readonly version: string;
	readonly sha256: string;
}

export function parseRelease(text: string): Release {
	const data = JSON.parse(text) as Partial<Release> | null;
	if (typeof data?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(data.version) || typeof data.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(data.sha256)) {
		throw new Error('latest.json is not valid.');
	}
	return { version: data.version, sha256: data.sha256 };
}

export function isNewerVersion(candidate: string, current: string): boolean {
	const a = candidate.split('.').map(Number);
	const b = current.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) {
			return a[i] > b[i];
		}
	}
	return false;
}
