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
import { addEvent, classifyCompileError, dayOf, NOTICE_VERSION, StatEvent, StatsReport, weekOf } from '../common/stats';

/** The teacher turns statistics on and off for everyone with this file. Fixed on purpose, like the update address. */
const CONFIG_URL = 'https://txpclass.com/copilot/stats.json';
const APPS_SCRIPT_URL = /^https:\/\/script\.google\.com\/(?:a\/)?macros\/(?:[\w.-]+\/)?s\/[\w-]+\/exec$/;
const STARTUP_DELAY_MS = 5_000;
const SYNC_EVERY_MS = 30 * 60 * 1000;
/** Weeks that could not be sent are given up after this many. */
const KEEP_WEEKS = 5;

/** `unavailable`: the teacher does not collect statistics. `notice`: on, but the student did not confirm the notice yet. */
export type StatsState = 'unavailable' | 'notice' | 'on' | 'off';

export interface IStatsService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeState: Event<StatsState>;
	readonly state: StatsState;
	/** Counts unless the student turned it off. */
	record(event: StatEvent): void;
	/** Turning off also deletes this week's numbers, here and from the teacher's sheet. */
	setEnabled(enabled: boolean): void;
	/** The student can see the notice. Nothing is sent before that. */
	noticeShown(): void;
	/** Look up whether the teacher collects statistics, then send what is waiting. */
	sync(): Promise<void>;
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
	noticeShown(): void { }
	async sync(): Promise<void> { }
	getReports(): StatsReport[] { return []; }
}

type ActiveHow = Extract<StatEvent, { event: 'active' }>['how'];

interface StoredWeek extends StatsReport {
	readonly sent: boolean;
	/** False while no numbers of this week have left the computer, so there is nothing to delete from the sheet. */
	readonly posted?: boolean;
}

interface Stored {
	readonly url?: string;
	/** Undefined until the student answers the notice. Counts as on. */
	readonly enabled?: boolean;
	/** Which notice the student saw and which one they confirmed, see NOTICE_VERSION. */
	readonly shownNotice?: number;
	readonly confirmedNotice?: number;
	/** The last day that was counted for each kind of `active`. */
	readonly activeDays?: Partial<Record<ActiveHow, string>>;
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
	private _openedCounted = false;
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
		const repeat = setInterval(() => void this.sync(), SYNC_EVERY_MS);
		this._register({
			dispose: () => {
				clearTimeout(start);
				clearInterval(repeat);
			}
		});
	}

	get state(): StatsState {
		const { url, enabled, confirmedNotice } = this._read();
		if (!url || !this._course.isEnabled()) {
			return 'unavailable';
		}
		if (enabled === false) {
			return 'off';
		}
		return enabled && confirmedNotice === NOTICE_VERSION ? 'on' : 'notice';
	}

	record(event: StatEvent): void {
		if (this._isCounting()) {
			this._countDay('used');
			this._add(event);
		}
	}

	private _isCounting(): boolean {
		const state = this.state;
		return state === 'on' || state === 'notice';
	}

	/** Once a day, however many windows are open. */
	private _countDay(how: ActiveHow): void {
		const stored = this._read();
		const today = dayOf(new Date());
		if (stored.activeDays?.[how] !== today) {
			this._write({ ...stored, activeDays: { ...stored.activeDays, [how]: today } });
			this._add({ event: 'active', how });
		}
	}

	private _add(event: StatEvent): void {
		const { meta } = this._course.getSnapshot();
		const stored = this._read();
		const now = weekOf(new Date());
		const week: StoredWeek = stored.weeks.find(w => w.week === now) ?? { version: 1, id: randomUUID(), week: now, course: '', rows: [], sent: false, posted: false };
		const updated: StoredWeek = { ...week, course: meta.courseName ?? week.course, rows: addEvent(week.rows, event, meta.lessonsCovered ?? 0), sent: false };
		this._write({ ...stored, weeks: [...stored.weeks.filter(w => w.week !== now), updated].slice(-KEEP_WEEKS) });
	}

	setEnabled(enabled: boolean): void {
		const stored = this._read();
		// Empty totals replace what the sheet has for these ids
		const weeks = enabled ? stored.weeks : stored.weeks.filter(w => w.posted !== false).map(w => ({ ...w, rows: [], sent: false }));
		this._write({ ...stored, enabled, weeks, shownNotice: NOTICE_VERSION, confirmedNotice: enabled ? NOTICE_VERSION : undefined, activeDays: enabled ? stored.activeDays : undefined });
		this._fireIfChanged();
		if (!enabled) {
			void this.send();
		}
	}

	noticeShown(): void {
		const stored = this._read();
		if (stored.shownNotice !== NOTICE_VERSION) {
			this._write({ ...stored, shownNotice: NOTICE_VERSION });
			void this.send();
		}
	}

	getReports(): StatsReport[] {
		return this._read().weeks.filter(w => w.rows.length > 0).map(toReport);
	}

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
		if (!this._openedCounted && this._isCounting()) {
			this._openedCounted = true;
			this._countDay('opened');
		}
		await this.send();
	}

	async send(): Promise<void> {
		const { url, weeks, enabled, shownNotice } = this._read();
		const informed = shownNotice === NOTICE_VERSION || enabled === false;
		if (!url || !informed || this._sending) {
			return;
		}
		this._sending = true;
		try {
			for (const week of weeks.filter(w => !w.sent)) {
				this._markPosted(week.id);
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

	/** Before sending: the numbers may arrive even if the answer gets lost. */
	private _markPosted(id: string): void {
		const stored = this._read();
		this._write({ ...stored, weeks: stored.weeks.map(w => w.id === id ? { ...w, posted: true } : w) });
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
		if (this._isCounting()) {
			this._countDay('used');
		}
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
