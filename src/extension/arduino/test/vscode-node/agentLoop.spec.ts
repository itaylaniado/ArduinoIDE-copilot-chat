/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
	window: { activeTextEditor: undefined },
	workspace: { textDocuments: [] },
	Uri: { file: (p: string) => ({ fsPath: p }) },
}));

import { buildSystemPrompt, buildTurnContext, hashText, trimHistory } from '../../agent/vscode-node/agentContext';
import { applyReplacement, compactDiagnostics, diffStat, renderLines } from '../../agent/common/textEdits';
import { CopilotCliAgentBridge, ToolStatusEvent } from '../../orchestrator/vscode-node/copilotCliAgentBridge';
import { ChatMessageParam, ToolDefinition } from '../../services/common/chatMessages';
import { IChatModelService } from '../../services/common/chatModelService';
import { ChatCompletionResponse } from '../../services/common/chatStreamParser';
import { computeSerialStats, detectBaudRate, parseNumericFields, SerialLineBuffer } from '../../services/common/serialBuffer';
import { ISerialSessionService, SerialSessionState } from '../../services/vscode-node/serialSessionService';
import { Emitter } from '../../../../util/vs/base/common/event';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';

describe('SerialLineBuffer', () => {
	it('splits chunks into lines and keeps partial lines', () => {
		const buf = new SerialLineBuffer();
		expect(buf.push('hel').length).toBe(0);
		const lines = buf.push('lo\r\nworld\nnext');
		expect(lines.map(l => l.text)).toEqual(['hello', 'world']);
		expect(buf.flushPartial()?.text).toBe('next');
		expect(buf.lastSeq).toBe(3);
	});

	it('reads since a sequence, filters and caps', () => {
		const buf = new SerialLineBuffer();
		buf.push('a=1\nb=2\na=3\na=4\n');
		const res = buf.read({ sinceSeq: 1, grep: '^a', maxLines: 1 });
		expect(res.lines.map(l => l.text)).toEqual(['a=4']);
		expect(res.omitted).toBe(1);
		expect(res.lastSeq).toBe(4);
	});

	it('resolves waiters on matching lines and times out otherwise', async () => {
		const buf = new SerialLineBuffer();
		const waiting = buf.waitFor('^OK', 1000);
		buf.push('noise\nOK CAL\n');
		expect((await waiting)?.text).toBe('OK CAL');
		expect(await buf.waitFor('NEVER', 10)).toBeUndefined();
	});

	it('respects capacity', () => {
		const buf = new SerialLineBuffer(3);
		buf.push('1\n2\n3\n4\n5\n');
		expect(buf.read({ maxLines: 10 }).lines.map(l => l.text)).toEqual(['3', '4', '5']);
	});
});

describe('serial stats', () => {
	it('parses key=value, key: value and CSV', () => {
		expect([...parseNumericFields('ax=0.5 ay: -1.25 temp=21C')]).toEqual([['ax', 0.5], ['ay', -1.25]]);
		expect([...parseNumericFields('1, 2.5, -3')]).toEqual([['field0', 1], ['field1', 2.5], ['field2', -3]]);
	});

	it('computes per-field statistics and uses CSV headers', () => {
		const stats = computeSerialStats(['x,y', '1,10', '3,20', 'READY']);
		expect(stats.get('x')).toMatchObject({ count: 2, min: 1, max: 3, mean: 2, std: 1, last: 3 });
		expect(stats.get('y')?.mean).toBe(15);
	});

	it('detects baud rate from sketch', () => {
		expect(detectBaudRate('void setup(){ Serial.begin( 9600 ); }')).toBe(9600);
		expect(detectBaudRate('void setup(){}')).toBeUndefined();
	});
});

describe('text edits', () => {
	it('replaces a unique snippet and reports its line', () => {
		const res = applyReplacement('a\nb\nc\n', 'b', 'B');
		expect(res).toEqual({ ok: true, content: 'a\nB\nc\n', line: 2 });
	});

	it('rejects missing or ambiguous snippets', () => {
		expect(applyReplacement('x x', 'x', 'y').ok).toBe(false);
		expect(applyReplacement('x', 'z', 'y').ok).toBe(false);
	});

	it('tolerates CRLF files', () => {
		const res = applyReplacement('int a;\r\nint b;\r\n', 'int a;\nint b;', 'int c;\nint d;');
		expect(res.ok && res.content).toBe('int c;\r\nint d;\r\n');
	});

	it('renders numbered slices and diff stats', () => {
		expect(renderLines('a\nb\nc', 2, 2)).toBe('2| b\n… (1 more lines; call read_file with startLine=3)');
		expect(diffStat('a\nb\nc', 'a\nX\nY\nc')).toEqual({ added: 2, removed: 1 });
	});

	it('compacts diagnostics', () => {
		const out = compactDiagnostics(['/Users/me/Blink/Blink.ino:10:3: error: x', '/Users/me/Blink/Blink.ino:10:3: error: x']);
		expect(out).toEqual(['Blink.ino:10:3: error: x']);
	});
});

