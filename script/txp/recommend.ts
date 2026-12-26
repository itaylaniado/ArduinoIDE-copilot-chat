/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Creates the list of recommended extensions for TXP Copilot in .build/txp-recommend, ready to upload to
 * txpclass.com/copilot/. Give it every .vsix file that should be in the list:
 *
 *   npx tsx script/txp/recommend.ts first.vsix second.vsix
 *
 * Names and descriptions come from the extensions. They can be edited in extensions.json (in Hebrew, for
 * example), and running this again keeps the edits.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileNameOf, parseRecommendations, Recommendation } from '../../src/extension/arduino/recommend/common/recommendations';
import { readZip } from '../../src/extension/arduino/update/vscode-node/zip';

const out = path.join(__dirname, '..', '..', '.build', 'txp-recommend');
const listFile = path.join(out, 'extensions.json');

interface Manifest {
	readonly publisher: string;
	readonly name: string;
	readonly version: string;
	readonly displayName?: string;
	readonly description?: string;
	readonly license?: string;
}

function describe(vsix: Buffer, previous: readonly Recommendation[]): Recommendation {
	const files = readZip(vsix);
	const read = <T>(name: string): T => JSON.parse(files.get(name)?.toString('utf8') ?? '{}') as T;
	const manifest = read<Manifest>('extension/package.json');
	const texts = read<Record<string, string | { message: string }>>('extension/package.nls.json');
	/** Texts such as "%displayName%" are in a separate file. */
	const resolve = (text = '') => text.replace(/^%(.+)%$/, (_, key: string) => {
		const value = texts[key];
		return typeof value === 'string' ? value : value?.message ?? '';
	});
	const id = `${manifest.publisher}.${manifest.name}`;
	const edited = previous.find(entry => entry.id === id);
	console.log(`${id} ${manifest.version}, license: ${manifest.license ?? 'not stated'}`);
	return {
		id,
		name: edited?.name ?? (resolve(manifest.displayName) || manifest.name),
		description: edited?.description ?? resolve(manifest.description).replace(/\s+/g, ' ').slice(0, 300),
		version: manifest.version,
		sha256: createHash('sha256').update(vsix).digest('hex'),
	};
}

function main(): void {
	const files = process.argv.slice(2);
	if (files.length === 0) {
		throw new Error('Usage: npx tsx script/txp/recommend.ts <file.vsix>...');
	}
	const previous = fs.existsSync(listFile) ? parseRecommendations(fs.readFileSync(listFile, 'utf8')) : [];
	const packages = files.map(file => fs.readFileSync(file));
	const list = JSON.stringify({ extensions: packages.map(vsix => describe(vsix, previous)) }, undefined, '\t') + '\n';
	const valid = parseRecommendations(list);
	if (valid.length !== packages.length) {
		throw new Error('An extension is there twice, or its name or version is not supported.');
	}
	fs.rmSync(path.join(out, 'extensions'), { recursive: true, force: true });
	fs.mkdirSync(path.join(out, 'extensions'), { recursive: true });
	valid.forEach((entry, i) => fs.writeFileSync(path.join(out, 'extensions', fileNameOf(entry.id)), packages[i]));
	fs.writeFileSync(listFile, list);
	console.log(`Ready: ${path.relative(process.cwd(), out)}. Upload the "extensions" folder first and extensions.json last.`);
}

try {
	main();
} catch (err) {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
}
