// @ts-check
// Product AI chat view (runs inside a VS Code webview).
(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

	const messagesEl = $('messages');
	const changesEl = $('changes');
	const input = /** @type {HTMLTextAreaElement} */ ($('input'));
	const modeSel = /** @type {HTMLSelectElement} */ ($('mode'));
	const modelSel = /** @type {HTMLSelectElement} */ ($('model'));
	const sendBtn = $('send');
	const stopBtn = $('stop');

	/** @type {HTMLElement | null} */ let currentAssistant = null;
	/** @type {HTMLElement | null} */ let currentTextEl = null;
	let currentText = '';
	let busy = false;
	let hasKey = true;

	const saved = vscode.getState() || {};
	if (saved.mode) { modeSel.value = saved.mode; }
	const saveState = () => vscode.setState({ mode: modeSel.value });

	renderEmpty();

	// ---------------------------------------------------------------- input
	input.addEventListener('keydown', e => {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
	});
	input.addEventListener('input', autoGrow);
	sendBtn.addEventListener('click', send);
	stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
	$('newChat').addEventListener('click', () => vscode.postMessage({ type: 'newChat' }));
	modeSel.addEventListener('change', saveState);
	modelSel.addEventListener('change', () => {
		if (modelSel.value === '__manage') { vscode.postMessage({ type: 'manageModels' }); return; }
		if (modelSel.value === '__key') { vscode.postMessage({ type: 'setKey' }); return; }
		vscode.postMessage({ type: 'selectModel', key: modelSel.value });
	});

	function autoGrow() {
		input.style.height = 'auto';
		input.style.height = Math.min(input.scrollHeight, 240) + 'px';
	}

	function send() {
		const text = input.value.trim();
		if (!text || busy) { return; }
		vscode.postMessage({ type: 'send', text, mode: modeSel.value });
		input.value = '';
		autoGrow();
	}

	// ---------------------------------------------------------------- messages from extension
	window.addEventListener('message', ev => {
		const m = ev.data;
		switch (m.type) {
			case 'state': onState(m); break;
			case 'userMessage': addUser(m.turnId, m.text); break;
			case 'assistantStart': startAssistant(); break;
			case 'text': appendText(m.delta); break;
			case 'toolStart': addTool(m.id, m.name, m.label); break;
			case 'toolEnd': endTool(m.id, m.ok, m.summary); break;
			case 'approval': addApproval(m.id, m.command); break;
			case 'error': addError(m.message, m.needsKey); break;
			case 'done': onDone(m); break;
			case 'changes': renderChanges(m.files); break;
			case 'cleared': messagesEl.innerHTML = ''; renderEmpty(); break;
			case 'restored': onRestored(m); break;
			case 'focusInput': input.focus(); break;
			case 'insertText': input.value = (input.value ? input.value + '\n' : '') + m.text; autoGrow(); break;
		}
	});

	function onState(m) {
		busy = m.busy;
		hasKey = m.hasKey;
		sendBtn.hidden = busy;
		stopBtn.hidden = !busy;
		modelSel.innerHTML = '';
		for (const mo of m.models) {
			const o = document.createElement('option');
			o.value = mo.key;
			o.textContent = mo.label;
			o.title = mo.provider;
			modelSel.appendChild(o);
		}
		const sep = document.createElement('option'); sep.disabled = true; sep.textContent = '──────────'; modelSel.appendChild(sep);
		const key = document.createElement('option'); key.value = '__key'; key.textContent = 'Set API key…'; modelSel.appendChild(key);
		const manage = document.createElement('option'); manage.value = '__manage'; manage.textContent = 'Manage models…'; modelSel.appendChild(manage);
		if (m.selected) { modelSel.value = m.selected; }
		const empty = document.querySelector('.empty .keyhint');
		if (empty) { /** @type {HTMLElement} */ (empty).hidden = hasKey; }
	}

	function renderEmpty() {
		const div = el('div', 'empty');
		div.innerHTML = `
			<div class="logo">P</div>
			<h2>Product AI</h2>
			<p>Ask about your code, or tell the agent what to build or fix. It can read, search and edit files and run commands. You review every change.</p>
			<ul>
				<li><kbd>Ctrl</kbd>+<kbd>L</kbd> open chat (adds selected code)</li>
				<li><kbd>Ctrl</kbd>+<kbd>K</kbd> edit selected code inline</li>
				<li><b>Agent</b> mode edits files · <b>Ask</b> mode only reads</li>
			</ul>
			<p class="keyhint" ${hasKey ? 'hidden' : ''}><button class="link" data-act="setKey">Add an API key</button> to get started.</p>`;
		div.querySelector('[data-act=setKey]')?.addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));
		messagesEl.appendChild(div);
	}

	function clearEmpty() {
		messagesEl.querySelector('.empty')?.remove();
	}

	function addUser(turnId, text) {
		clearEmpty();
		const div = el('div', 'msg user');
		div.dataset.turn = turnId;
		const body = el('div', 'body');
		body.textContent = text;
		div.appendChild(body);
		const actions = el('div', 'actions');
		const restore = el('button', 'link restore');
		restore.textContent = 'Restore checkpoint';
		restore.title = 'Undo every file change from this message onwards and edit the message';
		restore.hidden = true;
		restore.addEventListener('click', () => vscode.postMessage({ type: 'restore', turnId }));
		actions.appendChild(restore);
		div.appendChild(actions);
		messagesEl.appendChild(div);
		currentAssistant = null;
		scroll();
	}

	function ensureAssistant() {
		if (!currentAssistant) {
			currentAssistant = el('div', 'msg assistant');
			messagesEl.appendChild(currentAssistant);
		}
		return currentAssistant;
	}

	function startAssistant() {
		ensureAssistant();
		currentTextEl = null;
		currentText = '';
	}

	function appendText(delta) {
		const a = ensureAssistant();
		if (!currentTextEl) {
			currentTextEl = el('div', 'md');
			a.appendChild(currentTextEl);
			currentText = '';
		}
		currentText += delta;
		currentTextEl.innerHTML = renderMarkdown(currentText);
		scroll();
	}

	function addTool(id, name, label) {
		const a = ensureAssistant();
		const card = el('div', 'tool running');
		card.dataset.id = id;
		card.innerHTML = `<span class="dot"></span><span class="label"></span><span class="summary"></span>`;
		/** @type {HTMLElement} */ (card.querySelector('.label')).textContent = label;
		card.classList.add('t-' + name);
		a.appendChild(card);
		currentTextEl = null;
		scroll();
	}

	function endTool(id, ok, summary) {
		const card = messagesEl.querySelector(`.tool[data-id="${cssEscape(id)}"]`);
		if (!card) { return; }
		card.classList.remove('running');
		card.classList.add(ok ? 'ok' : 'fail');
		if (summary) {
			const s = /** @type {HTMLElement} */ (card.querySelector('.summary'));
			const m = /([+]\d+ [−-]\d+)\s*$/.exec(summary);
			s.textContent = m ? m[1] : (ok ? '' : summary);
			if (!ok) { s.title = summary; }
		}
		card.querySelector('.approval')?.remove();
	}

	function addApproval(id, command) {
		const card = messagesEl.querySelector(`.tool[data-id="${cssEscape(id)}"]`) || ensureAssistant();
		const box = el('div', 'approval');
		box.innerHTML = `<pre></pre><div class="row"><button class="primary">Run</button><button>Skip</button></div>`;
		/** @type {HTMLElement} */ (box.querySelector('pre')).textContent = command;
		const [run, skip] = box.querySelectorAll('button');
		run.addEventListener('click', () => { vscode.postMessage({ type: 'approve', id, ok: true }); box.remove(); });
		skip.addEventListener('click', () => { vscode.postMessage({ type: 'approve', id, ok: false }); box.remove(); });
		card.appendChild(box);
		scroll();
	}

	function addError(message, needsKey) {
		clearEmpty();
		const div = el('div', 'error');
		div.textContent = message;
		if (needsKey) {
			const b = el('button', 'link');
			b.textContent = 'Set API key';
			b.addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));
			div.appendChild(document.createTextNode(' '));
			div.appendChild(b);
		}
		messagesEl.appendChild(div);
		scroll();
	}

	function onDone(m) {
		if (m.stopped) {
			const note = el('div', 'note');
			note.textContent = 'Stopped.';
			ensureAssistant().appendChild(note);
		}
		if (m.hasChanges) {
			const u = messagesEl.querySelector(`.msg.user[data-turn="${cssEscape(m.turnId)}"] .restore`);
			if (u) { /** @type {HTMLElement} */ (u).hidden = false; }
		}
		currentAssistant = null;
		currentTextEl = null;
		messagesEl.querySelectorAll('.tool.running').forEach(t => { t.classList.remove('running'); t.classList.add('fail'); });
		messagesEl.querySelectorAll('.approval').forEach(a => a.remove());
	}

	function onRestored(m) {
		const userEl = messagesEl.querySelector(`.msg.user[data-turn="${cssEscape(m.turnId)}"]`);
		if (userEl) {
			while (userEl.nextSibling) { userEl.nextSibling.remove(); }
			userEl.remove();
		}
		input.value = m.text;
		autoGrow();
		input.focus();
		const note = el('div', 'note');
		note.textContent = `Restored checkpoint: ${m.files} file${m.files === 1 ? '' : 's'} reverted. Edit your message and send again.`;
		messagesEl.appendChild(note);
		if (!messagesEl.querySelector('.msg')) { /* keep note */ }
	}

	// ---------------------------------------------------------------- pending changes
	function renderChanges(files) {
		changesEl.innerHTML = '';
		changesEl.hidden = !files.length;
		if (!files.length) { return; }
		const head = el('div', 'head');
		const total = files.reduce((acc, f) => [acc[0] + f.added, acc[1] + f.removed], [0, 0]);
		head.innerHTML = `<span><b>${files.length}</b> file${files.length === 1 ? '' : 's'} changed <span class="add">+${total[0]}</span> <span class="del">−${total[1]}</span></span>`;
		const actions = el('span', 'acts');
		const rej = el('button', ''); rej.textContent = 'Reject all';
		const acc = el('button', 'primary'); acc.textContent = 'Accept all';
		rej.addEventListener('click', () => vscode.postMessage({ type: 'reject' }));
		acc.addEventListener('click', () => vscode.postMessage({ type: 'accept' }));
		actions.append(rej, acc);
		head.appendChild(actions);
		changesEl.appendChild(head);
		const list = el('div', 'files');
		for (const f of files) {
			const row = el('div', 'file');
			const name = el('button', 'link name');
			name.textContent = f.relPath + (f.created ? ' (new)' : f.deleted ? ' (deleted)' : '');
			name.title = 'Review diff';
			name.addEventListener('click', () => vscode.postMessage({ type: 'diff', uri: f.uri }));
			const stats = el('span', 'stats');
			stats.innerHTML = `<span class="add">+${f.added}</span> <span class="del">−${f.removed}</span>`;
			const r = el('button', 'icon'); r.textContent = '✕'; r.title = 'Reject this file';
			r.addEventListener('click', () => vscode.postMessage({ type: 'reject', uri: f.uri }));
			const a = el('button', 'icon'); a.textContent = '✓'; a.title = 'Accept this file';
			a.addEventListener('click', () => vscode.postMessage({ type: 'accept', uri: f.uri }));
			row.append(name, stats, r, a);
			list.appendChild(row);
		}
		changesEl.appendChild(list);
	}

	// ---------------------------------------------------------------- helpers
	function el(tag, cls) {
		const e = document.createElement(tag);
		if (cls) { e.className = cls; }
		return e;
	}

	function scroll() {
		const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 200;
		if (nearBottom) { messagesEl.scrollTop = messagesEl.scrollHeight; }
	}

	function cssEscape(s) {
		return String(s).replace(/["\\]/g, '\\$&');
	}

	function escapeHtml(s) {
		return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
	}

	/** Small, safe Markdown renderer: fenced code, inline code, headings, lists, bold/italic, links. */
	function renderMarkdown(src) {
		const parts = src.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g);
		return parts.map(part => {
			const fence = /^```([^\n]*)\n([\s\S]*?)(?:```)?$/.exec(part);
			if (fence) {
				const lang = escapeHtml(fence[1].trim());
				return `<pre class="code"><div class="lang">${lang}</div><code>${escapeHtml(fence[2].replace(/\n$/, ''))}</code></pre>`;
			}
			return renderBlocks(part);
		}).join('');
	}

	function renderBlocks(text) {
		const lines = text.split('\n');
		let html = '';
		let list = null;
		const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
		for (const line of lines) {
			let m;
			if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { closeList(); html += `<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`; }
			else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; }
			else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) { if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
			else if (!line.trim()) { closeList(); }
			else { closeList(); html += `<p>${inline(line)}</p>`; }
		}
		closeList();
		return html;
	}

	function inline(s) {
		const codes = [];
		s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
		s = escapeHtml(s)
			.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
			.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
			.replace(/(^|\W)_([^_]+)_(?=\W|$)/g, '$1<em>$2</em>')
			.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
		return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[+i])}</code>`);
	}

	vscode.postMessage({ type: 'ready' });
}());