describe('agent context', () => {
	const base = { boardLine: 'Uno', port: '/dev/x', serialLine: 'closed', sketchFolder: '/s', activeFile: 'b.ino' };

	it('keeps the system prompt free of volatile data and lists skills', () => {
		const prompt = buildSystemPrompt([{ id: 'serial-test-harness', name: 'n', description: 'harness' }]);
		expect(prompt).toContain('- serial-test-harness: harness');
		expect(prompt).not.toContain('Uno');
	});

	it('inlines only new or changed files, active file first', () => {
		const files = [{ name: 'a.h', content: 'A' }, { name: 'b.ino', content: 'B' }];
		const first = buildTurnContext({ ...base, files }, new Map());
		expect(first.text.indexOf('name="b.ino"')).toBeLessThan(first.text.indexOf('name="a.h"'));
		const second = buildTurnContext({ ...base, files }, first.inlined);
		expect(second.text).not.toContain('<file');
		const third = buildTurnContext({ ...base, files: [{ name: 'a.h', content: 'A2' }, files[1]] }, first.inlined);
		expect(third.text).toContain('name="a.h"');
		expect(third.text).not.toContain('name="b.ino"');
		expect(hashText('A')).not.toBe(hashText('A2'));
	});

	it('trims old turns without splitting tool call pairs', () => {
		const big = 'x'.repeat(1000);
		const history: ChatMessageParam[] = [];
		for (let i = 0; i < 5; i++) {
			history.push(
				{ role: 'user', content: `<context>${big}</context>\n\nq${i}` },
				{ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'compile', arguments: '{}' } }] },
				{ role: 'tool', tool_call_id: `c${i}`, content: big },
				{ role: 'assistant', content: `a${i}` },
			);
		}
		const trimmed = trimHistory(history, 3000, 2);
		expect(trimmed[0].role).toBe('user');
		expect(trimmed.filter(m => m.role === 'user').length).toBe(2);
		expect(trimmed[trimmed.length - 1]).toEqual({ role: 'assistant', content: 'a4' });
	});
});

class FakeApi implements IChatModelService {
	declare _serviceBrand: undefined;
	readonly requests: ChatMessageParam[][] = [];
	readonly offeredTools: string[][] = [];
	constructor(private readonly _responses: ChatCompletionResponse[]) { }
	getSelectedModel() { return 'test-model'; }
	async setSelectedModel() { }
	async getAvailableModels() { return []; }
	async streamChatWithTools(messages: readonly ChatMessageParam[], onChunk: (c: string) => void, tools?: readonly ToolDefinition[], _model?: string, token?: CancellationToken): Promise<ChatCompletionResponse> {
		this.requests.push([...messages]);
		this.offeredTools.push((tools ?? []).map(t => t.function.name));
		if (token?.isCancellationRequested) {
			throw new Error('cancelled');
		}
		const next = this._responses.shift() ?? { content: 'done' };
		if (next.content) {
			onChunk(next.content);
		}
		return next;
	}
}

function fakeSerial(): ISerialSessionService & { writes: string[] } {
	const buffer = new SerialLineBuffer();
	const writes: string[] = [];
	const state: SerialSessionState = { connected: true, port: '/dev/x', baudRate: 115200, suspended: false };
	return {
		_serviceBrand: undefined,
		buffer,
		state,
		writes,
		onDidReceiveLines: new Emitter<never>().event,
		onDidChangeState: new Emitter<never>().event,
		connect: async () => { },
		disconnect: async () => { },
		write: async (data: string) => {
			writes.push(data);
			// Simulated firmware replying to commands.
			setTimeout(() => buffer.push(`OK ${data}\nv=1\nv=3\n`), 5);
		},
		runWithPortReleased: fn => fn(),
	};
}

