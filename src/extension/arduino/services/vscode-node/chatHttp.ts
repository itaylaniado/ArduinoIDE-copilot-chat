/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as https from 'https';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { CancellationError } from '../../../../util/vs/base/common/errors';
import { ChatMessageParam, ToolDefinition } from '../common/chatMessages';
import { ChatCompletionResponse, ChatStreamParser } from '../common/chatStreamParser';

export interface ChatStreamRequest {
	readonly url: URL;
	readonly headers: Record<string, string>;
	readonly model: string;
	readonly messages: readonly ChatMessageParam[];
	readonly tools?: readonly ToolDefinition[];
	readonly onText: (text: string) => void;
	readonly token?: CancellationToken;
	/** Name used in connection errors, e.g. "Copilot API". */
	readonly service: string;
	readonly describeError: (status: number, body: string) => string;
}

/** The server answered with an error. `status` is 0 if it gave none. */
export class ChatRequestError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

/** POST an OpenAI-compatible chat request and stream the answer. */
export function streamChatCompletion(request: ChatStreamRequest): Promise<ChatCompletionResponse> {
	const payload = JSON.stringify({
		model: request.model,
		stream: true,
		messages: request.messages,
		tools: request.tools?.length ? request.tools : undefined,
	});

	return new Promise((resolve, reject) => {
		if (request.token?.isCancellationRequested) {
			reject(new CancellationError());
			return;
		}
		let settled = false;
		const settle = (action: () => void) => {
			if (!settled) {
				settled = true;
				cancelListener?.dispose();
				action();
			}
		};
		const fail = (err: Error) => settle(() => reject(err));
		const failConnection = (err: Error) => fail(new Error(`Connection to ${request.service} failed: ${err.message}`));

		const req = https.request(request.url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(payload),
				...request.headers,
			},
		}, res => {
			res.on('error', failConnection);
			const status = res.statusCode ?? 0;
			if (status < 200 || status >= 300) {
				let body = '';
				res.setEncoding('utf8');
				res.on('data', chunk => body += chunk);
				res.on('end', () => fail(new ChatRequestError(status, request.describeError(status, body))));
				return;
			}
			const parser = new ChatStreamParser(text => {
				if (!settled) {
					request.onText(text);
				}
			});
			const finish = () => settle(() => {
				const response = parser.end();
				if (parser.error) {
					reject(new ChatRequestError(parser.errorStatus, `${request.service} stopped with an error: ${parser.error}`));
				} else {
					resolve(response);
				}
			});
			res.on('data', (chunk: Buffer) => {
				parser.push(chunk);
				if (parser.isDone) {
					finish();
				}
			});
			res.on('end', finish);
		});
		req.on('error', failConnection);
		const cancelListener = request.token?.onCancellationRequested(() => {
			req.destroy();
			fail(new CancellationError());
		});
		req.end(payload);
	});
}

/** Minimal JSON request helper (GET/POST). */
export function requestJson(
	method: 'GET' | 'POST',
	url: URL,
	headers: Record<string, string>,
	body?: unknown,
	describeError = (status: number, text: string) => `${url.pathname} returned HTTP ${status}: ${text.slice(0, 300)}`
): Promise<unknown> {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = https.request(url, {
			method,
			headers: payload === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(payload) },
		}, res => {
			let text = '';
			res.setEncoding('utf8');
			res.on('error', reject);
			res.on('data', chunk => text += chunk);
			res.on('end', () => {
				if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
					reject(new Error(describeError(res.statusCode ?? 0, text)));
					return;
				}
				try {
					resolve(JSON.parse(text));
				} catch (err) {
					reject(err);
				}
			});
		});
		req.on('error', reject);
		if (payload !== undefined) {
			req.write(payload);
		}
		req.end();
	});
}
