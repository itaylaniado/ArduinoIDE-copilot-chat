/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { inflateRawSync } from 'zlib';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Read the files of a small .zip/.vsix (no encryption or zip64), so no extra package is needed. */
export function readZip(zip: Buffer): Map<string, Buffer> {
	let end = zip.length - 22;
	while (end >= 0 && zip.readUInt32LE(end) !== END_OF_DIRECTORY) {
		end--;
	}
	if (end < 0) {
		throw new Error('Not a zip file.');
	}
	const files = new Map<string, Buffer>();
	let entry = zip.readUInt32LE(end + 16);
	for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
		if (zip.readUInt32LE(entry) !== DIRECTORY_ENTRY) {
			throw new Error('The zip file is damaged.');
		}
		const method = zip.readUInt16LE(entry + 10);
		const packedSize = zip.readUInt32LE(entry + 20);
		const size = zip.readUInt32LE(entry + 24);
		const nameLength = zip.readUInt16LE(entry + 28);
		const local = zip.readUInt32LE(entry + 42);
		const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength);
		entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
		if (name.endsWith('/')) {
			continue;
		}
		if (/^[/\\]|\\|:|(^|\/)\.\.(\/|$)/.test(name)) {
			throw new Error(`The zip file has an unsafe path: ${name}`);
		}
		const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
		const packed = zip.subarray(start, start + packedSize);
		if (method !== 0 && method !== 8) {
			throw new Error('The zip file uses an unsupported compression.');
		}
		const data = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: MAX_FILE_BYTES });
		if (data.length !== size) {
			throw new Error('The zip file is damaged.');
		}
		files.set(name, data);
	}
	return files;
}