function createBridge(api: FakeApi, serial = fakeSerial(), txpCourse?: object, stats?: object) {
	const board = {
		getActiveBoard: () => ({ name: 'Uno', fqbn: 'arduino:avr:uno', architecture: 'avr', voltage: 5, flashBytes: 32768, sramBytes: 2048, clockSpeedMhz: 16 }),
		getActivePort: () => '/dev/x',
	};
	const sketch = {
		getSketchTabs: async () => [],
		getActiveSketchFolder: () => undefined,
		getCombinedSketchCode: async () => '',
	};
	const skills = { getSkills: async () => [], getSkill: async () => undefined };
	// Only the members the agent loop touches are provided.
	const bridge = new CopilotCliAgentBridge(
		{} as never, board as never, sketch as never, {} as never, serial, api, skills as never, txpCourse as never, stats as never
	);
	const tools: ToolStatusEvent[] = [];
	const text: string[] = [];
	bridge.onDidUpdateToolStatus(e => tools.push(e));
	bridge.onDidReceiveChunk(e => text.push(e.chunk));
	return { bridge, tools, text, serial };
}

describe('agent loop', () => {
	it('feeds tool results back to the model until it answers', async () => {
		const api = new FakeApi([
			{ content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'serial_read', arguments: '{"maxLines":5}' } }] },
			{ content: 'All good.' },
		]);
		const { bridge, tools, text } = createBridge(api);
		await bridge.sendMessage('check the serial output', 'm1');

		expect(api.requests.length).toBe(2);
		const second = api.requests[1];
		expect(second[0].role).toBe('system');
		expect(second.some(m => m.role === 'tool' && m.tool_call_id === 'c1')).toBe(true);
		// The user prompt is sent exactly once (regression: it used to be duplicated).
		expect(second.filter(m => m.role === 'user').length).toBe(1);
		expect(tools.map(t => t.status)).toEqual(['running', 'done']);
		expect(text.join('')).toContain('All good.');
		expect(bridge.isBusy).toBe(false);
	});

	it('sends provider data on tool calls back unchanged (Gemini rejects the next step without it)', async () => {
		const extra_content = { google: { thought_signature: 'SIG' } };
		const api = new FakeApi([
			{ content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'serial_read', arguments: '{}' }, extra_content }] },
			{ content: 'ok' },
		]);
		await createBridge(api).bridge.sendMessage('read it', 'm1');
		expect(api.requests[1].find(m => m.role === 'assistant')).toMatchObject({ tool_calls: [{ id: 'c1', extra_content }] });
	});

	it('asks before sending to the board and respects Skip', async () => {
		const api = new FakeApi([
			{ content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'serial_write', arguments: '{"data":"MOTOR ON"}' } }] },
			{ content: 'ok' },
		]);
		const { bridge, serial, tools } = createBridge(api);
		bridge.onDidRequestConfirmation(e => bridge.resolveConfirmation(e.confirmationId, 'skip'));
		await bridge.sendMessage('turn on the motor', 'm1');
		expect(serial.writes).toEqual([]);
		expect(tools.at(-1)?.status).toBe('skipped');
		const toolMsg = api.requests[1].find(m => m.role === 'tool');
		expect(toolMsg?.content).toContain('declined');
	});

	it('runs serial_exchange after approval and remembers "allow for session"', async () => {
		const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'serial_exchange', arguments: '{"send":"CAL ZERO","waitFor":"^OK","timeoutMs":1000}' } });
		const api = new FakeApi([
			{ content: '', toolCalls: [call('c1')] },
			{ content: '', toolCalls: [call('c2')] },
			{ content: 'calibrated' },
		]);
		const { bridge, serial } = createBridge(api);
		let asked = 0;
		bridge.onDidRequestConfirmation(e => {
			asked++;
			bridge.resolveConfirmation(e.confirmationId, 'allowSession');
		});
		await bridge.sendMessage('calibrate', 'm1');
		expect(asked).toBe(1);
		expect(serial.writes).toEqual(['CAL ZERO', 'CAL ZERO']);
		const result = api.requests[1].find(m => m.role === 'tool');
		expect(result?.content).toContain('Matched');
		expect(result?.content).toContain('OK CAL ZERO');
	});

	it('runs slash commands without calling the model', async () => {
		const api = new FakeApi([]);
		const { bridge, text } = createBridge(api);
		await bridge.sendMessage('/help', 'm1');
		expect(api.requests.length).toBe(0);
		expect(text.join('')).toContain('/calibrate');
		await bridge.sendMessage('/nope', 'm2');
		expect(text.join('')).toContain('Unknown command');
	});

	it('cancels a pending confirmation and still records a result for every tool call', async () => {
		const api = new FakeApi([
			{ content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'upload', arguments: '{}' } }, { id: 'c2', type: 'function', function: { name: 'serial_read', arguments: '{}' } }] },
		]);
		const { bridge } = createBridge(api);
		bridge.onDidRequestConfirmation(() => bridge.cancel());
		await bridge.sendMessage('upload it', 'm1');
		expect(bridge.isBusy).toBe(false);
		// Next turn: the transcript must contain results for both tool calls.
		api.requests.length = 0;
		await bridge.sendMessage('hi', 'm2');
		const ids = api.requests[0].filter(m => m.role === 'tool').map(m => (m as { tool_call_id: string }).tool_call_id);
		expect(ids).toEqual(['c1', 'c2']);
		const c2 = api.requests[0].find(m => m.role === 'tool' && m.tool_call_id === 'c2');
		expect(c2?.content).toBe('Cancelled by user.');
	});
});

