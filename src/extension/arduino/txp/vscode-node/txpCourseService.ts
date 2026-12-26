/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as https from 'https';
import { URL } from 'url';
import { createServiceIdentifier } from '../../../../util/common/services';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { IVSCodeExtensionContext } from '../../../../platform/extContext/common/extensionContext';
import {
	TxpCourseMeta, TxpLesson, TxpLessonSection, TxpSearchHit,
	includePublishedLessons, parseCourseMeta, parseLessonSections, parseLessonsFromCourseJs, parseLessonsFromHomeHtml, searchSections
} from '../common/txpParsing';

export const TXP_CONFIG_SECTION = 'arduino.copilot.txp';

const CACHE_KEY_COURSE = 'txp.cache.course';
const CACHE_KEY_LESSONS = 'txp.cache.lessons';
const CACHE_KEY_LESSON_PREFIX = 'txp.cache.lesson.';

interface CachedEntry<T> {
	readonly value: T;
	readonly fetchedAt: number;
	readonly url: string;
}

/** What the rest of the extension sees about the course right now. */
export interface TxpCourseSnapshot {
	readonly enabled: boolean;
	readonly siteUrl: string;
	readonly courseText: string | undefined;
	readonly meta: TxpCourseMeta;
	readonly lessons: readonly TxpLesson[];
	readonly fetchedAt: number | undefined;
	readonly lastError: string | undefined;
}

export interface ITxpCourseService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<TxpCourseSnapshot>;
	isEnabled(): boolean;
	getSiteUrl(): string;
	getSnapshot(): TxpCourseSnapshot;
	/** Re-download course.txt and the lesson list if they are older than the refresh interval (or always when `force`). */
	refresh(force?: boolean): Promise<TxpCourseSnapshot>;
	/** Course text for the AI's system prompt; downloads it first if nothing is cached yet. */
	getCourseContext(): Promise<string | undefined>;
	getLessons(): Promise<readonly TxpLesson[]>;
	getLessonUrl(lesson: number, sectionId?: string): string;
	getLessonSections(lesson: number): Promise<readonly TxpLessonSection[]>;
	searchSummaries(query: string, lesson?: number, limit?: number): Promise<TxpSearchHit[]>;
}

export const ITxpCourseService = createServiceIdentifier<ITxpCourseService>('ITxpCourseService');

/**
 * Keeps the TXP course context (https://txpclass.com/course.txt) and the lesson summaries
 * available to the AI assistant. The course file is rewritten by the teacher each week, so it is
 * re-downloaded whenever the cached copy is older than `arduino.copilot.txp.refreshHours`,
 * and the last good copy is kept in global state for offline use.
 */
