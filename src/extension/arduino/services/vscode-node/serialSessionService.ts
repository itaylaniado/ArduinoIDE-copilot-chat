/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'child_process';
import { createServiceIdentifier } from '../../../../util/common/services';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { IArduinoCliService } from './arduinoCliService';
import { SerialLine, SerialLineBuffer } from '../common/serialBuffer';

export interface SerialConnectOptions {
	readonly port: string;
	readonly baudRate: number;
	readonly fqbn?: string;
}

export interface SerialSessionState {
	readonly connected: boolean;
	readonly port?: string;
	readonly baudRate?: number;
	/** Set while the port is temporarily released (e.g. during upload). */
	readonly suspended: boolean;
	readonly lastError?: string;
}

export type LineEnding = 'none' | 'lf' | 'cr' | 'crlf';

export interface ISerialSessionService {
	readonly _serviceBrand: undefined;
	readonly buffer: SerialLineBuffer;
	readonly state: SerialSessionState;
	readonly onDidReceiveLines: Event<readonly SerialLine[]>;
	readonly onDidChangeState: Event<SerialSessionState>;
	connect(options: SerialConnectOptions): Promise<void>;
	disconnect(): Promise<void>;
	write(data: string, lineEnding?: LineEnding): Promise<void>;
	/**
	 * Release the port while `fn` runs (e.g. upload) and reopen it afterwards with the same settings.
	 */
	runWithPortReleased<T>(fn: () => Promise<T>): Promise<T>;
}

export const ISerialSessionService = createServiceIdentifier<ISerialSessionService>('ISerialSessionService');

const LINE_ENDINGS: Record<LineEnding, string> = { none: '', lf: '\n', cr: '\r', crlf: '\r\n' };
const OPEN_TIMEOUT_MS = 15000;

/**
 * Owns a serial port through `arduino-cli monitor` so the agent can read and write it.
 * Only one program can hold a serial port, so the Arduino IDE's own Serial Monitor must be closed.
 */
export class SerialSessionService extends Disposable implements ISerialSessionService {
	declare _serviceBrand: undefined;

	readonly buffer = new SerialLineBuffer();

	private readonly _onDidReceiveLines = this._register(new Emitter<readonly SerialLine[]>());
	readonly onDidReceiveLines = this._onDidReceiveLines.event;

	private readonly _onDidChangeState = this._register(new Emitter<SerialSessionState>());
	readonly onDidChangeState = this._onDidChangeState.event;

	private _process: cp.ChildProcessWithoutNullStreams | undefined;
	private _options: SerialConnectOptions | undefined;
	private _state: SerialSessionState = { connected: false, suspended: false };
	private _partialFlushTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(@IArduinoCliService private readonly _cli: IArduinoCliService) {
		super();
		this._register({ dispose: () => this._kill() });
	}

	get state(): SerialSessionState {
		return this._state;
	}

	async connect(options: SerialConnectOptions): Promise<void> {
		if (this._process && this._options?.port === options.port && this._options.baudRate === options.baudRate) {
			return;
		}
		await this.disconnect();
		const cli = await this._cli.findCliPath();
		if (!cli) {
			throw new Error('arduino-cli was not found. Set "arduino.copilot.cliPath".');
		}

		// Not --quiet: the "... Press CTRL-C to exit." banner is printed only after the port opened,
		// which is the only reliable readiness signal (CLI startup alone can take seconds).
		const args = ['monitor', '-p', options.port, '-l', 'serial', '-c', `baudrate=${options.baudRate}`];
		if (options.fqbn) {
			args.push('--fqbn', options.fqbn);
		}

		const child = cp.spawn(cli, args, { shell: false });
		this._process = child;
		this._options = options;
		let stderr = '';
		let preamble = '';
		let ready = false;
		let onReady: () => void = () => { };
		const readyPromise = new Promise<'ready'>(resolve => {
			onReady = () => resolve('ready');
		});

		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (data: string) => {
			if (ready) {
				this._onData(data);
				return;
			}
			preamble += data;
			const banner = preamble.match(/^.*CTRL-C.*(?:\r?\n|$)/m);
			if (banner) {
				ready = true;
				const rest = preamble.slice(banner.index! + banner[0].length);
				preamble = '';
				onReady();
				if (rest) {
					this._onData(rest);
				}
			}
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (data: string) => {
			stderr += data;
		});

		const exited = new Promise<number | null>(resolve => {
			child.on('error', err => {
				stderr += err.message;
				resolve(-1);
			});
			child.on('exit', code => resolve(code));
		});

		exited.then(() => {
			if (this._process === child) {
				this._process = undefined;
				this.buffer.cancelWaiters();
				this._setState({
					connected: false,
					port: options.port,
					baudRate: options.baudRate,
					suspended: this._state.suspended,
					lastError: stderr.trim() || undefined,
				});
			}
		});

		const outcome = await Promise.race([
			readyPromise,
			exited.then(() => 'exited' as const),
			new Promise<'timeout'>(r => setTimeout(() => r('timeout'), OPEN_TIMEOUT_MS)),
		]);
		if (outcome !== 'ready') {
			this._process = undefined;
			child.kill();
			throw new Error(outcome === 'timeout'
				? `Timed out opening ${options.port} after ${OPEN_TIMEOUT_MS / 1000}s.${stderr ? ` ${stderr.trim()}` : ''}`
				: describeOpenError(stderr, options.port));
		}

		this._setState({ connected: true, port: options.port, baudRate: options.baudRate, suspended: false });
	}

