// Injected into pages shown in Product Browser. Forwards console errors and powers Design mode.
(function () {
	if (window.__productHelper) { return; }
	window.__productHelper = true;
	var send = function (o) {
		try { navigator.sendBeacon ? navigator.sendBeacon('/__product__/event', JSON.stringify(o)) : fetch('/__product__/event', { method: 'POST', body: JSON.stringify(o) }); } catch (e) { /* ignore */ }
	};
	var fmt = function (a) {
		try { return Array.prototype.map.call(a, function (x) { return x instanceof Error ? (x.stack || x.message) : typeof x === 'object' ? JSON.stringify(x) : String(x); }).join(' '); } catch (e) { return String(a[0]); }
	};
	['error', 'warn'].forEach(function (level) {
		var orig = console[level];
		console[level] = function () { send({ type: 'console', level: level, text: fmt(arguments), url: location.href }); return orig.apply(console, arguments); };
	});
	window.addEventListener('error', function (e) { send({ type: 'console', level: 'error', text: (e.error && e.error.stack) || e.message, url: location.href }); });
	window.addEventListener('unhandledrejection', function (e) { send({ type: 'console', level: 'error', text: 'Unhandled rejection: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason), url: location.href }); });

	var notifyNav = function () { try { parent.postMessage({ __product: 'nav', url: location.href, title: document.title }, '*'); } catch (e) { /* ignore */ } };
	window.addEventListener('load', notifyNav);
	var push = history.pushState; history.pushState = function () { var r = push.apply(this, arguments); notifyNav(); return r; };
	var rep = history.replaceState; history.replaceState = function () { var r = rep.apply(this, arguments); notifyNav(); return r; };
	window.addEventListener('popstate', notifyNav);

	// ---- Design mode ------------------------------------------------------------------------
	var picking = false, box = null, label = null, current = null;
	function ensureOverlay() {
		if (box) { return; }
		box = document.createElement('div');
		box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:1.5px solid #fff;background:rgba(255,255,255,.08);box-shadow:0 0 0 1px rgba(0,0,0,.6);border-radius:2px;transition:all .05s';
		label = document.createElement('div');
		label.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;font:11px/1.6 ui-monospace,Menlo,Consolas,monospace;padding:0 6px;border-radius:4px;background:#111;color:#f5f5f7;border:1px solid #333;white-space:nowrap';
		document.documentElement.appendChild(box);
		document.documentElement.appendChild(label);
	}
	function selectorFor(el) {
		if (el.id) { return '#' + CSS.escape(el.id); }
		var parts = [];
		while (el && el.nodeType === 1 && parts.length < 5 && el !== document.body) {
			var s = el.tagName.toLowerCase();
			var cls = Array.prototype.filter.call(el.classList, function (c) { return !/^(css|sc|jsx)-|\d{3,}/.test(c); }).slice(0, 2);
			if (cls.length) { s += '.' + cls.map(function (c) { return CSS.escape(c); }).join('.'); }
			var p = el.parentElement;
			if (p) { var same = Array.prototype.filter.call(p.children, function (x) { return x.tagName === el.tagName; }); if (same.length > 1) { s += ':nth-of-type(' + (same.indexOf(el) + 1) + ')'; } }
			parts.unshift(s);
			if (el.id) { parts[0] = '#' + CSS.escape(el.id); break; }
			el = p;
		}
		return parts.join(' > ');
	}
	function onMove(e) {
		var el = document.elementFromPoint(e.clientX, e.clientY);
		if (!el || el === box || el === label) { return; }
		current = el;
		var r = el.getBoundingClientRect();
		box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
		label.textContent = el.tagName.toLowerCase() + (el.classList[0] ? '.' + el.classList[0] : '') + '  ' + Math.round(r.width) + '×' + Math.round(r.height);
		label.style.left = Math.max(4, r.left) + 'px'; label.style.top = Math.max(4, r.top - 22) + 'px';
	}
	function onClick(e) {
		if (!current) { return; }
		e.preventDefault(); e.stopPropagation();
		var cs = getComputedStyle(current), r = current.getBoundingClientRect();
		var keys = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'border', 'border-radius', 'gap', 'flex-direction', 'justify-content', 'align-items'];
		var styles = {};
		keys.forEach(function (k) { var v = cs.getPropertyValue(k); if (v && v !== 'normal' && v !== 'none' && v !== '0px' && v !== 'auto') { styles[k] = v; } });
		var html = current.outerHTML;
		if (html.length > 1500) { html = html.slice(0, 1500) + '…'; }
		send({ type: 'pick', element: { selector: selectorFor(current), tag: current.tagName.toLowerCase(), text: (current.innerText || '').trim().slice(0, 300), html: html, styles: styles, rect: { w: Math.round(r.width), h: Math.round(r.height) }, url: location.href } });
		setPicking(false);
	}
	function onKey(e) { if (e.key === 'Escape') { setPicking(false); } }
	function setPicking(on) {
		picking = on;
		ensureOverlay();
		box.style.display = label.style.display = on ? 'block' : 'none';
		document.documentElement.style.cursor = on ? 'crosshair' : '';
		var m = on ? 'addEventListener' : 'removeEventListener';
		document[m]('mousemove', onMove, true);
		document[m]('click', onClick, true);
		document[m]('keydown', onKey, true);
		try { parent.postMessage({ __product: 'picking', on: on }, '*'); } catch (e) { /* ignore */ }
	}
	window.addEventListener('message', function (e) {
		if (e.data && e.data.__product === 'pick') { setPicking(!picking); }
		if (e.data && e.data.__product === 'back') { history.back(); }
		if (e.data && e.data.__product === 'forward') { history.forward(); }
	});
})();