export class TxpCourseService extends Disposable implements ITxpCourseService {
	declare _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<TxpCourseSnapshot>());
	public readonly onDidChange: Event<TxpCourseSnapshot> = this._onDidChange.event;

	private _course: CachedEntry<string> | undefined;
	private _lessons: CachedEntry<TxpLesson[]> | undefined;
	private readonly _lessonSections = new Map<number, CachedEntry<TxpLessonSection[]>>();
	private _lastError: string | undefined;
	private _inflight: Promise<TxpCourseSnapshot> | undefined;

	constructor(
		@IVSCodeExtensionContext private readonly extensionContext: IVSCodeExtensionContext
	) {
		super();
		const state = this.extensionContext?.globalState;
		this._course = state?.get<CachedEntry<string>>(CACHE_KEY_COURSE);
		this._lessons = state?.get<CachedEntry<TxpLesson[]>>(CACHE_KEY_LESSONS);

		this._register(vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(TXP_CONFIG_SECTION)) {
				this._onDidChange.fire(this.getSnapshot());
				if (this.isEnabled()) {
					void this.refresh(true);
				}
			}
		}));

		if (this.isEnabled()) {
			// Background refresh at startup; never blocks activation.
			void this.refresh(false);
			const hours = Math.max(1, this.config().get<number>('refreshHours', 1));
			const timer = setInterval(() => void this.refresh(false), hours * 3600 * 1000);
			this._register({ dispose: () => clearInterval(timer) });
		}
	}

	private config(): vscode.WorkspaceConfiguration {
		return vscode.workspace.getConfiguration(TXP_CONFIG_SECTION);
	}

	public isEnabled(): boolean {
		return this.config().get<boolean>('enabled', true);
	}

	public getSiteUrl(): string {
		const url = this.config().get<string>('siteUrl', 'https://txpclass.com/') || 'https://txpclass.com/';
		return url.endsWith('/') ? url : url + '/';
	}

	private getCourseFileUrl(): string {
		const configured = this.config().get<string>('courseContextUrl', '');
		return configured || new URL('course.txt', this.getSiteUrl()).toString();
	}

	private isStale(entry: CachedEntry<unknown> | undefined, url: string): boolean {
		if (!entry || entry.url !== url) {
			return true;
		}
		const hours = Math.max(1, this.config().get<number>('refreshHours', 1));
		return Date.now() - entry.fetchedAt > hours * 3600 * 1000;
	}

	public getSnapshot(): TxpCourseSnapshot {
		const courseText = this._course?.value;
		const lessons = this._lessons?.value ?? [];
		return {
			enabled: this.isEnabled(),
			siteUrl: this.getSiteUrl(),
			courseText,
			meta: includePublishedLessons(courseText ? parseCourseMeta(courseText) : {}, lessons),
			lessons,
			fetchedAt: this._course?.fetchedAt,
			lastError: this._lastError,
		};
	}

	public refresh(force = false): Promise<TxpCourseSnapshot> {
		if (!this._inflight) {
			this._inflight = this.doRefresh(force).finally(() => {
				this._inflight = undefined;
			});
		}
		return this._inflight;
	}

	private async doRefresh(force: boolean): Promise<TxpCourseSnapshot> {
		if (!this.isEnabled()) {
			return this.getSnapshot();
		}
		const errors: string[] = [];
		let changed = false;

		const courseUrl = this.getCourseFileUrl();
		if (force || this.isStale(this._course, courseUrl)) {
			try {
				const text = await fetchText(courseUrl);
				if (text.trim().length > 0) {
					changed = changed || text !== this._course?.value;
					this._course = { value: text, fetchedAt: Date.now(), url: courseUrl };
					await this.extensionContext?.globalState.update(CACHE_KEY_COURSE, this._course);
				}
			} catch (e) {
				errors.push(`course.txt: ${errorMessage(e)}`);
			}
		}

		const siteUrl = this.getSiteUrl();
		if (force || this.isStale(this._lessons, siteUrl)) {
			try {
				const lessons = await this.downloadLessonList(siteUrl);
				if (lessons.length > 0) {
					const before = JSON.stringify(this._lessons?.value ?? []);
					changed = changed || before !== JSON.stringify(lessons);
					this._lessons = { value: lessons, fetchedAt: Date.now(), url: siteUrl };
					await this.extensionContext?.globalState.update(CACHE_KEY_LESSONS, this._lessons);
					if (force) {
						this._lessonSections.clear();
					}
				}
			} catch (e) {
				errors.push(`lesson list: ${errorMessage(e)}`);
			}
		}

		const newError = errors.length ? errors.join('; ') : undefined;
		if (newError !== this._lastError) {
			changed = true;
		}
		this._lastError = newError;
		if (newError) {
			console.warn('[TxpCourseService] refresh failed:', newError);
		}

		const snapshot = this.getSnapshot();
		if (changed || force) {
			this._onDidChange.fire(snapshot);
		}
		return snapshot;
	}

	private async downloadLessonList(siteUrl: string): Promise<TxpLesson[]> {
		try {
			const js = await fetchText(new URL('assets/course.js', siteUrl).toString());
			const lessons = parseLessonsFromCourseJs(js);
			if (lessons.length > 0) {
				return lessons;
			}
		} catch {
			// fall through to the home page
		}
		const html = await fetchText(siteUrl);
		return parseLessonsFromHomeHtml(html);
	}

	public async getCourseContext(): Promise<string | undefined> {
		if (!this.isEnabled()) {
			return undefined;
		}
		if (!this._course) {
			await this.refresh(false);
		} else if (this.isStale(this._course, this.getCourseFileUrl())) {
			void this.refresh(false);
		}
		return this._course?.value;
	}

	public async getLessons(): Promise<readonly TxpLesson[]> {
		if (!this._lessons) {
			await this.refresh(false);
		}
		return this._lessons?.value ?? [];
	}

	public getLessonUrl(lesson: number, sectionId?: string): string {
		const known = this._lessons?.value.find(l => l.n === lesson);
		const path = known?.path ?? `lessons/${String(lesson).padStart(2, '0')}/`;
		const url = new URL(path, this.getSiteUrl()).toString();
		return sectionId ? `${url}#${sectionId}` : url;
	}

	public async getLessonSections(lesson: number): Promise<readonly TxpLessonSection[]> {
		const url = this.getLessonUrl(lesson);
		const cacheKey = CACHE_KEY_LESSON_PREFIX + lesson;
		let entry = this._lessonSections.get(lesson) ?? this.extensionContext?.globalState.get<CachedEntry<TxpLessonSection[]>>(cacheKey);
		if (this.isStale(entry, url)) {
			try {
				const html = await fetchText(url);
				entry = { value: parseLessonSections(lesson, html), fetchedAt: Date.now(), url };
				await this.extensionContext?.globalState.update(cacheKey, entry);
			} catch (e) {
				console.warn(`[TxpCourseService] could not load lesson ${lesson}:`, errorMessage(e));
				if (!entry) {
					return [];
				}
			}
		}
		if (entry) {
			this._lessonSections.set(lesson, entry);
		}
		return entry?.value ?? [];
	}

	public async searchSummaries(query: string, lesson?: number, limit = 4): Promise<TxpSearchHit[]> {
		const lessons = await this.getLessons();
		const targets = lesson ? lessons.filter(l => l.n === lesson) : lessons.filter(l => !l.deck);
		const all = await Promise.all((targets.length ? targets.map(l => l.n) : lesson ? [lesson] : [])
			.map(n => this.getLessonSections(n)));
		return searchSections(all.flat(), query, limit);
	}
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** GET a URL as UTF-8 text, following up to 5 redirects. */
export function fetchText(url: string, timeoutMs = 15000, redirects = 5): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, {
			headers: { 'User-Agent': 'TXP-Arduino-Copilot', 'Accept': 'text/plain, text/html, application/javascript, */*' },
			timeout: timeoutMs,
		}, res => {
			const status = res.statusCode ?? 0;
			if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
				res.resume();
				resolve(fetchText(new URL(res.headers.location, url).toString(), timeoutMs, redirects - 1));
				return;
			}
			if (status < 200 || status >= 300) {
				res.resume();
				reject(new Error(`HTTP ${status} for ${url}`));
				return;
			}
			const chunks: Buffer[] = [];
			res.on('data', (c: Buffer) => chunks.push(c));
			res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
			res.on('error', reject);
		});
		req.on('timeout', () => req.destroy(new Error(`Timed out fetching ${url}`)));
		req.on('error', reject);
	});
}
