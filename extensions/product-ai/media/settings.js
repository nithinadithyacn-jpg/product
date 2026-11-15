// @ts-check
(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const root = /** @type {HTMLElement} */ (document.getElementById('root'));
	const post = (m) => vscode.postMessage(m);
	const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
	let draft = { provider: 'anthropic', id: '', label: '', baseUrl: '' };

	window.addEventListener('message', ev => { if (ev.data.type === 'state') { render(ev.data); } });

	function toggle(key, checked) {
		return `<label class="switch"><input type="checkbox" data-set="${key}" ${checked ? 'checked' : ''}><span></span></label>`;
	}

	function render(s) {
		const focused = document.activeElement && /** @type {HTMLElement} */ (document.activeElement).dataset?.focusKey;
		const tabModel = s.tab.model || { provider: 'auto' };
		root.innerHTML = `
			<h1>Product AI</h1>
			<p class="sub">Models, keys and how the agent behaves. Keys are stored in your OS keychain, never in settings files.</p>

			<section><h2>Providers</h2><div class="card">
				${s.providers.map(p => `<div class="row">
					<div class="grow"><div class="name">${esc(p.label)}</div>
					<div class="desc">${p.needsKey ? 'API key' : p.id === 'ollama' ? 'Runs locally, no key needed' : 'Any OpenAI-compatible server'}</div></div>
					<span class="status ${p.hasKey ? 'ok' : ''}"><span class="dot"></span>${p.needsKey ? (p.hasKey ? 'Key saved' : 'Not set') : 'Ready'}</span>
					${p.needsKey ? `<button class="btn" data-act="setKey" data-p="${p.id}">${p.hasKey ? 'Change' : 'Add key'}</button>${p.hasKey ? `<button class="btn text" data-act="removeKey" data-p="${p.id}">Remove</button>` : ''}` : ''}
				</div>`).join('')}
			</div></section>

			<section><h2>Models</h2><div class="card">
				${s.models.map((m, i) => `<div class="row">
					<input class="radio" type="radio" name="sel" data-act="selectModel" data-key="${esc(m.key)}" ${m.key === s.selected ? 'checked' : ''} title="Default model">
					<div class="grow"><div class="name">${esc(m.label || m.id)}</div><div class="desc"><span class="mono">${esc(m.id)}</span> · ${esc(m.provider)}${m.baseUrl ? ' · ' + esc(m.baseUrl) : ''}</div></div>
					<button class="icon-btn" data-act="moveModel" data-key="${esc(m.key)}" data-dir="-1" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
					<button class="icon-btn" data-act="moveModel" data-key="${esc(m.key)}" data-dir="1" title="Move down" ${i === s.models.length - 1 ? 'disabled' : ''}>↓</button>
					<button class="icon-btn" data-act="removeModel" data-key="${esc(m.key)}" title="Remove">✕</button>
				</div>`).join('')}
				<div class="add-model">
					<select data-draft="provider">${s.providers.map(p => `<option value="${p.id}" ${draft.provider === p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select>
					<input type="text" data-draft="id" data-focus-key="id" placeholder="Model id, e.g. claude-sonnet-5-5" value="${esc(draft.id)}">
					<input type="text" data-draft="label" data-focus-key="label" placeholder="Name (optional)" value="${esc(draft.label)}">
					<button class="btn primary" data-act="addModel">Add</button>
				</div>
			</div></section>

			<section><h2>Tab completions</h2><div class="card">
				<div class="row"><div class="grow"><div class="name">Ghost-text suggestions</div><div class="desc">Suggests the rest of the line or block as you type; press Tab to accept.</div></div>${toggle('tab.enabled', s.tab.enabled)}</div>
				<div class="row"><div class="grow"><div class="name">Completion model</div><div class="desc">Auto picks Codestral, Claude Haiku or Gemini Flash from your keys. Ollama is free and local.</div></div>
					<select data-tab="provider">${['auto', 'ollama', 'mistral', 'anthropic', 'gemini', 'openai', 'openrouter', 'custom'].map(p => `<option ${tabModel.provider === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
					${tabModel.provider !== 'auto' ? `<input type="text" data-tab="id" data-focus-key="tabid" placeholder="${tabModel.provider === 'ollama' ? 'qwen2.5-coder:1.5b' : 'model id'}" value="${esc(tabModel.id || '')}">` : ''}
				</div>
			</div></section>

			<section><h2>Codebase index</h2><div class="card">
				<div class="row"><div class="grow"><div class="name">Index</div><div class="desc">${s.index.files} files indexed · keyword search${s.index.semantic ? ` + semantic (${esc(s.index.model)})` : ''}</div></div><button class="btn" data-act="rebuildIndex">Rebuild</button></div>
				<div class="row"><div class="grow"><div class="name">Semantic search</div><div class="desc">Uses embeddings to find code by meaning. Costs API credits except with Ollama.</div></div>
					<select data-emb="provider">${['off', 'openai', 'gemini', 'ollama'].map(p => `<option ${s.embeddings.provider === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
				</div>
			</div></section>

			<section><h2>Agent</h2><div class="card">
				<div class="row"><div class="grow"><div class="name">Run commands without asking</div><div class="desc">Otherwise each shell command waits for your approval.</div></div>${toggle('autoRunCommands', s.agent.autoRunCommands)}</div>
				<div class="row"><div class="grow"><div class="name">Allow MCP tools without asking</div><div class="desc">Read-only MCP tools never ask.</div></div>${toggle('mcp.autoApprove', s.agent.mcpAutoApprove)}</div>
				<div class="row"><div class="grow"><div class="name">Max steps per message</div><div class="desc">How many model and tool rounds an agent may take before pausing.</div></div><input type="number" min="1" max="200" data-num="maxAgentSteps" value="${s.agent.maxAgentSteps}"></div>
				<div class="row" style="display:block"><div class="name" style="margin-bottom:6px">Personal rules</div><div class="desc" style="margin-bottom:8px">Always followed, in every project. Project rules live in .product/rules.md.</div>
					<textarea data-text="rules" data-focus-key="rules" placeholder="e.g. Prefer small functions. Use TypeScript strict mode. Never add new dependencies without asking.">${esc(s.agent.rules)}</textarea></div>
			</div></section>

			<section><h2>MCP servers</h2><div class="card">
				${s.mcp.length ? s.mcp.map(m => `<div class="row"><div class="grow"><div class="name">${esc(m.name)}</div><div class="desc">${m.status === 'ready' ? `${m.tools} tools` : esc(m.error || m.status)}</div></div><span class="status ${m.status === 'ready' ? 'ok' : m.status === 'error' ? 'err' : ''}"><span class="dot"></span>${esc(m.status)}</span></div>`).join('')
				: '<div class="row"><div class="grow"><div class="desc">No MCP servers configured. Add them in .product/mcp.json or the productAi.mcpServers setting.</div></div></div>'}
				<div class="row"><span class="grow"></span><button class="btn text" data-act="mcpRestart">Restart</button><button class="btn" data-act="mcp">Manage…</button></div>
			</div></section>

			<div class="footer"><span>Product AI ${esc(s.version)}</span><button class="btn text" data-act="openJson">Open settings.json</button></div>`;
		bind();
		if (focused) { const el = /** @type {HTMLInputElement|null} */ (root.querySelector(`[data-focus-key="${focused}"]`)); if (el) { el.focus(); el.selectionStart = el.selectionEnd = el.value.length; } }
		root.dataset.tab = JSON.stringify(tabModel);
	}

	function bind() {
		root.querySelectorAll('[data-act]').forEach(el => el.addEventListener(el.tagName === 'INPUT' ? 'change' : 'click', () => {
			const d = /** @type {HTMLElement} */ (el).dataset;
			if (d.act === 'addModel') {
				if (!draft.id.trim()) { /** @type {HTMLInputElement} */ (root.querySelector('[data-draft=id]')).focus(); return; }
				post({ type: 'addModel', model: draft });
				draft = { provider: draft.provider, id: '', label: '', baseUrl: '' };
				return;
			}
			post({ type: d.act, provider: d.p, key: d.key, dir: Number(d.dir) });
		}));
		root.querySelectorAll('[data-set]').forEach(el => el.addEventListener('change', () => post({ type: 'set', key: /** @type {HTMLElement} */ (el).dataset.set, value: /** @type {HTMLInputElement} */ (el).checked })));
		root.querySelectorAll('[data-draft]').forEach(el => el.addEventListener('input', () => { draft[/** @type {HTMLElement} */ (el).dataset.draft] = /** @type {HTMLInputElement} */ (el).value; }));
		root.querySelectorAll('[data-num]').forEach(el => el.addEventListener('change', () => post({ type: 'set', key: /** @type {HTMLElement} */ (el).dataset.num, value: Math.max(1, Number(/** @type {HTMLInputElement} */ (el).value) || 40) })));
		root.querySelectorAll('[data-text]').forEach(el => el.addEventListener('change', () => post({ type: 'set', key: /** @type {HTMLElement} */ (el).dataset.text, value: /** @type {HTMLTextAreaElement} */ (el).value })));
		root.querySelectorAll('[data-emb]').forEach(el => el.addEventListener('change', () => {
			const p = /** @type {HTMLSelectElement} */ (el).value;
			post({ type: 'set', key: 'index.embeddings', value: p === 'ollama' ? { provider: p, model: 'nomic-embed-text' } : { provider: p } });
		}));
		root.querySelectorAll('[data-tab]').forEach(el => el.addEventListener('change', () => {
			const cur = JSON.parse(root.dataset.tab || '{}');
			const k = /** @type {HTMLElement} */ (el).dataset.tab;
			const v = /** @type {HTMLInputElement} */ (el).value.trim();
			const next = k === 'provider' ? (v === 'auto' ? { provider: 'auto' } : { provider: v, id: v === 'ollama' ? 'qwen2.5-coder:1.5b' : (cur.id || '') }) : { ...cur, id: v };
			post({ type: 'set', key: 'tab.model', value: next });
		}));
	}

	post({ type: 'ready' });
}());
