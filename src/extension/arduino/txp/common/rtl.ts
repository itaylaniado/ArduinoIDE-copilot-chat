/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Arduino IDE shows notifications left-to-right, which scrambles Hebrew mixed with English names and numbers.
 * The invisible Unicode marks (RLI, PDI) make the whole message read right-to-left.
 */
export function rtl(text: string): string {
	return `\u2067${text}\u2069`;
}
