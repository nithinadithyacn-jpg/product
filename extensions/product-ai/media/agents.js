// @ts-check
// Product AI: list of agent sessions.
(function () {
	// @ts-ignore  (shared when chat and agents run in the same Agents Window)
	const vscode = window.__productApi || (window.__productApi = acquireVsCodeApi());
	const list = /** @type {HTMLElement} */ (document.getElementById('list'));
	const q = /** @type {HTMLInputElement} */ (document.getElementById('q'));
	let data = { items: [], current: '', now: Date.now() };

	const ICONS = {
		done: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="7" cy="7" r="5.6"/><path d="M4.6 7.1l1.6 1.6 3.2-3.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
		review: '<span class="dot"></span>',
		error: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="7" cy="7" r="5.6"/><path d="M7 4.2v3.4M7 9.6v.1" stroke-linecap="round"/></svg>',
		new: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="7" cy="7" r="5.6" stroke-dasharray="2 2"/></svg>',
	};

	q.addEventListener('input', render);
	window.addEventListener('message', ev => { if (ev.data.type === 'sessions') { data = ev.data; render(); } });

	function render() {
		const term = q.value.trim().toLowerCase();
		const items = data.items.filter(i => !term || i.title.toLowerCase().includes(term) || (i.preview || '').toLowerCase().includes(term));
		list.innerHTML = '';
		if (!items.length) {
			const b = document.createElement('div');
			b.className = 'blank';
			b.innerHTML = term ? 'No agents match.' : 'No agents yet. Start one and it will appear here, so you can run several at once and come back to them.<br><button class="btn primary">New agent</button>';
			b.querySelector('button')?.addEventListener('click', () => vscode.postMessage({ type: 'new' }));
			list.appendChild(b);
			return;
		}
		const day = 86400000;
		const startOfToday = new Date(data.now); startOfToday.setHours(0, 0, 0, 0);
		const groups = [
			{ name: 'Running', test: i => i.status === 'running' },
			{ name: 'Needs review', test: i => i.status === 'review' },
			{ name: 'Today', test: i => i.updatedAt >= startOfToday.getTime() },
			{ name: 'This week', test: i => i.updatedAt >= startOfToday.getTime() - 6 * day },
			{ name: 'Earlier', test: () => true },
		];
		const used = new Set();
		for (const g of groups) {
			const members = items.filter(i => !used.has(i.id) && g.test(i));
			if (!members.length) { continue; }
			members.forEach(i => used.add(i.id));
			const sec = document.createElement('div');
			sec.className = 'group';
			sec.innerHTML = `<h3><span>${g.name}</span><span class="count">${members.length}</span></h3>`;
			for (const i of members) { sec.appendChild(row(i)); }
			list.appendChild(sec);
		}
	}

	function row(i) {
		const b = document.createElement('button');
		b.className = 'item' + (i.id === data.current ? ' current' : '');
		const st = document.createElement('span');
		st.className = 'st ' + i.status;
		st.innerHTML = i.status === 'running' ? '<span class="spinner"></span>' : (ICONS[i.status] || ICONS.done);
		const title = document.createElement('span'); title.className = 'title'; title.textContent = i.title;
		const time = document.createElement('span'); time.className = 'time'; time.textContent = ago(i.updatedAt);
		const sub = document.createElement('span'); sub.className = 'sub';
		const stats = i.added || i.removed ? `<span class="add">+${i.added}</span> <span class="del">-${i.removed}</span> · ` : '';
		sub.innerHTML = stats;
		if (i.worktree) { const w = document.createElement('span'); w.className = 'wt'; w.textContent = i.worktree === 'applied' ? 'applied' : 'worktree'; sub.appendChild(w); }
		sub.appendChild(document.createTextNode(i.preview || (i.status === 'new' ? 'Not started' : '')));
		const x = document.createElement('span'); x.className = 'x'; x.textContent = '✕'; x.title = 'Delete';
		x.addEventListener('click', ev => { ev.stopPropagation(); vscode.postMessage({ type: 'delete', id: i.id }); });
		b.append(st, title, time, sub, x);
		b.addEventListener('click', () => vscode.postMessage({ type: 'select', id: i.id }));
		b.addEventListener('dblclick', () => vscode.postMessage({ type: 'rename', id: i.id, title: i.title }));
		return b;
	}

	function ago(t) {
		const s = Math.max(0, (data.now - t) / 1000);
		if (s < 60) { return 'now'; }
		if (s < 3600) { return Math.floor(s / 60) + 'm'; }
		if (s < 86400) { return Math.floor(s / 3600) + 'h'; }
		return Math.floor(s / 86400) + 'd';
	}

	vscode.postMessage({ type: 'ready' });
}());
