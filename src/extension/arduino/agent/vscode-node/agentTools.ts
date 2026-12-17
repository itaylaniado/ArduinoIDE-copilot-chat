/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { IBoardContextService } from '../../services/vscode-node/boardContextService';
import { ToolDefinition } from '../../services/vscode-node/copilotApiService';
import { computeSerialStats, detectBaudRate, formatStatsTable, SerialLine } from '../../services/common/serialBuffer';
import { ISerialSessionService, LineEnding } from '../../services/vscode-node/serialSessionService';
import { ISerialTelemetryService } from '../../services/vscode-node/serialTelemetryService';
import { ISketchService } from '../../services/vscode-node/sketchService';
import { ISkillsService } from '../../services/vscode-node/skillsService';
import { ArduinoCompileTool } from '../../tools/vscode-node/arduinoCompileTool';
import { ArduinoUploadTool } from '../../tools/vscode-node/arduinoUploadTool';
import { applyReplacement, compactDiagnostics, diffStat, renderLines, truncateMiddle } from '../common/textEdits';

export type ToolArgs = Readonly<Record<string, unknown>>;

export interface FileEditEvent {
	readonly filename: string;
	readonly previousContent: string;
	readonly explanation: string;
	readonly added: number;
	readonly removed: number;
}

export interface AgentToolContext {
	readonly token: CancellationToken;
	readonly onFileEdited: (event: FileEditEvent) => void;
}

export interface AgentTool {
	readonly definition: ToolDefinition;
	/**
	 * When this returns a message, the user must approve the call first.
	 * `key` groups calls for "allow for this session".
	 */
	confirmation?(args: ToolArgs): { readonly key: string; readonly message: string } | undefined;
	/** Short human label shown in the chat tool row. */
	label(args: ToolArgs): string;
	invoke(args: ToolArgs, context: AgentToolContext): Promise<string>;
}

function str(args: ToolArgs, key: string): string | undefined {
	const value = args[key];
	if (typeof value === 'string') {
		return value;
	}
	return typeof value === 'number' ? String(value) : undefined;
}

function num(args: ToolArgs, key: string): number | undefined {
	const value = args[key];
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
		return Number(value);
	}
	return undefined;
}

function requireStr(args: ToolArgs, key: string): string {
	const value = str(args, key);
	if (value === undefined) {
		throw new Error(`Missing required argument "${key}".`);
	}
	return value;
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
	return Math.min(max, Math.max(min, value ?? fallback));
}

