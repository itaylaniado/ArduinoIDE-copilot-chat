/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as https from 'https';

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export class HttpStatusError extends Error {
	constructor(readonly status: number) {
		super(`HTTP ${status}`);
	}
}

/** GET a file, over https only. */
export function download(url: string): Promise<Buffer> {
	return request(url, undefined, 5);
}

/** POST JSON, and follow a redirect with GET like browsers do (Google Apps Script answers that way). */
export function postJson(url: string, body: object): Promise<Buffer> {
	return request(url, JSON.stringify(body), 5);
}

function request(url: string, body: string | undefined, redirects: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		if (new URL(url).protocol !== 'https:') {
			reject(new Error('Only https addresses are allowed.'));
			return;
		}
		const options: https.RequestOptions = {
			method: body === undefined ? 'GET' : 'POST',
			timeout: 30_000,
			headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
		};
		const req = https.request(url, options, res => {
			const status = res.statusCode ?? 0;
			if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
				res.resume();
				resolve(request(new URL(res.headers.location, url).toString(), undefined, redirects - 1));
				return;
			}
			if (status !== 200) {
				res.resume();
				reject(new HttpStatusError(status));
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			res.on('data', (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_DOWNLOAD_BYTES) {
					req.destroy(new Error('The download is too large.'));
					return;
				}
				chunks.push(chunk);
			});
			res.on('error', reject);
			res.on('aborted', () => reject(new Error('The connection was lost.')));
			res.on('end', () => resolve(Buffer.concat(chunks)));
		});
		req.on('timeout', () => req.destroy(new Error('The server did not answer in time.')));
		req.on('error', reject);
		req.end(body);
	});
}
