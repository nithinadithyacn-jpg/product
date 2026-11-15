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
	const modePill = $('modePill');
	const modelSel = /** @type {HTMLSelectElement} */ ($('model'));
	const sendBtn = /** @type {HTMLButtonElement} */ ($('send'));
	const stopBtn = $('stop');
	const titleEl = $('title');
	const statusEl = $('status');
	const mentionsEl = $('mentions');

	const FILE_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'write_plan']);
	const FILE_ICON = '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 1.5h5.2L12.5 4.8V14a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5z"/><path d="M9 1.5V5h3.5"/></svg>';

	let running = false;
	let hasKey = true;
	let changesOpen = false;
	/** @type {HTMLElement|null} */ let turnEl = null;
	/** @type {HTMLElement|null} */ let textEl = null;
	let text = '';

	const saved = vscode.getState() || {};
	if (saved.mode) { modeSel.value = saved.mode; }
	syncModePill();

	// ------------------------------------------------------------ composer
	input.addEventListener('keydown', e => {
		if (!mentionsEl.hidden && handleMentionKey(e)) { return; }
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
	});
	input.addEventListener('input', () => { autoGrow(); checkMention(); });
	input.addEventListener('blur', () => setTimeout(() => { mentionsEl.hidden = true; }, 150));
	sendBtn.addEventListener('click', send);
	stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
	modeSel.addEventListener('change', () => { syncModePill(); vscode.setState({ ...vscode.getState(), mode: modeSel.value }); });
	modelSel.addEventListener('change', () => {
		const v = modelSel.value;
		if (v === '__manage') { vscode.postMessage({ type: 'manageModels' }); restoreModel(); return; }
		if (v === '__key') { vscode.postMessage({ type: 'setKey' }); restoreModel(); return; }
		modelSel.dataset.sel = v;
		vscode.postMessage({ type: 'selectModel', key: v });
	});
	function restoreModel() { if (modelSel.dataset.sel) { modelSel.value = modelSel.dataset.sel; } }

	function syncModePill() {
		modePill.className = 'pill mode-' + modeSel.value;
		input.placeholder = modeSel.value === 'plan'
			? 'Describe what to plan. The agent researches, asks questions, then writes a plan'
			: modeSel.value === 'ask' ? 'Ask about your code (read-only)' : 'Describe a task, ask a question, or type @ to add a file';
	}

	function autoGrow() {
		input.style.height = 'auto';
		input.style.height = Math.min(input.scrollHeight, 260) + 'px';
	}

	function send() {
		const t = input.value.trim();
		if (!t || running) { return; }
		vscode.postMessage({ type: 'send', text: t, mode: modeSel.value });
		input.value = '';
		autoGrow();
		mentionsEl.hidden = true;
		commandList = [];
	}

	// ------------------------------------------------------------ @ mentions
	let mentionItems = /** @type {{rel:string}[]} */ ([]);
	let mentionIndex = 0;
	let mentionQuery = '';

	function mentionToken() {
		const before = input.value.slice(0, input.selectionStart);
		const m = /(^|\s)@([\w./\\-]*)$/.exec(before);
		return m ? m[2] : null;
	}

	let menuKind = 'files';
	/** @type {{name:string,description:string,custom:boolean}[]} */ let commandList = [];

	function slashToken() {
		const m = /^\/([a-z0-9-]*)$/i.exec(input.value.slice(0, input.selectionStart));
		return m ? m[1].toLowerCase() : null;
	}

	function checkMention() {
		const sq = slashToken();
		if (sq !== null) {
			menuKind = 'commands';
			if (!commandList.length) { vscode.postMessage({ type: 'commands' }); }
			renderCommands(sq);
			return;
		}
		menuKind = 'files';
		const q = mentionToken();
		if (q === null) { mentionsEl.hidden = true; return; }
		mentionQuery = q;
		vscode.postMessage({ type: 'files', query: q });
	}

	function renderMentions(items) {
		mentionItems = items;
		mentionIndex = 0;
		mentionsEl.innerHTML = '';
		if (!items.length) {
			mentionsEl.innerHTML = '<div class="none">No matching files</div>';
		}
		items.forEach((it, i) => {
			const slash = it.rel.lastIndexOf('/');
			const row = el('div', 'item' + (i === 0 ? ' active' : ''));
			const base = el('span', 'base'); base.textContent = it.rel.slice(slash + 1);
			const dir = el('span', 'dir'); dir.textContent = slash > 0 ? it.rel.slice(0, slash) : '';
			row.append(base, dir);
			row.addEventListener('mousedown', ev => { ev.preventDefault(); pickMention(i); });
			mentionsEl.appendChild(row);
		});
		mentionsEl.hidden = false;
	}

	function renderCommands(q) {
		const items = commandList.filter(c => c.name.startsWith(q));
		mentionItems = items.map(c => ({ rel: c.name }));
		mentionIndex = 0;
		mentionsEl.innerHTML = '';
		if (!items.length) { mentionsEl.innerHTML = '<div class="none">' + (commandList.length ? 'No matching command' : 'Loading…') + '</div>'; }
		items.forEach((c, i) => {
			const row = el('div', 'item' + (i === 0 ? ' active' : ''));
			const base = el('span', 'base'); base.textContent = '/' + c.name;
			const dir = el('span', 'dir'); dir.style.direction = 'ltr'; dir.textContent = c.description + (c.custom ? ' · project' : '');
			row.append(base, dir);
			row.addEventListener('mousedown', ev => { ev.preventDefault(); pickMention(i); });
			mentionsEl.appendChild(row);
		});
		mentionsEl.hidden = false;
	}

	function handleMentionKey(e) {
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			if (!mentionItems.length) { return true; }
			mentionIndex = (mentionIndex + (e.key === 'ArrowDown' ? 1 : -1) + mentionItems.length) % mentionItems.length;
			[...mentionsEl.querySelectorAll('.item')].forEach((r, i) => r.classList.toggle('active', i === mentionIndex));
			return true;
		}
		if ((e.key === 'Enter' || e.key === 'Tab') && mentionItems.length) { e.preventDefault(); pickMention(mentionIndex); return true; }
		if (e.key === 'Escape') { e.preventDefault(); mentionsEl.hidden = true; return true; }
		return false;
	}

	function pickMention(i) {
		const it = mentionItems[i];
		if (!it) { return; }
		if (menuKind === 'commands') {
			input.value = '/' + it.rel + ' ' + input.value.slice(input.selectionStart).replace(/^\S*/, '');
			input.selectionStart = input.selectionEnd = it.rel.length + 2;
			mentionsEl.hidden = true;
			input.focus();
			autoGrow();
			return;
		}
		const pos = input.selectionStart;
		const before = input.value.slice(0, pos).replace(/@[\w./\\-]*$/, '@' + it.rel + ' ');
		input.value = before + input.value.slice(pos);
		input.selectionStart = input.selectionEnd = before.length;
		mentionsEl.hidden = true;
		input.focus();
		autoGrow();
	}

	// ------------------------------------------------------------ messages from the extension
	window.addEventListener('message', ev => {
		const m = ev.data;
		switch (m.type) {
			case 'state': onState(m); break;
			case 'load': load(m.events, m.running); break;
			case 'event': handle(m.event, false); break;
			case 'header': onHeader(m); break;
			case 'changes': renderChanges(m.files); break;
			case 'files': if (menuKind === 'files' && m.query === mentionQuery && mentionToken() !== null) { renderMentions(m.items); } break;
			case 'commands': commandList = m.items; { const sq = slashToken(); if (sq !== null) { renderCommands(sq); } } break;
			case 'restored': input.value = m.text; autoGrow(); input.focus(); note(`Checkpoint restored. ${m.files} file${m.files === 1 ? '' : 's'} reverted. Edit your message and send again.`); break;
			case 'setMode': modeSel.value = m.mode; syncModePill(); break;
			case 'focusInput': input.focus(); break;
			case 'insertText': input.value = (input.value ? input.value.replace(/\s*$/, ' ') : '') + m.text; autoGrow(); break;
		}
	});

	function onState(m) {
		hasKey = m.hasKey;
		modelSel.innerHTML = '';
		for (const mo of m.models) {
			const o = document.createElement('option');
			o.value = mo.key; o.textContent = mo.label; o.title = mo.provider;
			modelSel.appendChild(o);
		}
		const sep = document.createElement('option'); sep.disabled = true; sep.textContent = '────────'; modelSel.appendChild(sep);
		const key = document.createElement('option'); key.value = '__key'; key.textContent = 'Set API key…'; modelSel.appendChild(key);
		const manage = document.createElement('option'); manage.value = '__manage'; manage.textContent = 'Manage models…'; modelSel.appendChild(manage);
		if (m.selected) { modelSel.value = m.selected; modelSel.dataset.sel = m.selected; }
		const hint = document.querySelector('.empty .keyhint');
		if (hint) { /** @type {HTMLElement} */ (hint).hidden = hasKey; }
	}

	function onHeader(m) {
		titleEl.textContent = m.title || '';
		running = m.running;
		sendBtn.hidden = running;
		stopBtn.hidden = !running;
		statusEl.innerHTML = '';
		if (running) {
			statusEl.append(el('span', 'spinner'), document.createTextNode('Working'));
		} else if (m.status === 'review') {
			statusEl.textContent = 'Needs review';
		}
	}

	// ------------------------------------------------------------ transcript
	function load(events, isRunning) {
		messagesEl.innerHTML = '';
		turnEl = null; textEl = null; text = '';
		if (!events.length) { renderEmpty(); return; }
		for (const e of events) { handle(e, true); }
		if (!isRunning) { finishRunningLines(); }
		messagesEl.scrollTop = messagesEl.scrollHeight;
	}

	function handle(e, replay) {
		switch (e.type) {
			case 'user': addTurn(e); break;
			case 'assistantStart': textEl = null; break;
			case 'text': appendText(e.delta); break;
			case 'toolStart': toolStart(e); break;
			case 'toolEnd': toolEnd(e); break;
			case 'file': fileCard(e); break;
			case 'approval': if (!e.resolved) { approval(e); } break;
			case 'approvalResolved': document.querySelector(`.approval[data-id="${css(e.id)}"]`)?.remove(); break;
			case 'questions': questions(e); break;
			case 'answers': answered(e.id, e.text); break;
			case 'plan': planCard(e); break;
			case 'error': errorBox(e.message, e.needsKey); break;
			case 'done': done(e); break;
		}
		if (!replay) { scroll(); }
	}

	function renderEmpty() {
		const d = el('div', 'empty');
		d.innerHTML = `
			<div class="mark">P</div>
			<h2>What are we building?</h2>
			<p>Describe a task and the agent will explore your code, make the changes and run checks. You review every edit before it sticks.</p>
			<div class="tips">
				<div><span>Agent edits files · Plan writes a plan first · Ask only reads</span></div>
				<div><span>Mention a file</span><span><kbd>@</kbd></span></div>
				<div><span>Edit selected code inline</span><span><kbd>Ctrl</kbd> <kbd>K</kbd></span></div>
				<div><span>New agent</span><span><kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>L</kbd></span></div>
			</div>
			<p class="keyhint" style="margin-top:16px" ${hasKey ? 'hidden' : ''}><button class="btn primary" data-act="key">Add an API key</button></p>`;
		d.querySelector('[data-act=key]')?.addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));
		messagesEl.appendChild(d);
	}

	function ensureTurn() {
		if (!turnEl) {
			messagesEl.querySelector('.empty')?.remove();
			turnEl = el('div', 'turn');
			messagesEl.appendChild(turnEl);
		}
		return turnEl;
	}

	function addTurn(e) {
		messagesEl.querySelector('.empty')?.remove();
		turnEl = el('div', 'turn');
		turnEl.dataset.turn = e.turnId;
		const p = el('div', 'prompt');
		p.innerHTML = escapeHtml(e.text).replace(/(^|\s)@([\w./\\-]+[\w])/g, '$1<span class="mention">@$2</span>');
		const meta = el('div', 'prompt-meta');
		if (e.mode && e.mode !== 'agent') { const mm = el('span', ''); mm.textContent = e.mode === 'plan' ? 'Plan' : 'Ask'; meta.appendChild(mm); }
		const restore = el('button', 'restore');
		restore.textContent = 'Restore checkpoint';
		restore.title = 'Undo every file change from this message onwards and edit the message';
		restore.hidden = true;
		restore.addEventListener('click', () => vscode.postMessage({ type: 'restore', turnId: e.turnId }));
		meta.appendChild(restore);
		turnEl.append(p, meta);
		messagesEl.appendChild(turnEl);
		textEl = null; text = '';
	}

	function appendText(delta) {
		const t = ensureTurn();
		if (!textEl) { textEl = el('div', 'md'); t.appendChild(textEl); text = ''; }
		text += delta;
		textEl.innerHTML = renderMarkdown(text);
	}

	function toolStart(e) {
		textEl = null;
		if (FILE_TOOLS.has(e.name) || e.name === 'ask_questions') { return; }
		const line = el('div', 'activity running' + (e.name === 'run_command' ? ' cmd' : ''));
		line.dataset.id = e.id;
		const v = el('span', 'verb'); v.textContent = e.verb;
		const t = el('span', 'target'); t.textContent = e.target; t.title = e.target;
		line.append(v, t);
		ensureTurn().appendChild(line);
	}

	function toolEnd(e) {
		let line = messagesEl.querySelector(`.activity[data-id="${css(e.id)}"]`);
		if (!line && !e.ok && FILE_TOOLS.has(e.name)) {
			line = el('div', 'activity');
			line.innerHTML = `<span class="verb"></span><span class="target"></span>`;
			/** @type {HTMLElement} */ (line.querySelector('.verb')).textContent = 'Edit failed';
			ensureTurn().appendChild(line);
		}
		if (!line) { return; }
		line.classList.remove('running');
		if (!e.ok) {
			line.classList.add('fail');
			if (e.summary) { const n = el('span', 'note'); n.textContent = '· ' + shorten(e.summary, 70); n.title = e.summary; line.appendChild(n); }
		} else if (e.name === 'search_text' || e.name === 'find_files' || e.name === 'run_command') {
			const m = /→\s*(.+)$/.exec(e.summary || '');
			if (m) { const n = el('span', 'note'); n.textContent = '· ' + m[1]; line.appendChild(n); }
		}
	}

	function fileCard(e) {
		const key = e.turnId + '|' + e.uri;
		let card = /** @type {HTMLElement|null} */ (messagesEl.querySelector(`.file[data-key="${css(key)}"]`));
		if (!card) {
			card = /** @type {HTMLElement} */ (el('button', 'file'));
			card.dataset.key = key;
			card.title = 'Review changes';
			card.addEventListener('click', () => vscode.postMessage({ type: 'diff', uri: e.uri }));
			const turn = messagesEl.querySelector(`.turn[data-turn="${css(e.turnId)}"]`) || ensureTurn();
			turn.appendChild(card);
			textEl = null;
		}
		const tag = e.deleted ? '<span class="tag">deleted</span>' : e.created ? '<span class="tag">new</span>' : '';
		card.innerHTML = `${FILE_ICON}<span class="name"></span>${tag}<span class="stats"><span class="add">+${e.added}</span> <span class="del">-${e.removed}</span></span>`;
		/** @type {HTMLElement} */ (card.querySelector('.name')).textContent = e.rel;
	}

	function approval(e) {
		const box = el('div', 'approval');
		box.dataset.id = e.id;
		box.innerHTML = `<div class="label"></div><pre></pre><div class="row"><button class="btn text">Skip</button><button class="btn primary">${e.label ? 'Allow' : 'Run'}</button></div>`;
		/** @type {HTMLElement} */ (box.querySelector('.label')).textContent = e.label || 'Run this command?';
		/** @type {HTMLElement} */ (box.querySelector('pre')).textContent = e.command;
		const [skip, run] = box.querySelectorAll('button');
		run.addEventListener('click', () => vscode.postMessage({ type: 'approve', id: e.id, ok: true }));
		skip.addEventListener('click', () => vscode.postMessage({ type: 'approve', id: e.id, ok: false }));
		ensureTurn().appendChild(box);
		textEl = null;
	}

	function questions(e) {
		const qs = e.questions || [];
		const answers = qs.map(() => /** @type {Set<number>} */ (new Set()));
		const others = qs.map(() => '');
		let idx = 0;
		const box = el('div', 'questions');
		box.dataset.id = e.id;
		ensureTurn().appendChild(box);
		textEl = null;
		if (e.resolved) { box.classList.add('done'); box.innerHTML = `<div class="top"><span>Questions</span></div><div class="answer">Not answered</div>`; return; }

		const render = () => {
			const q = qs[idx];
			box.innerHTML = `<div class="top"><span>Questions${qs.length > 1 ? ` · ${idx + 1} of ${qs.length}` : ''}</span><span class="pager"><button data-d="-1" ${idx === 0 ? 'disabled' : ''}>‹</button><button data-d="1" ${idx === qs.length - 1 ? 'disabled' : ''}>›</button></span></div><div class="q"></div><div class="opts"></div><input class="other" placeholder="Other… (type your own answer)"><div class="row"><button class="btn text" data-act="skip">Skip</button><button class="btn primary" data-act="next">${idx === qs.length - 1 ? 'Continue' : 'Next'}</button></div>`;
			/** @type {HTMLElement} */ (box.querySelector('.q')).textContent = q.question;
			const opts = /** @type {HTMLElement} */ (box.querySelector('.opts'));
			q.options.forEach((o, i) => {
				const b = el('button', 'opt' + (answers[idx].has(i) ? ' sel' : ''));
				b.innerHTML = `<span class="n">${i + 1}</span><span></span>`;
				/** @type {HTMLElement} */ (b.lastElementChild).textContent = o;
				b.addEventListener('click', () => {
					if (!q.allow_multiple) { answers[idx].clear(); }
					answers[idx].has(i) && q.allow_multiple ? answers[idx].delete(i) : answers[idx].add(i);
					render();
				});
				opts.appendChild(b);
			});
			const other = /** @type {HTMLInputElement} */ (box.querySelector('.other'));
			other.value = others[idx];
			other.addEventListener('input', () => { others[idx] = other.value; });
			box.querySelectorAll('.pager button').forEach(b => b.addEventListener('click', () => { idx += Number(/** @type {HTMLElement} */ (b).dataset.d); render(); }));
			box.querySelector('[data-act=skip]')?.addEventListener('click', () => submit(true));
			box.querySelector('[data-act=next]')?.addEventListener('click', () => { if (idx < qs.length - 1) { idx++; render(); } else { submit(false); } });
		};
		const submit = (/** @type {boolean} */ skipped) => {
			const lines = skipped ? ['The user skipped the questions. Use sensible defaults and say which you chose.'] : qs.map((q, i) => {
				const picked = [...answers[i]].map(n => q.options[n]);
				if (others[i].trim()) { picked.push(others[i].trim()); }
				return `${q.question}\n→ ${picked.length ? picked.join('; ') : '(no answer, use your judgment)'}`;
			});
			vscode.postMessage({ type: 'answer', id: e.id, text: lines.join('\n\n') });
		};
		box.addEventListener('keydown', ev => {
			const k = /** @type {KeyboardEvent} */ (ev);
			if (/** @type {HTMLElement} */ (k.target).tagName === 'INPUT') { return; }
			const n = Number(k.key);
			if (n >= 1 && n <= qs[idx].options.length) { /** @type {HTMLElement} */ (box.querySelectorAll('.opt')[n - 1]).click(); }
		});
		render();
	}

	function answered(id, txt) {
		const box = messagesEl.querySelector(`.questions[data-id="${css(id)}"]`);
		if (!box) { return; }
		box.classList.add('done');
		box.innerHTML = `<div class="top"><span>Questions answered</span></div><div class="answer"></div>`;
		/** @type {HTMLElement} */ (box.querySelector('.answer')).textContent = txt;
	}

	function planCard(e) {
		const box = el('div', 'plan');
		box.innerHTML = `<div class="label">Plan ready</div><div class="title"></div><div class="path"></div><div class="row"><button class="btn" data-act="open">Open plan</button><button class="btn primary" data-act="build">Build</button></div>`;
		/** @type {HTMLElement} */ (box.querySelector('.title')).textContent = e.title;
		/** @type {HTMLElement} */ (box.querySelector('.path')).textContent = e.rel;
		box.querySelector('[data-act=open]')?.addEventListener('click', () => vscode.postMessage({ type: 'openPlan', uri: e.uri }));
		box.querySelector('[data-act=build]')?.addEventListener('click', () => { if (!running) { vscode.postMessage({ type: 'buildPlan', uri: e.uri }); } });
		ensureTurn().appendChild(box);
		textEl = null;
	}

	function errorBox(message, needsKey) {
		const d = el('div', 'error');
		d.textContent = message;
		if (needsKey) {
			const b = el('button', 'btn'); b.textContent = 'Set API key';
			b.addEventListener('click', () => vscode.postMessage({ type: 'setKey' }));
			d.appendChild(b);
		}
		ensureTurn().appendChild(d);
		textEl = null;
	}

	function done(e) {
		const turn = messagesEl.querySelector(`.turn[data-turn="${css(e.turnId)}"]`) || turnEl;
		if (turn) {
			if (e.hasChanges) { const r = /** @type {HTMLElement|null} */ (turn.querySelector('.restore')); if (r) { r.hidden = false; } }
			const w = el('div', 'worked');
			w.textContent = (e.stopped ? 'Stopped after ' : 'Worked for ') + fmtDuration(e.elapsedMs || 0);
			turn.appendChild(w);
		}
		finishRunningLines();
		document.querySelectorAll('.approval').forEach(a => a.remove());
		turnEl = null; textEl = null;
	}

	function finishRunningLines() {
		messagesEl.querySelectorAll('.activity.running').forEach(l => l.classList.remove('running'));
	}

	function note(t) {
		const n = el('div', 'note'); n.textContent = t;
		messagesEl.appendChild(n);
		scroll();
	}

	// ------------------------------------------------------------ pending changes
	function renderChanges(files) {
		changesEl.hidden = !files.length;
		changesEl.classList.toggle('open', changesOpen);
		changesEl.innerHTML = '';
		if (!files.length) { return; }
		const total = files.reduce((a, f) => [a[0] + f.added, a[1] + f.removed], [0, 0]);
		const head = el('div', 'head');
		const sum = el('span', 'sum');
		sum.innerHTML = `<span class="chev">›</span><span>${files.length} file${files.length === 1 ? '' : 's'} to review</span><span class="add">+${total[0]}</span><span class="del">-${total[1]}</span>`;
		sum.addEventListener('click', () => { changesOpen = !changesOpen; changesEl.classList.toggle('open', changesOpen); });
		const rej = el('button', 'btn text'); rej.textContent = 'Reject all';
		const acc = el('button', 'btn primary'); acc.textContent = 'Accept all';
		rej.addEventListener('click', () => vscode.postMessage({ type: 'reject' }));
		acc.addEventListener('click', () => vscode.postMessage({ type: 'accept' }));
		head.append(sum, rej, acc);
		const list = el('div', 'files');
		for (const f of files) {
			const row = el('div', 'f');
			const name = el('button', 'name'); name.textContent = f.relPath + (f.created ? '  (new)' : f.deleted ? '  (deleted)' : ''); name.title = 'Review diff';
			name.addEventListener('click', () => vscode.postMessage({ type: 'diff', uri: f.uri }));
			const st = el('span', 'stats'); st.innerHTML = `<span class="add">+${f.added}</span> <span class="del">-${f.removed}</span>`;
			const r = el('button', 'ib'); r.textContent = '✕'; r.title = 'Reject';
			r.addEventListener('click', () => vscode.postMessage({ type: 'reject', uri: f.uri }));
			const a = el('button', 'ib'); a.textContent = '✓'; a.title = 'Accept';
			a.addEventListener('click', () => vscode.postMessage({ type: 'accept', uri: f.uri }));
			row.append(name, st, r, a);
			list.appendChild(row);
		}
		changesEl.append(head, list);
	}

	// ------------------------------------------------------------ helpers
	function el(tag, cls) { const e = document.createElement(tag); if (cls) { e.className = cls; } return e; }
	function css(s) { return String(s).replace(/["\\]/g, '\\$&'); }
	function shorten(s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; }
	function scroll() {
		const near = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 240;
		if (near) { messagesEl.scrollTop = messagesEl.scrollHeight; }
	}
	function fmtDuration(ms) {
		const s = Math.max(1, Math.round(ms / 1000));
		return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
	}
	function escapeHtml(s) {
		return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
	}

	/** Small, safe Markdown renderer: fenced code, inline code, headings, lists, bold/italic, links. */
	function renderMarkdown(src) {
		return src.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g).map(part => {
			const fence = /^```([^\n]*)\n([\s\S]*?)(?:```)?$/.exec(part);
			if (fence) {
				return `<pre class="code"><div class="lang">${escapeHtml(fence[1].trim())}</div><code>${escapeHtml(fence[2].replace(/\n$/, ''))}</code></pre>`;
			}
			return renderBlocks(part);
		}).join('');
	}

	function renderBlocks(t) {
		let html = '';
		let list = null;
		const close = () => { if (list) { html += `</${list}>`; list = null; } };
		for (const line of t.split('\n')) {
			let m;
			if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { close(); html += `<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`; }
			else if ((m = /^\s*[-*]\s+(?:\[( |x)\]\s+)?(.*)$/.exec(line))) {
				if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; }
				html += `<li>${m[1] !== undefined ? (m[1] === 'x' ? '☑ ' : '☐ ') : ''}${inline(m[2])}</li>`;
			}
			else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) { if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
			else if (!line.trim()) { close(); }
			else { close(); html += `<p>${inline(line)}</p>`; }
		}
		close();
		return html;
	}

	function inline(s) {
		const codes = [];
		s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
		s = escapeHtml(s)
			.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
			.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
			.replace(/(^|\W)_([^_]+)_(?=\W|$)/g, '$1<em>$2</em>')
			.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
		return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[+i])}</code>`);
	}

	vscode.postMessage({ type: 'ready' });
}());
