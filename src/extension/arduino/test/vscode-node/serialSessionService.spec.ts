/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { SerialSessionService } from '../../services/vscode-node/serialSessionService';

/**
 * A stand-in for `arduino-cli monitor`: prints the same banner as the real CLI once the "port" is open,
 * answers commands with `OK <cmd>`, and fails like the real CLI for a busy port.
 */
const FAKE_CLI = `#!/usr/bin/env node
const args = process.argv.slice(2);
const port = args[args.indexOf('-p') + 1];
if (port.includes('busy')) {
	process.stderr.write("Port monitor error: command 'open' failed: Serial port busy\\n");
	process.exit(1);
}
setTimeout(() => {
	process.stdout.write('Monitor port settings:\\n  baudrate=' + args[args.indexOf('-c') + 1].split('=')[1] + '\\n');
	process.stdout.write('Connecting to ' + port + '. Press CTRL-C to exit.\\nREADY\\n');
}, 200);
let buf = '';
process.stdin.on('data', d => {
	buf += d;
	let i;
	while ((i = buf.indexOf('\\n')) >= 0) {
		process.stdout.write('OK ' + buf.slice(0, i) + '\\n');
		buf = buf.slice(i + 1);
	}
});
setInterval(() => process.stdout.write('v=1\\n'), 50);
process.on('SIGTERM', () => process.exit(0));
`;

describe.skipIf(process.platform === 'win32')('SerialSessionService (fake arduino-cli)', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cli-'));
	const cliPath = path.join(dir, 'arduino-cli');
	fs.writeFileSync(cliPath, FAKE_CLI, { mode: 0o755 });
	const cli = { findCliPath: async () => cliPath } as unknown as IArduinoCliService;

	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('connects after the banner, hides the banner, and round-trips commands', async () => {
		const serial = new SerialSessionService(cli);
		try {
			await serial.connect({ port: '/dev/fake0', baudRate: 9600 });
			expect(serial.state).toMatchObject({ connected: true, port: '/dev/fake0', baudRate: 9600 });

			const reply = serial.buffer.waitFor('^OK PING', 2000);
			await serial.write('PING');
			expect((await reply)?.text).toBe('OK PING');

			const all = serial.buffer.read({ maxLines: 1000 }).lines.map(l => l.text);
			expect(all[0]).toBe('READY');
			expect(all.some(l => /CTRL-C|baudrate=/.test(l))).toBe(false);
		} finally {
			await serial.disconnect();
			serial.dispose();
		}
		expect(serial.state.connected).toBe(false);
	});

	it('reports a busy port instead of claiming to be connected', async () => {
		const serial = new SerialSessionService(cli);
		await expect(serial.connect({ port: '/dev/busy0', baudRate: 115200 })).rejects.toThrow(/busy/i);
		expect(serial.state.connected).toBe(false);
		serial.dispose();
	});

	it('releases the port during upload and reopens it afterwards', async () => {
		const serial = new SerialSessionService(cli);
		try {
			await serial.connect({ port: '/dev/fake1', baudRate: 115200 });
			let connectedDuringUpload: boolean | undefined;
			await serial.runWithPortReleased(async () => {
				connectedDuringUpload = serial.state.connected;
			});
			expect(connectedDuringUpload).toBe(false);
			expect(serial.state).toMatchObject({ connected: true, port: '/dev/fake1', suspended: false });
		} finally {
			await serial.disconnect();
			serial.dispose();
		}
	});
});
