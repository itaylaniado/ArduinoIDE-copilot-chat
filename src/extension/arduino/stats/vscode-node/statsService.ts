/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { IVSCodeExtensionContext } from '../../../../platform/extContext/common/extensionContext';
import { createServiceIdentifier } from '../../../../util/common/services';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { download, HttpStatusError, postJson } from '../../services/vscode-node/httpsClient';
import { ITxpCourseService } from '../../txp/vscode-node/txpCourseService';
import { addEvent, classifyCompileError, StatEvent, StatsReport, weekOf } from '../common/stats';

/** The teacher turns statistics on and off for everyone with this file. Fixed on purpose, like the update address. */
const CONFIG_URL = 'https://txpclass.com/copilot/stats.json';
const APPS_SCRIPT_URL = /^https:\/\/script\.google\.com\/(?:a\/)?macros\/(?:[\w.-]+\/)?s\/[\w-]+\/exec$/;
const STARTUP_DELAY_MS = 5_000;
const SEND_EVERY_MS = 30 * 60 * 1000;
/** Weeks that could not be sent are given up after this many. */
const KEEP_WEEKS = 5;

/** `unavailable`: the teacher does not collect statistics. `ask`: the student did not answer yet. */
export type StatsState = 'unavailable' | 'ask' | 'on' | 'off';

export interface IStatsService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeState: Event<StatsState>;
	readonly state: StatsState;
	/** Counts only while the student agrees. */
	record(event: StatEvent): void;
	/** Turning off also deletes this week's numbers, here and from the teacher's sheet. */
	setEnabled(enabled: boolean): void;
	/** Exactly what is sent. */
	getReports(): StatsReport[];
}

export const IStatsService = createServiceIdentifier<IStatsService>('IStatsService');

/** For the full extension, which is not for students. */
export class NoStatsService implements IStatsService {
	declare _serviceBrand: undefined;
	readonly onDidChangeState = Event.None;
	readonly state = 'unavailable';
	record(): void { }
	setEnabled(): void { }
	getReports(): StatsReport[] { return []; }
}

interface StoredWeek extends StatsReport {
	readonly sent: boolean;
}

interface Stored {
	readonly url?: string;
	readonly enabled?: boolean;
	readonly weeks: readonly StoredWeek[];
}

export class StatsService extends Disposable implements IStatsService {
	declare _serviceBrand: undefined;

	private readonly _onDidChangeState = this._register(new Emitter<StatsState>());
	readonly onDidChangeState = this._onDidChangeState.event;

	/** A file and not globalState, because every Arduino IDE window has its own copy of globalState. */
	private readonly _file: string;
	private _failedCompiles = 0;
	private _sending = false;
	private _lastState: StatsState;

	constructor(
		@IVSCodeExtensionContext context: IVSCodeExtensionContext,
		@IArduinoCliService cli: IArduinoCliService,
		@ITxpCourseService private readonly _course: ITxpCourseService
	) {
		super();
		this._file = path.join(context.globalStorageUri.fsPath, 'statistics.json');
		this._lastState = this.state;
		this._register(cli.onDidCompile(({ success, output }) => this._recordCompile(success, output)));

		const start = setTimeout(() => void this.sync(), STARTUP_DELAY_MS);
		const repeat = setInterval(() => void this.send(), SEND_EVERY_MS);
		this._register({
			dispose: () => {
				clearTimeout(start);
				clearInterval(repeat);
			}
		});
	}

	get state(): StatsState {
		const { url, enabled } = this._read();
		if (!url || !this._course.isEnabled()) {
			return 'unavailable';
		}
		return enabled === undefined ? 'ask' : enabled ? 'on' : 'off';
	}