function fn(name: string, description: string, properties: Record<string, object>, required: string[] = []): ToolDefinition {
	return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

function formatLines(lines: readonly SerialLine[], omitted: number): string {
	if (lines.length === 0) {
		return '(no lines)';
	}
	const head = omitted > 0 ? `… ${omitted} earlier matching lines omitted\n` : '';
	return head + lines.map(l => `${l.seq}: ${l.text}`).join('\n');
}

const delay = (ms: number, token: CancellationToken) => new Promise<void>(resolve => {
	const timer = setTimeout(() => {
		listener.dispose();
		resolve();
	}, ms);
	const listener = token.onCancellationRequested(() => {
		clearTimeout(timer);
		resolve();
	});
});

export interface AgentToolServices {
	readonly cli: IArduinoCliService;
	readonly board: IBoardContextService;
	readonly sketch: ISketchService;
	readonly serial: ISerialSessionService;
	readonly telemetry: ISerialTelemetryService;
	readonly skills: ISkillsService;
}

/**
 * Builds the model-facing tool set. Descriptions are deliberately short: they are sent on every request.
 */
export function createAgentTools(s: AgentToolServices): Map<string, AgentTool> {
	const compileTool = new ArduinoCompileTool(s.cli, s.board, s.sketch);
	const uploadTool = new ArduinoUploadTool(s.cli, s.board, s.sketch);

	const serialStatus = () => {
		const st = s.serial.state;
		return st.connected ? `connected ${st.port} @${st.baudRate}` : `disconnected${st.lastError ? ` (${st.lastError})` : ''}`;
	};

	const compile = async (): Promise<string> => {
		const res = await compileTool.execute({});
		if (res.success) {
			return res.summary;
		}
		const errors = res.errors && res.errors.length > 0 ? res.errors : res.rawOutput.split(/\r?\n/).filter(l => l.trim());
		return `${res.summary}\n${truncateMiddle(compactDiagnostics(errors).join('\n'), 3000)}`;
	};

	const tools: AgentTool[] = [
		{
			definition: fn('read_file', 'Read a sketch file with line numbers.', {
				file: { type: 'string', description: 'File name in the sketch folder, e.g. main.ino' },
				startLine: { type: 'number' },
				endLine: { type: 'number' },
			}, ['file']),
			label: a => `Read ${str(a, 'file')}`,
			async invoke(a) {
				const file = requireStr(a, 'file');
				const res = await s.sketch.readSketchFile(file);
				if (!res) {
					return `File "${file}" not found in the sketch folder.`;
				}
				return renderLines(res.content, num(a, 'startLine'), num(a, 'endLine'));
			},
		},
		{
			definition: fn('replace_in_file', 'Edit a sketch file by replacing one exact, unique snippet. Preferred over write_file for changes to existing files.', {
				file: { type: 'string' },
				oldText: { type: 'string', description: 'Exact existing text, including indentation, unique in the file' },
				newText: { type: 'string' },
				explanation: { type: 'string', description: 'Short summary for the user' },
			}, ['file', 'oldText', 'newText', 'explanation']),
			label: a => `Edit ${str(a, 'file')}`,
			async invoke(a, ctx) {
				const file = requireStr(a, 'file');
				const res = await s.sketch.readSketchFile(file);
				if (!res) {
					return `File "${file}" not found. Use write_file to create it.`;
				}
				const replaced = applyReplacement(res.content, requireStr(a, 'oldText'), requireStr(a, 'newText'));
				if (!replaced.ok) {
					return `Edit not applied: ${replaced.error}`;
				}
				const edit = await s.sketch.applyFileEdit(path.basename(res.uri.fsPath), replaced.content);
				if (!edit.success) {
					return `Edit failed: ${edit.error}`;
				}
				const stat = diffStat(res.content, replaced.content);
				ctx.onFileEdited({ filename: edit.filename, previousContent: res.content, explanation: str(a, 'explanation') ?? '', ...stat });
				return `Edited ${edit.filename} at line ${replaced.line} (+${stat.added} -${stat.removed}).`;
			},
		},
		{
			definition: fn('write_file', 'Create a new sketch file (.ino/.h/.cpp) or fully rewrite a small one.', {
				file: { type: 'string' },
				content: { type: 'string' },
				explanation: { type: 'string' },
			}, ['file', 'content', 'explanation']),
			label: a => `Write ${str(a, 'file')}`,
			async invoke(a, ctx) {
				const file = requireStr(a, 'file');
				const content = requireStr(a, 'content');
				const existing = await s.sketch.readSketchFile(file);
				const edit = existing
					? await s.sketch.applyFileEdit(path.basename(existing.uri.fsPath), content)
					: await s.sketch.createSketchFile(file, content);
				if (!edit.success) {
					return `Write failed: ${edit.error}`;
				}
				const stat = diffStat(existing?.content ?? '', content);
				ctx.onFileEdited({ filename: edit.filename, previousContent: existing?.content ?? '', explanation: str(a, 'explanation') ?? '', ...stat });
				return `${existing ? 'Rewrote' : 'Created'} ${edit.filename} (${content.split('\n').length} lines).`;
			},
		},
		{
			definition: fn('compile', 'Compile the sketch for the active board. Returns memory usage or compact errors.', {}),
			label: () => 'Compile',
			invoke: () => compile(),
		},
		{
			definition: fn('upload', 'Compile and upload the sketch to the board. Releases and reopens the serial port automatically.', {}),
			confirmation: () => ({ key: 'upload', message: `Upload the sketch to ${s.board.getActiveBoard().name} on ${s.board.getActivePort() ?? 'the detected port'}?` }),
			label: () => 'Upload',
			async invoke() {
				const res = await s.serial.runWithPortReleased(() => uploadTool.execute({}));
				const tips = res.troubleshootingTips?.length ? `\nTips: ${res.troubleshootingTips.join(' ')}` : '';
				const raw = res.success ? '' : `\n${truncateMiddle(compactDiagnostics(res.rawOutput.split(/\r?\n/)).join('\n'), 1500)}`;
				return `${res.summary}${tips}${raw}\nSerial: ${serialStatus()}`;
			},
		},
		{
			definition: fn('set_board', 'Change the target board.', {
				board: { type: 'string', description: 'Board name or FQBN, e.g. "esp32", "arduino:avr:uno"' },
			}, ['board']),
			label: a => `Set board ${str(a, 'board')}`,
			async invoke(a) {
				const query = requireStr(a, 'board');
				let fqbn = s.board.resolveFqbn(query);
				if (!fqbn) {
					const installed = await s.cli.listAllInstalledBoards().catch(() => []);
					const q = query.toLowerCase();
					fqbn = installed.find(b => b.fqbn.toLowerCase() === q || b.name.toLowerCase().includes(q))?.fqbn;
				}
				if (!fqbn) {
					return `Unknown board "${query}". Ask the user for the FQBN.`;
				}
				s.board.setActiveBoard(fqbn);
				const b = s.board.getActiveBoard();
				return `Board set to ${b.name} (${b.fqbn}).`;
			},
		},
		{
			definition: fn('board_info', 'Get the active board pinout and limits, or check whether a pin supports a capability.', {
				pin: { type: 'string', description: 'e.g. "9" or "A0"' },
				capability: { type: 'string', enum: ['pwm', 'analog', 'interrupt', 'i2c', 'spi'] },
			}),
			label: a => str(a, 'pin') ? `Check pin ${str(a, 'pin')}` : 'Board info',
			async invoke(a) {
				const b = s.board.getActiveBoard();
				const pin = str(a, 'pin');
				const capability = str(a, 'capability') as 'pwm' | 'analog' | 'interrupt' | 'i2c' | 'spi' | undefined;
				if (pin && capability) {
					const res = s.board.validatePinCapability(pin, capability);
					return `${b.name} pin ${pin} ${capability}: ${res.supported ? 'supported' : 'NOT supported'}${res.warning ? `. ${res.warning}` : ''}`;
				}
				return [
					`${b.name} (${b.fqbn}) ${b.architecture} ${b.clockSpeedMhz}MHz ${b.voltage}V, flash ${Math.round(b.flashBytes / 1024)}KB, SRAM ${Math.round(b.sramBytes / 1024)}KB`,
					`PWM: ${b.pwmPins.join(',')}`,
					`Analog: ${b.analogInputPins.join(',')}`,
					`Interrupts: ${b.interruptPins.join(',')}`,
					`I2C SDA=${b.i2cPins.sda} SCL=${b.i2cPins.scl}; SPI MOSI=${b.spiPins.mosi} MISO=${b.spiPins.miso} SCK=${b.spiPins.sck}`,
					...(b.notes ?? []).map(n => `- ${n}`),
				].join('\n');
			},
		},
		{
			definition: fn('library', 'Search the Arduino library index or install a library.', {
				action: { type: 'string', enum: ['search', 'install'] },
				name: { type: 'string' },
			}, ['action', 'name']),
			confirmation: a => str(a, 'action') === 'install' ? { key: 'library_install', message: `Install library "${str(a, 'name')}"?` } : undefined,
			label: a => `${str(a, 'action') === 'install' ? 'Install' : 'Search'} library ${str(a, 'name')}`,
			async invoke(a) {
				const name = requireStr(a, 'name');
				if (str(a, 'action') === 'install') {
					const res = await s.cli.installLibrary(name);
					return res.success ? `Installed ${name}.` : `Install failed: ${truncateMiddle(res.message, 1000)}`;
				}
				const results = await s.cli.searchLibraries(name);
				if (results.length === 0) {
					return 'No libraries found.';
				}
				return results.slice(0, 8).map(r => `${r.name} ${r.version}${r.installed ? ' (installed)' : ''} — ${r.sentence}`).join('\n');
			},
		},
		{
			definition: fn('load_skill', 'Load the full instructions of a skill listed in the system prompt.', {
				id: { type: 'string' },
			}, ['id']),
			label: a => `Load skill ${str(a, 'id')}`,
			async invoke(a) {
				const skill = await s.skills.getSkill(requireStr(a, 'id'));
				return skill ? skill.instructions : 'Unknown skill id.';
			},
		},
		{
			definition: fn('decode_crash', 'Explain a crash/backtrace (ESP32 Guru Meditation, ARM HardFault). Uses recent serial output when text is omitted.', {
				text: { type: 'string' },
			}),
			label: () => 'Decode crash',
			async invoke(a) {
				const text = str(a, 'text') ?? s.serial.buffer.read({ maxLines: 80 }).lines.map(l => l.text).join('\n');
				const res = s.telemetry.decodeBacktrace(text);
				if (!res.isCrash) {
					return res.explanation;
				}
				return `${res.crashType}: ${res.explanation}\nFix: ${res.recommendedFix}${res.addresses.length ? `\nAddresses: ${res.addresses.join(' ')}` : ''}`;
			},
		},
		{
			definition: fn('serial_connect', 'Open the board serial port so you can read/write it. Defaults: active port, baud from Serial.begin() or 115200.', {
				baudRate: { type: 'number' },
				port: { type: 'string' },
			}),
			label: a => `Open serial${num(a, 'baudRate') ? ` @${num(a, 'baudRate')}` : ''}`,
			async invoke(a) {
				const port = str(a, 'port') ?? s.board.getActivePort();
				if (!port) {
					return 'No port selected. Ask the user to pick a port in the Arduino IDE.';
				}
				const baudRate = num(a, 'baudRate') ?? detectBaudRate(await s.sketch.getCombinedSketchCode()) ?? 115200;
				await s.serial.connect({ port, baudRate, fqbn: s.board.getActiveBoard().fqbn });
				return `Serial ${serialStatus()}. lastSeq=${s.serial.buffer.lastSeq}`;
			},
		},
		{
			definition: fn('serial_read', 'Read serial lines received after sinceSeq. Optionally wait for new data first.', {
				sinceSeq: { type: 'number', description: 'Only lines after this sequence number' },
				maxLines: { type: 'number', description: 'Default 40, newest kept' },
				grep: { type: 'string', description: 'Regex filter' },
				waitMs: { type: 'number', description: 'Wait this long before reading (max 30000)' },
			}),
			label: a => `Read serial${str(a, 'grep') ? ` /${str(a, 'grep')}/` : ''}`,
			async invoke(a, ctx) {
				const waitMs = clamp(num(a, 'waitMs'), 0, 30000, 0);
				if (waitMs > 0) {
					await delay(waitMs, ctx.token);
				}
				const res = s.serial.buffer.read({ sinceSeq: num(a, 'sinceSeq'), maxLines: clamp(num(a, 'maxLines'), 1, 200, 40), grep: str(a, 'grep') });
				return `${formatLines(res.lines, res.omitted)}\nlastSeq=${res.lastSeq} (${serialStatus()})`;
			},
		},
		{
			definition: fn('serial_write', 'Send text to the board over serial.', {
				data: { type: 'string' },
				lineEnding: { type: 'string', enum: ['none', 'lf', 'cr', 'crlf'], description: 'Default lf' },
			}, ['data']),
			confirmation: a => ({ key: 'serial_send', message: `Send "${str(a, 'data')}" to the board over serial?` }),
			label: a => `Send "${str(a, 'data')}"`,
			async invoke(a) {
				const since = s.serial.buffer.lastSeq;
				await s.serial.write(requireStr(a, 'data'), (str(a, 'lineEnding') as LineEnding | undefined) ?? 'lf');
				return `Sent. Read replies with sinceSeq=${since}.`;
			},
		},
		{
			definition: fn('serial_exchange', 'Optionally send a command, then wait until a line matches waitFor (regex) or timeout. Returns lines received meanwhile. Use for tests.', {
				send: { type: 'string' },
				waitFor: { type: 'string', description: 'Regex, e.g. "^OK|^ERR"' },
				timeoutMs: { type: 'number', description: 'Default 5000, max 60000' },
				maxLines: { type: 'number', description: 'Default 20' },
			}, ['waitFor']),
			confirmation: a => str(a, 'send') !== undefined ? { key: 'serial_send', message: `Send "${str(a, 'send')}" to the board over serial?` } : undefined,
			label: a => str(a, 'send') !== undefined ? `Send "${str(a, 'send')}" → /${str(a, 'waitFor')}/` : `Wait for /${str(a, 'waitFor')}/`,
			async invoke(a, ctx) {
				if (!s.serial.state.connected) {
					return 'Serial port is not connected. Call serial_connect first.';
				}
				const since = s.serial.buffer.lastSeq;
				const waitFor = requireStr(a, 'waitFor');
				const timeoutMs = clamp(num(a, 'timeoutMs'), 100, 60000, 5000);
				const waiting = s.serial.buffer.waitFor(waitFor, timeoutMs, since);
				const cancel = ctx.token.onCancellationRequested(() => s.serial.buffer.cancelWaiters());
				const send = str(a, 'send');
				try {
					if (send !== undefined) {
						await s.serial.write(send, 'lf');
					}
					const match = await waiting;
					const res = s.serial.buffer.read({ sinceSeq: since, maxLines: clamp(num(a, 'maxLines'), 1, 200, 20) });
					const status = match ? `Matched at seq ${match.seq}.` : `Timed out after ${timeoutMs}ms without a match.`;
					return `${status}\n${formatLines(res.lines, res.omitted)}\nlastSeq=${res.lastSeq}`;
				} finally {
					cancel.dispose();
				}
			},
		},
		{
			definition: fn('serial_capture_stats', 'Collect serial output for durationMs and return per-field min/max/mean/std of numeric values (key=value or CSV). Use for calibration instead of reading raw lines.', {
				durationMs: { type: 'number', description: 'Default 3000, max 60000' },
				send: { type: 'string', description: 'Optional command to send first' },
				grep: { type: 'string', description: 'Only lines matching this regex' },
			}),
			confirmation: a => str(a, 'send') !== undefined ? { key: 'serial_send', message: `Send "${str(a, 'send')}" to the board over serial?` } : undefined,
			label: a => `Capture stats ${clamp(num(a, 'durationMs'), 100, 60000, 3000) / 1000}s`,
			async invoke(a, ctx) {
				if (!s.serial.state.connected) {
					return 'Serial port is not connected. Call serial_connect first.';
				}
				const since = s.serial.buffer.lastSeq;
				const send = str(a, 'send');
				if (send !== undefined) {
					await s.serial.write(send, 'lf');
				}
				const durationMs = clamp(num(a, 'durationMs'), 100, 60000, 3000);
				await delay(durationMs, ctx.token);
				const res = s.serial.buffer.read({ sinceSeq: since, maxLines: 100000, grep: str(a, 'grep') });
				const stats = computeSerialStats(res.lines.map(l => l.text));
				const sample = res.lines.slice(-3).map(l => l.text).join('\n');
				return `${res.lines.length} lines in ${durationMs}ms\n${formatStatsTable(stats)}\nLast lines:\n${sample || '(none)'}\nlastSeq=${res.lastSeq}`;
			},
		},
		{
			definition: fn('serial_disconnect', 'Close the serial port so the Arduino IDE Serial Monitor can use it.', {}),
			label: () => 'Close serial',
			async invoke() {
				await s.serial.disconnect();
				return 'Serial port closed.';
			},
		},
	];

	return new Map(tools.map(t => [t.definition.function.name, t]));
}
