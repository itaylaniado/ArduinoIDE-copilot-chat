/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Creates the TXP Copilot student extension in .build/txp-extension.
 *
 * It holds only the Arduino/TXP code. The full extension bundles packages that may not be shared in other
 * products (@vscode/copilot-api, @anthropic-ai/claude-agent-sdk), so this build fails if any package other
 * than those in ALLOWED_LICENSES gets in. Chat uses the student's own Gemini key: the build also fails if
 * the code that signs in to GitHub or calls Copilot gets in.
 */
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';

const VERSION = '1.3.0'; // Raise for every release to students: installed copies update only to a higher version
const ALLOWED_LICENSES = ['MIT', 'ISC', '0BSD', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0'];

const COPILOT_CODE = /githubcopilot\.com|copilot_internal|login\/device|Iv1\.|GitHubCopilotChat/;
const COPILOT_ONLY_COMMANDS = ['arduinoCopilot.signIn', 'arduinoCopilot.signOut', 'arduinoCopilot.authStatus'];
const COPILOT_ONLY_SETTINGS = ['arduino.copilot.apiBaseUrl', 'arduino.copilot.enterpriseUrl'];

const root = path.join(__dirname, '..', '..');
const out = path.join(root, '.build', 'txp-extension');
const assets = path.join(__dirname, 'package');

interface Manifest {
	readonly contributes: {
		readonly commands: { readonly command: string; readonly category?: string }[];
		readonly menus: Record<string, { readonly command?: string }[]>;
		readonly configuration: { readonly properties: Record<string, object> }[];
		readonly views: Record<string, object[]>;
		readonly viewsContainers: Record<string, { readonly id: string; readonly title: string }[]>;
	};
}

/** Take the Arduino and TXP entries from the main package.json, so there is one place to edit them. */
function createManifest(): object {
	const { contributes }: Manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
	const isOurs = (command = '') => /^(arduinoCopilot|txp)\./.test(command) && !COPILOT_ONLY_COMMANDS.includes(command);
	const menus = Object.entries(contributes.menus)
		.map(([menu, items]) => [menu, items.filter(item => isOurs(item.command))] as const)
		.filter(([, items]) => items.length > 0);
	const properties = contributes.configuration
		.flatMap(group => Object.entries(group.properties))
		.filter(([key]) => key.startsWith('arduino.copilot.') && !COPILOT_ONLY_SETTINGS.includes(key))
		.map(([key, value]) => key === 'arduino.copilot.model'
			? [key, { ...value, default: '', description: 'Gemini model for chat, as picked in the chat header. Leave blank for the default.' }]
			: [key, value]);
	const container = contributes.viewsContainers.right.find(c => c.id === 'arduino-copilot');

	return {
		name: 'txp-copilot',
		displayName: 'TXP Copilot',
		description: 'AI assistant for TXP course students in Arduino IDE',
		version: VERSION,
		publisher: 'txpclass',
		license: 'SEE LICENSE IN LICENSE.txt',
		homepage: 'https://txpclass.com',
		repository: { type: 'git', url: 'https://github.com/itaylaniado/ArduinoIDE-copilot-chat.git' },
		icon: 'assets/icon.png',
		engines: { vscode: '^1.82.0' },
		categories: ['Other'],
		main: './dist/extension.js',
		activationEvents: ['onStartupFinished'],
		contributes: {
			commands: [
				...contributes.commands.filter(c => isOurs(c.command)),
				// Only in this package
				{ command: 'txp.checkForUpdates', title: 'Check for Updates' },
				{ command: 'txp.statistics', title: 'Usage Statistics' },
				{ command: 'txp.recommendedExtensions', title: 'Recommended Extensions' },
			].map(c => ({ ...c, category: 'TXP Copilot' })),
			menus: Object.fromEntries(menus),
			configuration: { title: 'TXP Copilot', properties: Object.fromEntries(properties) },
			viewsContainers: { right: [{ ...container, icon: 'assets/icon.svg' }] },
			views: { 'arduino-copilot': contributes.views['arduino-copilot'] },
		},
	};
}

/** License texts of every npm package in the bundle. Throws for licenses that are not known to allow sharing. */
function createNotices(inputs: readonly string[]): string {
	const packages = new Set(inputs.map(input => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)?.[0]).filter(dir => dir !== undefined));
	const nodeNotice = /\/\*\*\n \* (Copyright Joyent[\s\S]*?)\n \*\//.exec(fs.readFileSync(path.join(root, 'src/util/vs/base/common/path.ts'), 'utf8'));
	if (!nodeNotice) {
		throw new Error('Could not find the Node.js copyright notice in path.ts.');
	}
	const notices = [
		'TXP Copilot includes the following third-party software.\n',
		`Node.js path module (MIT)\n\n${nodeNotice[1].replace(/^ \* ?/gm, '')}\n`,
	];
	for (const dir of [...packages].sort()) {
		const { name, version, license }: { name: string; version: string; license?: string } = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
		if (!license || !ALLOWED_LICENSES.includes(license)) {
			throw new Error(`${name} has the license "${license}". Check that it may be shared before adding it to the student package.`);
		}
		const file = fs.readdirSync(path.join(root, dir)).find(f => /^licen[cs]e/i.test(f));
		if (!file) {
			throw new Error(`${name} (${license}) has no license file to include.`);
		}
		notices.push(`${name} ${version} (${license})\n\n${fs.readFileSync(path.join(root, dir, file), 'utf8').trim()}\n`);
	}
	return notices.join(`\n${'-'.repeat(80)}\n\n`);
}

/** Catches Copilot code however it got in, including through a new import. */
function checkNoCopilotCode(): void {
	const found = COPILOT_CODE.exec(fs.readFileSync(path.join(out, 'dist', 'extension.js'), 'utf8'));
	if (found) {
		throw new Error(`The student package contains Copilot code ("${found[0]}"). Check the imports of standaloneExtension.ts.`);
	}
}

async function main(): Promise<void> {
	fs.rmSync(out, { recursive: true, force: true });
	fs.mkdirSync(path.join(out, 'assets'), { recursive: true });

	const { metafile } = await esbuild.build({
		absWorkingDir: root,
		entryPoints: ['src/extension/arduino/vscode-node/standaloneExtension.ts'],
		outfile: path.join(out, 'dist', 'extension.js'),
		tsconfig: 'tsconfig.json',
		bundle: true,
		platform: 'node',
		target: 'node18',
		format: 'cjs',
		minify: true,
		external: ['vscode'],
		metafile: true,
		logLevel: 'warning',
	});
	const inputs = Object.values(metafile.outputs).flatMap(o => Object.keys(o.inputs));

	checkNoCopilotCode();
	fs.writeFileSync(path.join(out, 'ThirdPartyNotices.txt'), createNotices(inputs));
	fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(createManifest(), undefined, '\t') + '\n');
	fs.copyFileSync(path.join(root, 'LICENSE.txt'), path.join(out, 'LICENSE.txt'));
	fs.copyFileSync(path.join(assets, 'README.md'), path.join(out, 'README.md'));
	for (const icon of ['icon.png', 'icon.svg']) {
		fs.copyFileSync(path.join(assets, icon), path.join(out, 'assets', icon));
	}
	for (const file of ['main.css', 'main.js']) {
		fs.copyFileSync(path.join(root, 'src/extension/arduino/webview/common', file), path.join(out, 'dist', file));
	}
	console.log(`TXP Copilot ${VERSION}: ${inputs.length} source files bundled`);
}

main().catch(err => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