	record(event: StatEvent): void {
		if (this.state !== 'on') {
			return;
		}
		const { meta } = this._course.getSnapshot();
		const stored = this._read();
		const now = weekOf(new Date());
		const week: StoredWeek = stored.weeks.find(w => w.week === now) ?? { version: 1, id: randomUUID(), week: now, course: '', rows: [], sent: false };
		const updated: StoredWeek = { ...week, course: meta.courseName ?? week.course, rows: addEvent(week.rows, event, meta.lessonsCovered ?? 0), sent: false };
		this._write({ ...stored, weeks: [...stored.weeks.filter(w => w.week !== now), updated].slice(-KEEP_WEEKS) });
	}

	setEnabled(enabled: boolean): void {
		const stored = this._read();
		// Empty totals replace what the sheet has for these ids
		const weeks = enabled ? stored.weeks : stored.weeks.map(w => ({ ...w, rows: [], sent: false }));
		this._write({ ...stored, enabled, weeks });
		this._fireIfChanged();
		if (!enabled) {
			void this.send();
		}
	}

	getReports(): StatsReport[] {
		return this._read().weeks.filter(w => w.rows.length > 0).map(toReport);
	}

	/** Look up where statistics go, then send what is waiting. */
	async sync(): Promise<void> {
		try {
			const { url } = JSON.parse((await download(CONFIG_URL)).toString('utf8')) as { url?: unknown };
			this._write({ ...this._read(), url: typeof url === 'string' && APPS_SCRIPT_URL.test(url) ? url : undefined });
		} catch (err) {
			if (err instanceof HttpStatusError && err.status === 404) {
				this._write({ ...this._read(), url: undefined });
			}
			// Otherwise offline: keep the address that worked last time
		}
		this._fireIfChanged();
		await this.send();
	}

	async send(): Promise<void> {
		const { url, weeks } = this._read();
		if (!url || this._sending) {
			return;
		}
		this._sending = true;
		try {
			for (const week of weeks.filter(w => !w.sent)) {
				const answer = JSON.parse((await postJson(url, toReport(week))).toString('utf8')) as { ok?: boolean; error?: string };
				if (!answer.ok) {
					throw new Error(answer.error ?? 'The sheet did not accept the statistics.');
				}
				this._markSent(week);
			}
		} catch (err) {
			// Not worth bothering the student: it is tried again later
			console.warn('[StatsService] Could not send the statistics:', err);
		} finally {
			this._sending = false;
		}
	}

	private _markSent(sent: StoredWeek): void {
		const stored = this._read();
		const unchanged = (w: StoredWeek) => w.id === sent.id && JSON.stringify(w.rows) === JSON.stringify(sent.rows);
		const current = weekOf(new Date());
		this._write({
			...stored,
			weeks: stored.weeks
				.map(w => unchanged(w) ? { ...w, sent: true } : w)
				// Forget the id as soon as it is not needed
				.filter(w => !w.sent || (w.week === current && w.rows.length > 0)),
		});
	}

	private _recordCompile(success: boolean, output: string): void {
		if (success) {
			if (this._failedCompiles > 0) {
				this.record({ event: 'fixed_after', failures: this._failedCompiles });
			}
			this._failedCompiles = 0;
			return;
		}
		const kind = classifyCompileError(output);
		if (kind) {
			this._failedCompiles++;
			this.record({ event: 'compile_error', kind });
		}
	}

	private _fireIfChanged(): void {
		const state = this.state;
		if (state !== this._lastState) {
			this._lastState = state;
			this._onDidChangeState.fire(state);
		}
	}

	private _read(): Stored {
		try {
			const stored = JSON.parse(fs.readFileSync(this._file, 'utf8')) as Stored;
			return Array.isArray(stored.weeks) ? stored : { weeks: [] };
		} catch {
			return { weeks: [] };
		}
	}

	private _write(stored: Stored): void {
		try {
			fs.mkdirSync(path.dirname(this._file), { recursive: true });
			fs.writeFileSync(`${this._file}.tmp`, JSON.stringify(stored), 'utf8');
			fs.renameSync(`${this._file}.tmp`, this._file);
		} catch (err) {
			console.warn('[StatsService] Could not save the statistics:', err);
		}
	}
}

function toReport({ version, id, week, course, rows }: StoredWeek): StatsReport {
	return { version, id, week, course, rows };
}
