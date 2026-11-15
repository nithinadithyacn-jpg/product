// @ts-check
(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const frame = /** @type {HTMLIFrameElement} */ (document.getElementById('frame'));
	const url = /** @type {HTMLInputElement} */ (document.getElementById('url'));
	const pick = /** @type {HTMLButtonElement} */ (document.getElementById('pick'));
	const errors = /** @type {HTMLButtonElement} */ (document.getElementById('errors'));
	let proxyOrigin = '';
	let display = '';

	const post = (msg) => { try { frame.contentWindow?.postMessage(msg, '*'); } catch (e) { /* ignore */ } };
	document.getElementById('back')?.addEventListener('click', () => post({ __product: 'back' }));
	document.getElementById('fwd')?.addEventListener('click', () => post({ __product: 'forward' }));
	document.getElementById('reload')?.addEventListener('click', () => { frame.src = frame.src; });
	pick.addEventListener('click', () => post({ __product: 'pick' }));
	errors.addEventListener('click', () => vscode.postMessage({ type: 'showConsole' }));
	url.addEventListener('keydown', e => { if (e.key === 'Enter') { vscode.postMessage({ type: 'go', url: url.value.trim() }); } });

	window.addEventListener('message', ev => {
		const m = ev.data;
		if (m && m.__product === 'picking') { pick.classList.toggle('on', !!m.on); return; }
		if (m && m.__product === 'nav') { url.value = proxyOrigin ? String(m.url).replace(proxyOrigin, new URL(display).origin) : m.url; return; }
		switch (m.type) {
			case 'load':
				proxyOrigin = new URL(m.url).origin;
				display = m.display;
				url.value = m.display;
				frame.src = m.url;
				break;
			case 'picked': pick.classList.remove('on'); break;
			case 'consoleCount': errors.hidden = !m.errors; errors.textContent = `${m.errors} error${m.errors === 1 ? '' : 's'}`; break;
		}
	});
}());