	async disconnect(): Promise<void> {
		const child = this._process;
		if (!child) {
			return;
		}
		this._process = undefined;
		await new Promise<void>(resolve => {
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				resolve();
			}, 2000);
			child.once('exit', () => {
				clearTimeout(timer);
				resolve();
			});
			child.kill();
		});
		this.buffer.flushPartial();
		this.buffer.cancelWaiters();
		this._setState({ connected: false, port: this._options?.port, baudRate: this._options?.baudRate, suspended: this._state.suspended });
	}

	async write(data: string, lineEnding: LineEnding = 'lf'): Promise<void> {
		const child = this._process;
		if (!child) {
			throw new Error('Serial port is not connected. Call serial_connect first.');
		}
		const payload = data + LINE_ENDINGS[lineEnding];
		await new Promise<void>((resolve, reject) => {
			child.stdin.write(payload, err => (err ? reject(err) : resolve()));
		});
	}

	async runWithPortReleased<T>(fn: () => Promise<T>): Promise<T> {
		const reopen = this._process ? this._options : undefined;
		if (reopen) {
			this._setState({ ...this._state, suspended: true });
			await this.disconnect();
		}
		try {
			return await fn();
		} finally {
			if (reopen) {
				// Boards re-enumerate after upload; give the port a moment to come back.
				let lastError: unknown;
				for (let attempt = 0; attempt < 5; attempt++) {
					await new Promise(r => setTimeout(r, 800));
					try {
						await this.connect(reopen);
						lastError = undefined;
						break;
					} catch (err) {
						lastError = err;
					}
				}
				if (lastError) {
					this._setState({ connected: false, port: reopen.port, baudRate: reopen.baudRate, suspended: false, lastError: String(lastError) });
				}
			}
		}
	}

	private _onData(data: string): void {
		const lines = this.buffer.push(data);
		if (lines.length > 0) {
			this._onDidReceiveLines.fire(lines);
		}
		// Prompts like "Enter value: " have no newline; surface them after a short pause.
		if (this._partialFlushTimer) {
			clearTimeout(this._partialFlushTimer);
		}
		this._partialFlushTimer = setTimeout(() => {
			const line = this.buffer.flushPartial();
			if (line) {
				this._onDidReceiveLines.fire([line]);
			}
		}, 300);
	}

	private _setState(state: SerialSessionState): void {
		this._state = state;
		this._onDidChangeState.fire(state);
	}

	private _kill(): void {
		if (this._partialFlushTimer) {
			clearTimeout(this._partialFlushTimer);
		}
		this._process?.kill();
		this._process = undefined;
	}
}

function describeOpenError(stderr: string, port: string): string {
	const text = stderr.trim();
	if (/busy|access is denied|resource busy|exclusive/i.test(text)) {
		return `Port ${port} is busy. Close the Arduino IDE Serial Monitor / Plotter (only one program can use the port) and try again.`;
	}
	if (/not found|no such file/i.test(text)) {
		return `Port ${port} was not found. Check the USB cable and the selected port.`;
	}
	return `Could not open ${port}: ${text || 'arduino-cli monitor exited'}`;
}
