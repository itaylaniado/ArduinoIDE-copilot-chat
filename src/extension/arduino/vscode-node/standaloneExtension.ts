/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ExtensionContext } from 'vscode';
import { IVSCodeExtensionContext } from '../../../platform/extContext/common/extensionContext';
import { InstantiationServiceBuilder } from '../../../util/common/services';
import { SyncDescriptor } from '../../../util/vs/platform/instantiation/common/descriptors';
import { ChatHistoryService, IChatHistoryService } from '../history/vscode-node/chatHistoryService';
import { IRecommendedExtensionsService, RecommendedExtensionsService } from '../recommend/vscode-node/recommendedExtensionsService';
import { IChatModelService } from '../services/common/chatModelService';
import { ArduinoCliService, IArduinoCliService } from '../services/vscode-node/arduinoCliService';
import { BoardContextService, IBoardContextService } from '../services/vscode-node/boardContextService';
import { GeminiApiService, IGeminiApiService } from '../services/vscode-node/geminiApiService';
import { GeminiChatModelService } from '../services/vscode-node/geminiChatModelService';
import { ISerialSessionService, SerialSessionService } from '../services/vscode-node/serialSessionService';
import { ISerialTelemetryService, SerialTelemetryService } from '../services/vscode-node/serialTelemetryService';
import { ISketchService, SketchService } from '../services/vscode-node/sketchService';
import { ISkillsService, SkillsService } from '../services/vscode-node/skillsService';
import { registerStatsCommand } from '../stats/vscode-node/statsCommand';
import { IStatsService, StatsService } from '../stats/vscode-node/statsService';
import { ITxpCourseService, TxpCourseService } from '../txp/vscode-node/txpCourseService';
import { TxpUpdater } from '../update/vscode-node/txpUpdater';
import { ArduinoContribution } from './arduinoContribution';

/**
 * Entry point of the TXP Copilot student package: the Arduino chat and TXP course features only.
 * Chat runs on the student's own Gemini key; Copilot is left out.
 *
 * Keep imports inside `src/extension/arduino` and the small utilities it uses. The rest of the
 * extension pulls in packages that may not be redistributed; script/txp/build.ts fails if that happens.
 */
export function activate(context: ExtensionContext): void {
	const builder = new InstantiationServiceBuilder();
	builder.define(IVSCodeExtensionContext, context as IVSCodeExtensionContext);
	builder.define(IArduinoCliService, new SyncDescriptor(ArduinoCliService));
	builder.define(IBoardContextService, new SyncDescriptor(BoardContextService));
	builder.define(ISketchService, new SyncDescriptor(SketchService));
	builder.define(ISerialTelemetryService, new SyncDescriptor(SerialTelemetryService));
	builder.define(ISerialSessionService, new SyncDescriptor(SerialSessionService));
	builder.define(ISkillsService, new SyncDescriptor(SkillsService));
	builder.define(ITxpCourseService, new SyncDescriptor(TxpCourseService));
	builder.define(IGeminiApiService, new SyncDescriptor(GeminiApiService));
	builder.define(IChatModelService, new SyncDescriptor(GeminiChatModelService));
	builder.define(IStatsService, new SyncDescriptor(StatsService));
	builder.define(IRecommendedExtensionsService, new SyncDescriptor(RecommendedExtensionsService));
	builder.define(IChatHistoryService, new SyncDescriptor(ChatHistoryService));

	const instantiationService = builder.seal();
	const updater = new TxpUpdater(context);
	context.subscriptions.push(instantiationService, instantiationService.createInstance(ArduinoContribution), updater);
	context.subscriptions.push(instantiationService.invokeFunction(accessor => registerStatsCommand(accessor.get(IStatsService))));
	updater.checkAutomatically();
}