describe('TXP course mode in the agent loop', () => {
	const fakeCourse = (enabled: boolean) => ({
		isEnabled: () => enabled,
		getCourseContext: async () => 'COURSE_CONTEXT_TEXT',
		getLessons: async () => [],
		getSnapshot: () => ({ siteUrl: 'https://txpclass.com/' }),
		getLessonUrl: (n: number, section?: string) => `https://txpclass.com/lessons/${n}${section ? `#${section}` : ''}`,
		searchSummaries: async () => [{ section: { lesson: 3, id: 'btn', title: 'Buttons' }, snippet: 'INPUT_PULLUP keeps the pin HIGH' }],
	});

	it('adds the course prompt and tools only while TXP mode is on', async () => {
		const on = new FakeApi([{ content: 'hi' }]);
		await createBridge(on, fakeSerial(), fakeCourse(true)).bridge.sendMessage('what did we learn?', 'm1');
		expect(on.offeredTools[0]).toContain('search_course_summaries');
		expect(on.offeredTools[0]).toContain('replace_in_file');
		expect(on.requests[0][0].content).toContain('COURSE_CONTEXT_TEXT');

		const off = new FakeApi([{ content: 'hi' }]);
		await createBridge(off, fakeSerial(), fakeCourse(false)).bridge.sendMessage('hello', 'm1');
		expect(off.offeredTools[0]).not.toContain('search_course_summaries');
		expect(off.requests[0][0].content).not.toContain('COURSE_CONTEXT_TEXT');
	});

	it('counts the kind of request without showing the mark', async () => {
		const record = vi.fn();
		const api = new FakeApi([{ content: 'Done.\n<!--kind:full_code-->' }, { content: 'No mark' }]);
		const { bridge, text } = createBridge(api, fakeSerial(), fakeCourse(true), { state: 'on', record });
		await bridge.sendMessage('write it', 'm1');
		await bridge.sendMessage('and now?', 'm2');
		expect(text).toEqual(['Done.\n', 'No mark']);
		expect(record.mock.calls).toEqual([[{ event: 'request', kind: 'full_code' }], [{ event: 'request', kind: 'other' }]]);
		expect(api.requests[0][0].content).toContain('<!--kind:');

		const off = new FakeApi([{ content: 'Hi <!--kind:not_code-->' }]);
		const quiet = createBridge(off, fakeSerial(), fakeCourse(true), { state: 'off', record });
		await quiet.bridge.sendMessage('hello', 'm3');
		expect(quiet.text).toEqual(['Hi ']);
		expect(record).toHaveBeenCalledTimes(2);
		expect(off.requests[0][0].content).not.toContain('<!--kind:');
	});

	it('runs search_course_summaries and feeds the result back to the model', async () => {
		const api = new FakeApi([
			{ content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'search_course_summaries', arguments: '{"query":"pull-up"}' } }] },
			{ content: 'See lesson 3.' },
		]);
		await createBridge(api, fakeSerial(), fakeCourse(true)).bridge.sendMessage('what is a pull-up?', 'm1');
		const toolMessage = api.requests[1].find(m => m.role === 'tool');
		expect(toolMessage?.content).toContain('INPUT_PULLUP keeps the pin HIGH');
		expect(toolMessage?.content).toContain('https://txpclass.com/lessons/3#btn');
	});
});
