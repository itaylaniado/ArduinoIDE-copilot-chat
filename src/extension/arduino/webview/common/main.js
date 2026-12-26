/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

(function () {
	let vscode;
	try {
		vscode = acquireVsCodeApi();
	} catch (e) {
		console.warn('[Arduino Copilot] acquireVsCodeApi fallback:', e);
		vscode = {
			postMessage: (msg) => console.log('[Webview mock postMessage]', msg),
			setState: () => { },
			getState: () => ({})
		};
	}

	const messagesContainer = document.getElementById('messages');
	const chatInput = document.getElementById('chat-input');
	const sendBtn = document.getElementById('send-btn');
	const boardChip = document.getElementById('active-board-chip');
	const portChip = document.getElementById('active-port-chip');
	const refreshBoardBtn = document.getElementById('refresh-board-btn');
	const authBtn = document.getElementById('auth-btn');
	const authLabel = document.getElementById('auth-label');
	const modelSelectorBtn = document.getElementById('model-selector-btn');
	const modelDropdownMenu = document.getElementById('model-dropdown-menu');
	const activeModelName = document.getElementById('active-model-name');
	const geminiSetup = document.getElementById('gemini-setup');
	const geminiSetupBtn = document.getElementById('gemini-setup-btn');
	const skillsBtn = document.getElementById('skills-btn');
	const skillsCountLabel = document.getElementById('skills-count-label');
	const skillsModalBackdrop = document.getElementById('skills-modal-backdrop');
	const closeSkillsBtn = document.getElementById('close-skills-btn');
	const skillsList = document.getElementById('skills-list');
	const newSkillBtn = document.getElementById('new-skill-btn');
	const txpCourseChip = document.getElementById('txp-course-chip');
	const txpCourseLabel = document.getElementById('txp-course-label');
	const txpOpenSplit = document.getElementById('txp-open-split');
	const txpOpenMain = document.getElementById('txp-open-main');
	const chatTitle = document.getElementById('chat-title');
	const chatHistoryBtn = document.getElementById('chat-history-btn');
	const newChatBtn = document.getElementById('new-chat-btn');
	const statsBanner = document.getElementById('stats-banner');
	const recommendedBtn = document.getElementById('recommended-btn');
	const greeting = messagesContainer ? messagesContainer.firstElementChild : null;
	const assistantName = document.body.classList.contains('txp-mode') ? 'TXP Copilot' : 'Arduino Copilot';

	// TXP course: open the lesson summaries / refresh the weekly course context
	if (txpOpenSplit) {
		txpOpenSplit.addEventListener('click', () => vscode.postMessage({ command: 'openSummaries', mode: 'split' }));
	}
	if (txpOpenMain) {
		txpOpenMain.addEventListener('click', () => vscode.postMessage({ command: 'openSummaries', mode: 'main' }));
	}
	if (txpCourseChip) {
		txpCourseChip.addEventListener('click', () => {
			if (txpCourseLabel) {
				txpCourseLabel.textContent = 'updating…';
			}
			vscode.postMessage({ command: 'refreshCourse' });
		});
		vscode.postMessage({ command: 'getCourseInfo' });
	}

	// Links in assistant answers: course links open inside the IDE, others in the browser
	document.addEventListener('click', (e) => {
		const link = e.target && e.target.closest ? e.target.closest('a.md-link') : null;
		if (link) {
			e.preventDefault();
			vscode.postMessage({ command: 'openLink', url: link.getAttribute('data-href') });
		}
	});

	let isCurrentlySignedIn = authBtn ? authBtn.classList.contains('signed-in') : false;
	let currentAvailableModels = [];
	let currentSelectedModel = 'auto';
	let lastResolvedModel = '';
	let hasGeminiKey = false;
	let statsState = 'unavailable';
	let currentSkills = [];

	if (authBtn) {
		authBtn.addEventListener('click', () => {
			if (isCurrentlySignedIn) {
				vscode.postMessage({ command: 'signOut' });
			} else {
				vscode.postMessage({ command: 'signIn' });
			}
		});
	}

	if (geminiSetupBtn) {
		geminiSetupBtn.addEventListener('click', () => vscode.postMessage({ command: 'setGeminiKey' }));
	}

	// Model Dropdown Toggle & Selection
	if (modelSelectorBtn && modelDropdownMenu) {
		modelSelectorBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const isOpen = modelDropdownMenu.classList.toggle('open');
			if (isOpen) {
				positionModelMenu();
				vscode.postMessage({ command: 'getModels' });
			}
		});

		document.addEventListener('click', (e) => {
			if (!modelSelectorBtn.contains(e.target) && !modelDropdownMenu.contains(e.target)) {
				modelDropdownMenu.classList.remove('open');
			}
		});
	}

	/** Keep the model menu inside the window (the sidebar can be narrow and short). */
	function positionModelMenu() {
		if (!modelSelectorBtn || !modelDropdownMenu || !modelDropdownMenu.classList.contains('open')) {
			return;
		}
		const margin = 8;
		const chip = modelSelectorBtn.getBoundingClientRect();
		const width = Math.min(modelDropdownMenu.offsetWidth, window.innerWidth - 2 * margin);
		const left = Math.max(margin, Math.min(chip.left, window.innerWidth - width - margin));
		const top = chip.bottom + 4;
		modelDropdownMenu.style.left = left + 'px';
		modelDropdownMenu.style.top = top + 'px';
		modelDropdownMenu.style.maxHeight = Math.max(120, window.innerHeight - top - margin) + 'px';
	}
	window.addEventListener('resize', positionModelMenu);

	// Skills Modal Toggle
	if (skillsBtn && skillsModalBackdrop) {
		skillsBtn.addEventListener('click', () => {
			skillsModalBackdrop.classList.add('open');
			vscode.postMessage({ command: 'getSkills' });
		});

		if (closeSkillsBtn) {
			closeSkillsBtn.addEventListener('click', () => {
				skillsModalBackdrop.classList.remove('open');
			});
		}

		skillsModalBackdrop.addEventListener('click', (e) => {
			if (e.target === skillsModalBackdrop) {
				skillsModalBackdrop.classList.remove('open');
			}
		});
	}

	if (newSkillBtn) {
		newSkillBtn.addEventListener('click', () => {
			const name = prompt('Skill Name (e.g. Stepper Motor Control):');
			if (!name || !name.trim()) { return; }
			const description = prompt('Brief description (e.g. Wiring rules and timing guidelines for A4988 driver):') || '';
			vscode.postMessage({
				command: 'createSkill',
				name: name.trim(),
				description: description.trim()
			});
		});
	}

	/** messageId -> { row, blocks, textBlock, text, renderPending } */
	const assistantMessages = new Map();
	let busy = false;
	/** False until the last chat of this sketch was loaded; sending waits for it. */
	let chatLoaded = false;
	let pendingPrompt = '';
	let slashCommands = [];
	let slashIndex = 0;

	const slashMenu = document.getElementById('slash-menu');
	const serialChip = document.getElementById('serial-chip');
	const serialPanel = document.getElementById('serial-panel');
	const serialStatus = document.getElementById('serial-status');
	const serialBaud = document.getElementById('serial-baud');
	const serialToggleBtn = document.getElementById('serial-toggle-btn');
	const serialClearBtn = document.getElementById('serial-clear-btn');
	const serialOutput = document.getElementById('serial-output');
	const serialInput = document.getElementById('serial-input');
	const MAX_SERIAL_LINES = 500;

	// Request initial auth status, models, skills and commands
	vscode.postMessage({ command: 'getAuthStatus' });
	vscode.postMessage({ command: 'getModels' });
	vscode.postMessage({ command: 'getSkills' });
	vscode.postMessage({ command: 'getCommands' });
	vscode.postMessage({ command: 'getChat' });
	vscode.postMessage({ command: 'getStatsState' });
	vscode.postMessage({ command: 'getRecommendedCount' });

	for (const [id, message] of [
		['stats-yes', { command: 'answerStats', enabled: true }],
		['stats-no', { command: 'answerStats', enabled: false }],
		['stats-what', { command: 'showStats' }],
		['stats-btn', { command: 'showStats' }],
		['recommended-btn', { command: 'showRecommended' }],
	]) {
		const btn = document.getElementById(id);
		if (btn) {
			btn.addEventListener('click', () => vscode.postMessage(message));
		}
	}

	/** Statistics are on by default. Nothing is sent before this notice shows, so it does not wait for a Gemini key. */
	function renderStats() {
		if (!statsBanner) {
			return;
		}
		statsBanner.hidden = statsState !== 'notice';
		if (!statsBanner.hidden) {
			vscode.postMessage({ command: 'statsNoticeShown' });
		}
	}

	/** 👍 / 👎 under a new answer. Only the choice is counted. */
	function addFeedback(msg) {
		const row = document.createElement('div');
		row.className = 'feedback-row';
		for (const [label, title, helpful] of [['👍', 'עזר לי', true], ['👎', 'לא עזר לי', false]]) {
			const btn = document.createElement('button');
			btn.textContent = label;
			btn.title = title;
			btn.addEventListener('click', () => {
				vscode.postMessage({ command: 'feedback', helpful });
				btn.classList.add('chosen');
				row.querySelectorAll('button').forEach(b => { b.disabled = true; });
			});
			row.appendChild(btn);
		}
		msg.bubble.appendChild(row);
	}

	if (newChatBtn) {
		newChatBtn.addEventListener('click', () => {
			vscode.postMessage({ command: 'newChat' });
			if (chatInput) { chatInput.focus(); }
		});
	}
	if (chatHistoryBtn) {
		chatHistoryBtn.addEventListener('click', () => vscode.postMessage({ command: 'showChatHistory' }));
	}

	function setBusy(value) {
		busy = value;
		for (const btn of [newChatBtn, chatHistoryBtn]) {
			if (btn) { btn.disabled = value; }
		}
		if (sendBtn) {
			sendBtn.textContent = value ? '■' : '➤';
			sendBtn.title = value ? 'Stop' : 'Send';
			sendBtn.classList.toggle('stop', value);
		}
	}

	// Handle sending messages
	function sendCurrentMessage() {
		if (!chatInput || busy || !chatLoaded) { return; }
		const text = chatInput.value.trim();
		if (!text) { return; }
		hideSlashMenu();

		appendUserMessage(text);
		chatInput.value = '';
		chatInput.style.height = 'auto';

		const replyId = 'msg_' + Date.now();
		createAssistantMessage(replyId).isCommand = text.startsWith('/');
		setBusy(true);

		vscode.postMessage({ command: 'sendMessage', text, replyId });
	}

	if (sendBtn) {
		sendBtn.addEventListener('click', () => {
			if (busy) {
				vscode.postMessage({ command: 'cancel' });
			} else {
				sendCurrentMessage();
			}
		});
	}

	// Slash command menu
	function visibleCommands() {
		const value = chatInput ? chatInput.value : '';
		const m = value.match(/^\/(\w*)$/);
		if (!m) { return []; }
		return slashCommands.filter(c => c.name.startsWith(m[1].toLowerCase()));
	}

	function hideSlashMenu() {
		if (slashMenu) { slashMenu.classList.remove('open'); }
	}

	function renderSlashMenu() {
		if (!slashMenu) { return; }
		const items = visibleCommands();
		if (items.length === 0) {
			hideSlashMenu();
			return;
		}
		slashIndex = Math.min(slashIndex, items.length - 1);
		slashMenu.innerHTML = '';
		items.forEach((c, i) => {
			const item = document.createElement('div');
			item.className = 'slash-item' + (i === slashIndex ? ' active' : '');
			const name = document.createElement('span');
			name.className = 'slash-name';
			name.textContent = '/' + c.name;
			const desc = document.createElement('span');
			desc.className = 'slash-desc';
			desc.textContent = c.description;
			item.appendChild(name);
			item.appendChild(desc);
			item.addEventListener('mousedown', (e) => {
				e.preventDefault();
				completeSlash(c.name);
			});
			slashMenu.appendChild(item);
		});
		slashMenu.classList.add('open');
	}

	function completeSlash(name) {
		if (!chatInput) { return; }
		chatInput.value = '/' + name + ' ';
		chatInput.focus();
		hideSlashMenu();
	}

	if (chatInput) {
		chatInput.addEventListener('keydown', (e) => {
			const menuItems = visibleCommands();
			if (menuItems.length > 0 && slashMenu && slashMenu.classList.contains('open')) {
				if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
					e.preventDefault();
					slashIndex = (slashIndex + (e.key === 'ArrowDown' ? 1 : menuItems.length - 1)) % menuItems.length;
					renderSlashMenu();
					return;
				}
				if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && chatInput.value.length > 1 && !slashCommands.some(c => '/' + c.name === chatInput.value))) {
					e.preventDefault();
					completeSlash(menuItems[slashIndex].name);
					return;
				}
				if (e.key === 'Escape') {
					hideSlashMenu();
					return;
				}
			}
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				sendCurrentMessage();
				return;
			}

			// Explicit Cmd+V / Ctrl+V clipboard paste fallback for Electron webviews
			if ((e.metaKey || e.ctrlKey) && (e.key === 'v' || e.key === 'V')) {
				if (navigator.clipboard && navigator.clipboard.readText) {
					navigator.clipboard.readText().then((clipText) => {
						if (!clipText) { return; }
						const start = chatInput.selectionStart;
						const end = chatInput.selectionEnd;
						const val = chatInput.value;
						chatInput.value = val.substring(0, start) + clipText + val.substring(end);
						chatInput.selectionStart = chatInput.selectionEnd = start + clipText.length;
						chatInput.dispatchEvent(new Event('input'));
					}).catch(() => {
						// Default browser paste handler may still proceed
					});
				}
			}

			// Explicit Cmd+C / Ctrl+C copy
			if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C')) {
				const start = chatInput.selectionStart;
				const end = chatInput.selectionEnd;
				if (start !== end && navigator.clipboard && navigator.clipboard.writeText) {
					const text = chatInput.value.substring(start, end);
					navigator.clipboard.writeText(text).catch(() => { });
				}
			}

			// Explicit Cmd+X / Ctrl+X cut
			if ((e.metaKey || e.ctrlKey) && (e.key === 'x' || e.key === 'X')) {
				const start = chatInput.selectionStart;
				const end = chatInput.selectionEnd;
				if (start !== end && navigator.clipboard && navigator.clipboard.writeText) {
					const text = chatInput.value.substring(start, end);
					navigator.clipboard.writeText(text).then(() => {
						const val = chatInput.value;
						chatInput.value = val.substring(0, start) + val.substring(end);
						chatInput.selectionStart = chatInput.selectionEnd = start;
						chatInput.dispatchEvent(new Event('input'));
					}).catch(() => { });
				}
			}

			// Explicit Cmd+A / Ctrl+A select-all
			if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
				e.preventDefault();
				chatInput.select();
			}
		});

		// Auto-resize input textarea
		chatInput.addEventListener('input', () => {
			slashIndex = 0;
			renderSlashMenu();
			chatInput.style.height = 'auto';
			chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
		});

		// Native paste handler (right-click paste / drag-and-drop text)
		chatInput.addEventListener('paste', () => {
			setTimeout(() => {
				chatInput.style.height = 'auto';
				chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
			}, 0);
		});
	}

	// Arduino IDE handles a shortcut pressed in this panel, and then its menu handles the same key again, so Cmd+N opened
	// two windows and Cmd+U uploaded twice. This stops the menu. Shortcuts that only the menu handles are left alone.
	const isMac = /mac/i.test(navigator.platform);
	const menuOnlyKeys = ['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyY', 'KeyZ', 'KeyH', 'KeyQ'];
	document.addEventListener('keydown', e => {
		const isShortcut = (isMac ? e.metaKey : e.ctrlKey && !e.altKey) && e.key.length === 1;
		const isMenuOnly = menuOnlyKeys.includes(e.code) || (e.code === 'KeyM' && !e.shiftKey);
		if (isShortcut && !isMenuOnly) {
			e.preventDefault();
		}
	});

	// Global copy handler so copying text from chat bubbles or code blocks works reliably
	document.addEventListener('keydown', (e) => {
		if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C')) {
			if (document.activeElement !== chatInput) {
				const sel = window.getSelection();
				if (sel && sel.toString().length > 0 && navigator.clipboard && navigator.clipboard.writeText) {
					navigator.clipboard.writeText(sel.toString()).catch(() => { });
				}
			}
		}
	});

	// Quick Action Chips with event delegation
	document.addEventListener('click', (e) => {
		const target = e.target;
		if (!target) { return; }
		const chip = target.closest('.action-chip');
		if (chip && chatInput && !busy) {
			const actionText = chip.getAttribute('data-action') || chip.textContent.trim();
			chatInput.value = actionText;
			if (actionText.endsWith(' ')) {
				// Commands that need an argument: let the user finish typing.
				chatInput.focus();
			} else {
				sendCurrentMessage();
			}
		}
	});

	if (boardChip) {
		boardChip.addEventListener('click', () => {
			vscode.postMessage({ command: 'selectBoard' });
		});
	}

	if (refreshBoardBtn) {
		refreshBoardBtn.addEventListener('click', () => {
			vscode.postMessage({ command: 'refreshBoard' });
		});
	}

	// Listen to messages from extension host
	window.addEventListener('message', (event) => {
		const message = event.data;
		if (!message) { return; }

		switch (message.type) {
			case 'chunk': {
				appendChunk(message.messageId, message.chunk);
				break;
			}
			case 'toolStatus': {
				updateToolRow(message);
				break;
			}
			case 'fileEdited': {
				const msg = assistantMessages.get(message.messageId);
				if (msg) {
					renderFileEditCard(msg, message);
					scrollToBottom();
				}
				break;
			}
			case 'confirm': {
				renderConfirmation(message);
				break;
			}
			case 'turnDone': {
				const msg = assistantMessages.get(message.messageId);
				if (msg) {
					flushRender(msg);
					msg.row.classList.remove('working');
					msg.row.querySelectorAll('.confirm-card:not(.answered)').forEach(card => card.remove());
					if ((statsState === 'on' || statsState === 'notice') && !msg.isCommand) {
						addFeedback(msg);
					}
				}
				setBusy(false);
				break;
			}
			case 'statsState': {
				statsState = message.state;
				renderStats();
				break;
			}
			case 'recommendedCount': {
				if (recommendedBtn) {
					recommendedBtn.hidden = message.count === 0;
				}
				break;
			}
			case 'loadChat': {
				loadChat(message);
				break;
			}
			case 'chatTitle': {
				setChatTitle(message.title);
				break;
			}
			case 'updateCommands': {
				slashCommands = message.commands || [];
				break;
			}
			case 'serialLines': {
				appendSerialLines(message.lines || []);
				break;
			}
			case 'serialState': {
				updateSerialState(message.state || {});
				break;
			}
			case 'revertResult': {
				if (message.success) {
					const btns = document.querySelectorAll(`.file-edit-revert-btn[data-filename="${message.filename}"]`);
					btns.forEach(btn => {
						btn.textContent = 'Undone';
						btn.classList.add('reverted');
						btn.disabled = true;
					});
				}
				break;
			}
			case 'updateBoardInfo': {
				if (boardChip && message.boardName) { boardChip.textContent = message.boardName; }
				if (portChip) { portChip.textContent = message.port || 'No port'; }
				break;
			}
			case 'updateAuthStatus': {
				isCurrentlySignedIn = !!message.signedIn;
				if (authLabel) {
					authLabel.textContent = message.signedIn ? `👤 ${message.user}` : '🔑 Sign In';
				}
				if (authBtn) {
					if (message.signedIn) {
						authBtn.classList.add('signed-in');
						authBtn.title = `Signed in as ${message.user}. Click to sign out.`;
					} else {
						authBtn.classList.remove('signed-in');
						authBtn.title = 'Click to sign in with GitHub';
					}
				}
				break;
			}
			case 'updateModels': {
				currentAvailableModels = message.models || [];
				currentSelectedModel = message.selectedModel || 'auto';
				hasGeminiKey = !!message.hasGeminiKey;
				if (geminiSetup) {
					geminiSetup.hidden = hasGeminiKey;
				}
				renderModelPicker(currentAvailableModels, currentSelectedModel);
				break;
			}
			case 'resolvedModel': {
				lastResolvedModel = message.model || '';
				renderModelPicker(currentAvailableModels, currentSelectedModel);
				break;
			}
			case 'injectPrompt': {
				if (!chatLoaded) {
					pendingPrompt = message.text || '';
				} else if (chatInput && message.text) {
					chatInput.value = message.text;
					sendCurrentMessage();
				}
				break;
			}
			case 'updateCourseInfo': {
				if (txpCourseLabel) {
					txpCourseLabel.textContent = message.label || 'TXP';
				}
				if (txpCourseChip) {
					txpCourseChip.classList.toggle('offline', !!message.error);
					txpCourseChip.title = message.error
						? 'Could not update: ' + message.error + ' (click to retry)'
						: 'Course info is updated automatically every week. Click to update now.';
				}
				break;
			}
			case 'updateSkills': {
				currentSkills = message.skills || [];
				renderSkillsList(currentSkills);
				break;
			}
		}
	});

	function renderModelPicker(models, selected) {
		const found = models.find(m => m.id === selected);
		const selectedName = found ? found.name : (selected === 'auto' ? (geminiSetup ? 'Gemini' : 'Auto') : selected.replace(/^gemini-key:/, ''));
		if (activeModelName) {
			activeModelName.textContent = selectedName;
		}
		if (modelSelectorBtn) {
			modelSelectorBtn.title = selected === 'auto' && lastResolvedModel
				? `Auto: last reply used ${lastResolvedModel}. Click to switch model.`
				: 'Click to switch AI model';
		}

		if (!modelDropdownMenu) {
			return;
		}
		modelDropdownMenu.innerHTML = '';

		models.forEach((model, index) => {
			const item = document.createElement('div');
			item.className = 'model-dropdown-item' + (model.id === selected ? ' active' : '') + (model.id === 'auto' ? ' auto' : '');
			const name = document.createElement('span');
			name.className = 'model-name';
			name.textContent = model.name + (model.isPreview ? ' (Preview)' : '');
			const meta = document.createElement('span');
			meta.className = 'model-vendor';
			meta.textContent = model.id === 'auto'
				? (lastResolvedModel && selected === 'auto' ? 'using ' + lastResolvedModel : (model.vendor || ''))
				: [model.vendor, typeof model.multiplier === 'number' ? model.multiplier + 'x' : ''].filter(Boolean).join(' · ');
			item.appendChild(name);
			item.appendChild(meta);
			if (model.id === 'auto' && index < models.length - 1) {
				item.classList.add('separated');
			}
			item.addEventListener('click', () => {
				modelDropdownMenu.classList.remove('open');
				vscode.postMessage({
					command: 'selectModel',
					modelId: model.id,
					modelName: model.name
				});
			});
			modelDropdownMenu.appendChild(item);
		});
		if (models.length > 0) {
			modelDropdownMenu.lastElementChild.classList.add('separated');
		}
		addModelMenuAction(hasGeminiKey ? 'Change Gemini API key…' : 'Use your own Gemini API key…', 'setGeminiKey');
		if (hasGeminiKey) {
			addModelMenuAction('Remove Gemini API key', 'removeGeminiKey');
		}
		positionModelMenu();
	}

	function addModelMenuAction(label, command) {
		const item = document.createElement('div');
		item.className = 'model-dropdown-item';
		const name = document.createElement('span');
		name.className = 'model-name';
		name.textContent = label;
		item.appendChild(name);
		item.addEventListener('click', () => {
			modelDropdownMenu.classList.remove('open');
			vscode.postMessage({ command });
		});
		modelDropdownMenu.appendChild(item);
	}

	function renderSkillsList(skills) {
		const activeCount = skills.filter(s => s.enabled).length;
		if (skillsCountLabel) {
			skillsCountLabel.textContent = `Skills (${activeCount})`;
		}

		if (!skillsList) { return; }
		skillsList.innerHTML = '';

		if (skills.length === 0) {
			skillsList.innerHTML = '<div style="color:var(--text-muted); padding:10px; text-align:center;">No skills loaded.</div>';
			return;
		}

		skills.forEach(skill => {
			const card = document.createElement('div');
			card.className = 'skill-card' + (skill.enabled ? ' enabled' : '');

			const header = document.createElement('div');
			header.className = 'skill-card-header';

			const nameDiv = document.createElement('div');
			nameDiv.className = 'skill-card-name';
			nameDiv.innerHTML = `
				<span>${escapeHtml(skill.name)}</span>
				<span class="skill-card-badge ${skill.isBuiltIn ? '' : 'custom'}">${skill.isBuiltIn ? 'Built-in' : 'Custom'}</span>
			`;

			const toggleWrapper = document.createElement('div');
			toggleWrapper.className = 'skill-toggle-wrapper';

			const label = document.createElement('label');
			label.className = 'skill-switch';

			const input = document.createElement('input');
			input.type = 'checkbox';
			input.checked = !!skill.enabled;
			input.addEventListener('change', () => {
				vscode.postMessage({
					command: 'toggleSkill',
					skillId: skill.id,
					enabled: input.checked
				});
			});

			const slider = document.createElement('span');
			slider.className = 'skill-slider';

			label.appendChild(input);
			label.appendChild(slider);
			toggleWrapper.appendChild(label);

			header.appendChild(nameDiv);
			header.appendChild(toggleWrapper);

			const desc = document.createElement('div');
			desc.className = 'skill-card-desc';
			desc.textContent = skill.description;

			card.appendChild(header);
			card.appendChild(desc);
			skillsList.appendChild(card);
		});
	}

	function setChatTitle(title) {
		if (chatTitle) {
			chatTitle.textContent = title || '';
			chatTitle.title = title || '';
		}
	}

	/** Show a saved chat, or an empty one. */
	function loadChat(chat) {
		if (!messagesContainer) { return; }
		messagesContainer.textContent = '';
		if (greeting) { messagesContainer.appendChild(greeting); }
		assistantMessages.clear();
		const turns = chat.turns || [];
		turns.forEach((turn, i) => {
			appendUserMessage(turn.user);
			const msg = createAssistantMessage(turn.id);
			for (const block of turn.blocks) {
				if (block.type === 'text') {
					appendChunk(turn.id, block.text);
				} else if (block.type === 'tool') {
					updateToolRow({ ...block, messageId: turn.id });
				} else if (block.type === 'edit') {
					renderFileEditCard(msg, block);
				}
			}
			flushRender(msg);
			msg.row.classList.toggle('working', !!chat.busy && i === turns.length - 1);
		});
		setChatTitle(chat.title);
		setBusy(!!chat.busy);
		scrollToBottom();
		chatLoaded = true;
		if (pendingPrompt && chatInput && !busy) {
			chatInput.value = pendingPrompt;
			pendingPrompt = '';
			sendCurrentMessage();
		}
	}

	function appendUserMessage(text) {
		if (!messagesContainer) { return; }
		const row = document.createElement('div');
		row.className = 'message-row user';

		const sender = document.createElement('div');
		sender.className = 'message-sender';
		sender.textContent = 'You';

		const bubble = document.createElement('div');
		bubble.className = 'message-bubble';
		bubble.textContent = text;
		bubble.setAttribute('dir', 'auto');

		row.appendChild(sender);
		row.appendChild(bubble);
		messagesContainer.appendChild(row);
		scrollToBottom();
	}

	function createAssistantMessage(id) {
		const row = document.createElement('div');
		row.className = 'message-row assistant working';
		row.id = id;

		const sender = document.createElement('div');
		sender.className = 'message-sender';
		sender.textContent = assistantName;

		const bubble = document.createElement('div');
		bubble.className = 'message-bubble';

		const blocks = document.createElement('div');
		blocks.className = 'message-blocks';
		bubble.appendChild(blocks);

		const thinking = document.createElement('div');
		thinking.className = 'thinking-indicator';
		thinking.innerHTML = '<span></span><span></span><span></span>';
		bubble.appendChild(thinking);

		row.appendChild(sender);
		row.appendChild(bubble);
		if (messagesContainer) {
			messagesContainer.appendChild(row);
		}
		const msg = { row, bubble, blocks, textBlock: null, text: '', renderPending: false, toolRows: new Map() };
		assistantMessages.set(id, msg);
		scrollToBottom();
		return msg;
	}

	/** Text after a tool call goes into a new block, so text and tools stay in order. */
	function appendChunk(messageId, chunk) {
		const msg = assistantMessages.get(messageId);
		if (!msg) { return; }
		if (!msg.textBlock) {
			msg.textBlock = document.createElement('div');
			msg.textBlock.className = 'markdown-content';
			msg.textBlock.setAttribute('dir', 'auto');
			msg.blocks.appendChild(msg.textBlock);
			msg.text = '';
		}
		msg.text += chunk;
		if (!msg.renderPending) {
			msg.renderPending = true;
			requestAnimationFrame(() => flushRender(msg));
		}
	}

	function flushRender(msg) {
		msg.renderPending = false;
		if (msg.textBlock) {
			renderMarkdown(msg.textBlock, msg.text);
			scrollToBottom();
		}
	}

	function endTextBlock(msg) {
		if (msg.textBlock) {
			flushRender(msg);
			msg.textBlock = null;
		}
	}

	function updateToolRow(event) {
		const msg = assistantMessages.get(event.messageId);
		if (!msg) { return; }
		let row = msg.toolRows.get(event.callId);
		if (!row) {
			endTextBlock(msg);
			row = document.createElement('details');
			row.className = 'tool-row';
			const summary = document.createElement('summary');
			const icon = document.createElement('span');
			icon.className = 'tool-icon';
			const label = document.createElement('span');
			label.className = 'tool-label';
			summary.appendChild(icon);
			summary.appendChild(label);
			const body = document.createElement('pre');
			body.className = 'tool-result';
			row.appendChild(summary);
			row.appendChild(body);
			msg.blocks.appendChild(row);
			msg.toolRows.set(event.callId, row);
		}
		row.className = 'tool-row ' + event.status;
		const icons = { running: '⟳', done: '✓', error: '✗', skipped: '–' };
		row.querySelector('.tool-icon').textContent = icons[event.status] || '•';
		row.querySelector('.tool-label').textContent = event.label || event.toolName;
		if (event.result) {
			row.querySelector('.tool-result').textContent = event.result;
		}
		scrollToBottom();
	}

	function renderConfirmation(event) {
		const msg = assistantMessages.get(event.messageId);
		if (!msg) { return; }
		endTextBlock(msg);
		const card = document.createElement('div');
		card.className = 'confirm-card';
		const text = document.createElement('div');
		text.className = 'confirm-text';
		text.textContent = event.message;
		const actions = document.createElement('div');
		actions.className = 'confirm-actions';
		const choices = [['allow', 'Allow', 'primary'], ['allowSession', 'Allow for session', ''], ['skip', 'Skip', '']];
		for (const [decision, labelText, cls] of choices) {
			const btn = document.createElement('button');
			btn.className = 'confirm-btn ' + cls;
			btn.textContent = labelText;
			btn.addEventListener('click', () => {
				vscode.postMessage({ command: 'confirmResponse', confirmationId: event.confirmationId, decision });
				card.classList.add('answered');
				actions.textContent = decision === 'skip' ? 'Skipped' : 'Allowed';
			});
			actions.appendChild(btn);
		}
		card.appendChild(text);
		card.appendChild(actions);
		msg.blocks.appendChild(card);
		scrollToBottom();
	}

	function renderFileEditCard(msg, event) {
		endTextBlock(msg);
		const card = document.createElement('div');
		card.className = 'file-edit-card';

		const info = document.createElement('div');
		info.className = 'file-edit-info';

		const title = document.createElement('div');
		const name = document.createElement('span');
		name.className = 'file-edit-filename';
		name.textContent = event.filename;
		const stat = document.createElement('span');
		stat.className = 'file-edit-stat';
		stat.innerHTML = '<span class="added">+' + (event.added || 0) + '</span> <span class="removed">−' + (event.removed || 0) + '</span>';
		title.appendChild(name);
		title.appendChild(document.createTextNode(' '));
		title.appendChild(stat);

		const exp = document.createElement('div');
		exp.className = 'file-edit-explanation';
		exp.textContent = event.explanation || '';

		info.appendChild(title);
		info.appendChild(exp);

		card.appendChild(info);
		msg.blocks.appendChild(card);
		if (event.previousContent === undefined) {
			return; // Saved chat: the file may have changed since, so there is nothing safe to undo
		}

		const revertBtn = document.createElement('button');
		revertBtn.className = 'file-edit-revert-btn';
		revertBtn.setAttribute('data-filename', event.filename);
		revertBtn.textContent = 'Undo';
		revertBtn.title = 'Restore the file as it was before this edit';
		revertBtn.addEventListener('click', () => {
			vscode.postMessage({ command: 'revertEdit', filename: event.filename, previousContent: event.previousContent });
			revertBtn.textContent = 'Undoing…';
		});

		card.appendChild(revertBtn);
	}

	// Serial panel
	function appendSerialLines(lines) {
		if (!serialOutput || lines.length === 0) { return; }
		const atBottom = serialOutput.scrollTop + serialOutput.clientHeight >= serialOutput.scrollHeight - 4;
		serialOutput.textContent += lines.join('\n') + '\n';
		const all = serialOutput.textContent.split('\n');
		if (all.length > MAX_SERIAL_LINES) {
			serialOutput.textContent = all.slice(all.length - MAX_SERIAL_LINES).join('\n');
		}
		if (atBottom) { serialOutput.scrollTop = serialOutput.scrollHeight; }
	}

	function updateSerialState(state) {
		const label = state.connected ? state.port + ' @ ' + state.baudRate : (state.suspended ? 'Paused for upload…' : 'Serial closed');
		if (serialStatus) { serialStatus.textContent = label + (!state.connected && state.lastError ? ' — ' + state.lastError : ''); }
		if (serialToggleBtn) { serialToggleBtn.textContent = state.connected ? 'Close' : 'Open'; }
		if (serialChip) {
			serialChip.textContent = state.connected ? 'Serial: ' + state.baudRate : 'Serial: off';
			serialChip.classList.toggle('on', !!state.connected);
		}
		if (serialBaud && state.baudRate) { serialBaud.value = String(state.baudRate); }
		if (state.connected && serialPanel) { serialPanel.classList.add('open'); }
	}

	if (serialChip && serialPanel) {
		serialChip.addEventListener('click', () => serialPanel.classList.toggle('open'));
	}
	if (serialToggleBtn) {
		serialToggleBtn.addEventListener('click', () => {
			vscode.postMessage({ command: 'serialToggle', baudRate: serialBaud ? serialBaud.value : 115200 });
		});
	}
	if (serialClearBtn && serialOutput) {
		serialClearBtn.addEventListener('click', () => { serialOutput.textContent = ''; });
	}
	if (serialInput) {
		serialInput.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				vscode.postMessage({ command: 'serialSend', data: serialInput.value });
				serialInput.value = '';
			}
		});
	}

	function renderMarkdown(container, rawText) {
		const lines = rawText.split('\n');
		let inCodeBlock = false;
		let codeLang = '';
		let codeContent = [];
		let inTable = false;
		let tableRows = [];
		let html = '';

		function flushTable() {
			if (!inTable) { return; }
			inTable = false;
			if (tableRows.length === 0) { return; }

			let tableHtml = '<table>';
			tableRows.forEach((r, idx) => {
				if (r.some(cell => /^:?-+:?$/.test(cell.trim()))) { return; }
				const tag = idx === 0 ? 'th' : 'td';
				tableHtml += '<tr>' + r.map(c => `<${tag}>${parseInline(c.trim())}</${tag}>`).join('') + '</tr>';
			});
			tableHtml += '</table>';
			html += tableHtml;
			tableRows = [];
		}

		for (const line of lines) {
			if (line.startsWith('```')) {
				if (inTable) { flushTable(); }
				if (!inCodeBlock) {
					inCodeBlock = true;
					codeLang = line.replace('```', '').trim() || 'cpp';
					codeContent = [];
				} else {
					inCodeBlock = false;
					const rawCode = codeContent.join('\n');
					const codeString = escapeHtml(rawCode);
					html += `
					<div class="code-container">
						<div class="code-header">
							<span>${escapeHtml(codeLang)}</span>
							<div class="code-actions">
								<button class="code-action-btn apply-btn" data-code="${escapeHtml(rawCode)}">Apply to Sketch</button>
								<button class="code-action-btn copy-btn" data-code="${escapeHtml(rawCode)}">Copy</button>
							</div>
						</div>
						<pre><code>${codeString}</code></pre>
					</div>`;
				}
				continue;
			}

			if (inCodeBlock) {
				codeContent.push(line);
				continue;
			}

			// Table rows
			const trimmed = line.trim();
			if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
				inTable = true;
				const cells = trimmed.slice(1, -1).split('|');
				tableRows.push(cells);
				continue;
			} else if (inTable) {
				flushTable();
			}

			// Headers
			if (line.startsWith('### ')) {
				html += `<h3>${parseInline(line.slice(4))}</h3>`;
			} else if (line.startsWith('## ')) {
				html += `<h2>${parseInline(line.slice(3))}</h2>`;
			} else if (line.startsWith('# ')) {
				html += `<h2>${parseInline(line.slice(2))}</h2>`;
			} else if (line.startsWith('- ') || line.startsWith('* ')) {
				html += `<li>${parseInline(line.slice(2))}</li>`;
			} else if (/^\d+\.\s/.test(line)) {
				const match = line.match(/^\d+\.\s(.*)/);
				html += `<li>${parseInline(match ? match[1] : line)}</li>`;
			} else if (line.trim() === '') {
				html += '<br/>';
			} else {
				html += `<p>${parseInline(line)}</p>`;
			}
		}

		if (inTable) {
			flushTable();
		}

		container.innerHTML = html;

		// Attach listeners to "Apply to Sketch" and "Copy" buttons
		container.querySelectorAll('.apply-btn').forEach((btn) => {
			btn.addEventListener('click', () => {
				const code = btn.getAttribute('data-code');
				vscode.postMessage({ command: 'applyToSketch', code });
				btn.textContent = 'Applied!';
				setTimeout(() => { btn.textContent = 'Apply to Sketch'; }, 2000);
			});
		});

		container.querySelectorAll('.copy-btn').forEach((btn) => {
			btn.addEventListener('click', () => {
				const code = btn.getAttribute('data-code');
				navigator.clipboard.writeText(code);
				btn.textContent = 'Copied!';
				setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
			});
		});
	}

	function parseInline(text) {
		return escapeHtml(text)
			.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
			.replace(/\*(.*?)\*/g, '<em>$1</em>')
			.replace(/`([^`]+)`/g, '<code>$1</code>')
			.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="#" class="md-link" data-href="$2" title="$2">$1</a>');
	}

	function escapeHtml(text) {
		const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
		return text.replace(/[&<>"']/g, (m) => map[m]);
	}

	function scrollToBottom() {
		if (messagesContainer) {
			messagesContainer.scrollTop = messagesContainer.scrollHeight;
		}
	}
})();

