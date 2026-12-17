/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { IBoardContextService } from '../../services/vscode-node/boardContextService';
import { ISketchService } from '../../services/vscode-node/sketchService';
import { ISerialTelemetryService } from '../../services/vscode-node/serialTelemetryService';

import { ArduinoCompileOutput, ArduinoCompileParams, ArduinoCompileTool } from './arduinoCompileTool';
import { ArduinoFixErrorsTool, FixErrorsOutput } from './arduinoFixErrorsTool';
import { ArduinoUploadTool, UploadParams, UploadToolOutput } from './arduinoUploadTool';
import { ArduinoLibraryTool, LibraryParams, LibraryToolOutput } from './arduinoLibraryTool';
import { ArduinoPinoutTool, PinoutOutput, PinoutParams } from './arduinoPinoutTool';
import { ArduinoCrashDecodeTool, CrashDecodeOutput, CrashDecodeParams } from './arduinoCrashDecodeTool';
import { ArduinoCircuitDiagramTool, CircuitOutput, CircuitParams } from './arduinoCircuitDiagramTool';

/** What any of the registry's tools can return. */
export type ArduinoToolOutput = ArduinoCompileOutput | FixErrorsOutput | UploadToolOutput | LibraryToolOutput | PinoutOutput | CrashDecodeOutput | CircuitOutput;

export interface ArduinoToolDefinition {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export class ArduinoToolsRegistry {
	public readonly compileTool: ArduinoCompileTool;
	public readonly fixErrorsTool: ArduinoFixErrorsTool;
	public readonly uploadTool: ArduinoUploadTool;
	public readonly libraryTool: ArduinoLibraryTool;
	public readonly pinoutTool: ArduinoPinoutTool;
	public readonly crashDecodeTool: ArduinoCrashDecodeTool;
	public readonly circuitDiagramTool: ArduinoCircuitDiagramTool;

	constructor(
		arduinoCliService: IArduinoCliService,
		boardContextService: IBoardContextService,
		sketchService: ISketchService,
		serialTelemetryService: ISerialTelemetryService
	) {
		this.compileTool = new ArduinoCompileTool(arduinoCliService, boardContextService, sketchService);
		this.fixErrorsTool = new ArduinoFixErrorsTool(arduinoCliService, boardContextService, sketchService);
		this.uploadTool = new ArduinoUploadTool(arduinoCliService, boardContextService, sketchService);
		this.libraryTool = new ArduinoLibraryTool(arduinoCliService);
		this.pinoutTool = new ArduinoPinoutTool(boardContextService);
		this.crashDecodeTool = new ArduinoCrashDecodeTool(serialTelemetryService, sketchService);
		this.circuitDiagramTool = new ArduinoCircuitDiagramTool(boardContextService);
	}

	public getToolDefinitions(): ArduinoToolDefinition[] {
		return [
			{
				name: ArduinoCompileTool.toolName,
				description: ArduinoCompileTool.description,
				parameters: {
					type: 'object',
					properties: {
						sketchPath: { type: 'string', description: 'Path to sketch folder (defaults to active sketch)' },
						fqbn: { type: 'string', description: 'Target board FQBN (e.g. arduino:avr:uno)' }
					}
				}
			},
			{
				name: ArduinoFixErrorsTool.toolName,
				description: ArduinoFixErrorsTool.description,
				parameters: {
					type: 'object',
					properties: {
						errorLog: { type: 'string', description: 'Compiler error output (optional, compiles sketch if omitted)' }
					}
				}
			},
			{
				name: ArduinoUploadTool.toolName,
				description: ArduinoUploadTool.description,
				parameters: {
					type: 'object',
					properties: {
						sketchPath: { type: 'string', description: 'Path to sketch folder' },
						fqbn: { type: 'string', description: 'Target board FQBN' },
						port: { type: 'string', description: 'Serial port (e.g. COM3 or /dev/cu.usbmodem...)' }
					}
				}
			},
			{
				name: ArduinoLibraryTool.toolName,
				description: ArduinoLibraryTool.description,
				parameters: {
					type: 'object',
					properties: {
						action: { type: 'string', enum: ['search', 'install'], description: 'Whether to search or install' },
						libraryName: { type: 'string', description: 'Name of the library' }
					},
					required: ['action', 'libraryName']
				}
			},
			{
				name: ArduinoPinoutTool.toolName,
				description: ArduinoPinoutTool.description,
				parameters: {
					type: 'object',
					properties: {
						fqbn: { type: 'string', description: 'Board FQBN (optional)' },
						checkPin: { type: ['string', 'number'], description: 'Pin to check' },
						capability: { type: 'string', enum: ['pwm', 'analog', 'interrupt', 'i2c', 'spi'], description: 'Capability to validate' }
					}
				}
			},
			{
				name: ArduinoCrashDecodeTool.toolName,
				description: ArduinoCrashDecodeTool.description,
				parameters: {
					type: 'object',
					properties: {
						serialSnippet: { type: 'string', description: 'Crash or serial log text' }
					},
					required: ['serialSnippet']
				}
			},
			{
				name: ArduinoCircuitDiagramTool.toolName,
				description: ArduinoCircuitDiagramTool.description,
				parameters: {
					type: 'object',
					properties: {
						componentName: { type: 'string', description: 'Sensor, actuator, or component name' },
						fqbn: { type: 'string', description: 'Board FQBN (optional)' }
					},
					required: ['componentName']
				}
			}
		];
	}

	/**
	 * Runs the tool called `name`. `params` are the model's tool-call arguments, parsed from JSON:
	 * their shape is not checked here, only by each tool.
	 */
	public async dispatch(name: string, params: object): Promise<ArduinoToolOutput> {
		switch (name) {
			case ArduinoCompileTool.toolName:
				return await this.compileTool.execute(params as ArduinoCompileParams);
			case ArduinoFixErrorsTool.toolName:
				return await this.fixErrorsTool.execute(params as { errorLog?: string });
			case ArduinoUploadTool.toolName:
				return await this.uploadTool.execute(params as UploadParams);
			case ArduinoLibraryTool.toolName:
				return await this.libraryTool.execute(params as LibraryParams);
			case ArduinoPinoutTool.toolName:
				return await this.pinoutTool.execute(params as PinoutParams);
			case ArduinoCrashDecodeTool.toolName:
				return await this.crashDecodeTool.execute(params as CrashDecodeParams);
			case ArduinoCircuitDiagramTool.toolName:
				return await this.circuitDiagramTool.execute(params as CircuitParams);
			default:
				throw new Error(`Unknown Arduino tool: ${name}`);
		}
	}
}
