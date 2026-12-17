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
			if (txpCourseLabel) { txpCourseLabel.textContent = 'updating…'; }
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
	let currentSelectedModel = 'gpt-4o';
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

	// Model Dropdown Toggle & Selection
	if (modelSelectorBtn && modelDropdownMenu) {
		modelSelectorBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const isOpen = modelDropdownMenu.classList.toggle('open');
			if (isOpen) {
				vscode.postMessage({ command: 'getModels' });
			}
		});

		document.addEventListener('click', (e) => {
			if (!modelSelectorBtn.contains(e.target) && !modelDropdownMenu.contains(e.target)) {
				modelDropdownMenu.classList.remove('open');
			}
		});
	}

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

	let currentAssistantBubble = null;
	let currentAssistantText = '';

	// Request initial auth status, models, and skills
	vscode.postMessage({ command: 'getAuthStatus' });
	vscode.postMessage({ command: 'getModels' });
	vscode.postMessage({ command: 'getSkills' });

	// Handle sending messages
	function sendCurrentMessage() {
		if (!chatInput) { return; }
		const text = chatInput.value.trim();
		if (!text) { return; }

		// 1. Add User message bubble
		appendUserMessage(text);
		chatInput.value = '';
		chatInput.style.height = 'auto';

		// 2. Prepare Assistant reply bubble
		const replyId = 'msg_' + Date.now();
		currentAssistantBubble = createAssistantMessage(replyId);
		currentAssistantText = '';

		// 3. Post to extension
		vscode.postMessage({
			command: 'sendMessage',
			text,
			replyId
		});
	}

	if (sendBtn) {
		sendBtn.addEventListener('click', sendCurrentMessage);
	}

	if (chatInput) {
		chatInput.addEventListener('keydown', (e) => {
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
		if (chip) {
			const actionText = chip.getAttribute('data-action') || chip.textContent.trim();
			if (chatInput) {
				chatInput.value = actionText;
			}
			sendCurrentMessage();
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
				if (currentAssistantBubble && currentAssistantBubble.markdownContent) {
					currentAssistantText += message.chunk;
					renderMarkdown(currentAssistantBubble.markdownContent, currentAssistantText);
					scrollToBottom();
				}
				break;
			}
			case 'toolStatus': {
				if (currentAssistantBubble && currentAssistantBubble.toolBadges) {
					updateToolBadge(currentAssistantBubble.toolBadges, message.toolName, message.status, message.result);
					scrollToBottom();
				}
				break;
			}
			case 'fileEdited': {
				if (currentAssistantBubble && currentAssistantBubble.bubble) {
					renderFileEditCard(currentAssistantBubble.bubble, message.filename, message.previousContent, message.explanation);
					scrollToBottom();
				}
				break;
			}
			case 'revertResult': {
				if (message.success) {
					const btns = document.querySelectorAll(`.file-edit-revert-btn[data-filename="${message.filename}"]`);
					btns.forEach(btn => {
						btn.textContent = '✓ Reverted';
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
				currentSelectedModel = message.selectedModel || 'gpt-4o';
				renderModelPicker(currentAvailableModels, currentSelectedModel);
				break;
			}
			case 'injectPrompt': {
				if (chatInput && message.text) {
					chatInput.value = message.text;
					sendCurrentMessage();
				}
				break;
			}
			case 'updateCourseInfo': {
				if (txpCourseLabel) { txpCourseLabel.textContent = message.label || 'TXP'; }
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
		if (activeModelName) {
			const found = models.find(m => m.id === selected);
			activeModelName.textContent = found ? found.name : selected;
		}

		if (!modelDropdownMenu) { return; }
		modelDropdownMenu.innerHTML = '';

		models.forEach(model => {
			const item = document.createElement('div');
			item.className = 'model-dropdown-item' + (model.id === selected ? ' active' : '');
			item.innerHTML = `
				<span>${escapeHtml(model.name)}</span>
				<span class="model-vendor">${escapeHtml(model.vendor || '')}</span>
			`;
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
	}

	function renderSkillsList(skills) {
		const activeCount = skills.filter(s => s.enabled).length;
		if (skillsCountLabel) {
			skillsCountLabel.textContent = `Skills (${activeCount})`;
		}

		if (!skillsList) { return; }
		skillsList.innerHTML = '';

		if (skills.length === 0) {
			skillsList.innerHTML = '<div style="color:#8c939d; padding:10px; text-align:center;">No skills loaded.</div>';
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
		row.className = 'message-row assistant';
		row.id = id;

		const sender = document.createElement('div');
		sender.className = 'message-sender';
		sender.innerHTML = '<span>' + assistantName + '</span>';

		const bubble = document.createElement('div');
		bubble.className = 'message-bubble';

		const toolBadges = document.createElement('div');
		toolBadges.className = 'tool-badges';

		const markdownContent = document.createElement('div');
		markdownContent.className = 'markdown-content';
		markdownContent.setAttribute('dir', 'auto');

		bubble.appendChild(toolBadges);
		bubble.appendChild(markdownContent);

		row.appendChild(sender);
		row.appendChild(bubble);

		if (messagesContainer) {
			messagesContainer.appendChild(row);
		}
		scrollToBottom();

		return { row, bubble, toolBadges, markdownContent };
	}

	function updateToolBadge(container, toolName, status, result) {
		let badge = container.querySelector(`.tool-badge[data-tool="${toolName}"]`);
		if (!badge) {
			badge = document.createElement('div');
			badge.setAttribute('data-tool', toolName);
			container.appendChild(badge);
		}
		badge.className = `tool-badge ${status}`;

		const icon = status === 'running' ? '⏳' : status === 'done' ? '✓' : '⚠️';
		const label = toolName.replace('arduino_', '').replace('txp_', 'course ').replace(/_/g, ' ');
		badge.textContent = `${icon} ${label}${result ? ': ' + result : ''}`;
	}

	function renderFileEditCard(bubble, filename, previousContent, explanation) {
		let card = bubble.querySelector(`.file-edit-card[data-filename="${filename}"]`);
		if (card) {
			const exp = card.querySelector('.file-edit-explanation');
			if (exp && explanation) { exp.textContent = explanation; }
			return;
		}

		card = document.createElement('div');
		card.className = 'file-edit-card';
		card.setAttribute('data-filename', filename);

		const info = document.createElement('div');
		info.className = 'file-edit-info';

		const title = document.createElement('div');
		title.innerHTML = `⚡ Modified <span class="file-edit-filename">${escapeHtml(filename)}</span>`;

		const exp = document.createElement('div');
		exp.className = 'file-edit-explanation';
		exp.textContent = explanation;

		info.appendChild(title);
		info.appendChild(exp);

		const revertBtn = document.createElement('button');
		revertBtn.className = 'file-edit-revert-btn';
		revertBtn.setAttribute('data-filename', filename);
		revertBtn.textContent = '↩ Revert Edit';
		revertBtn.title = 'Undo this modification and restore previous code';
		revertBtn.addEventListener('click', () => {
			vscode.postMessage({
				command: 'revertEdit',
				filename: filename,
				previousContent: previousContent
			});
			revertBtn.textContent = 'Reverting...';
		});

		card.appendChild(info);
		card.appendChild(revertBtn);

		const markdownContent = bubble.querySelector('.markdown-content');
		if (markdownContent) {
			bubble.insertBefore(card, markdownContent);
		} else {
			bubble.appendChild(card);
		}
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
							<span>${codeLang}</span>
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

