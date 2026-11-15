/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Product Browser: previews a local dev server beside the editor through a small proxy that
// injects a helper script. The helper powers Design mode (click an element to send it to the
// agent) and forwards console errors so the agent can read them.

import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as fs from 'fs';
import { webviewHtml } from './chatView';

export interface ConsoleEntry { level: string; text: string; at: number; url?: string }
export interface PickedElement { selector: string; tag: string; text: string; html: string; styles: Record<string, string>; rect: { w: number; h: number }; url: string }

const HELPER_PATH = '/__product__/helper.js';

export class ProductBrowser implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private server?: http.Server;
	private port = 0;
	private target?: URL;
	private readonly logs: ConsoleEntry[] = [];
	private readonly helperJs: string;
	private onPick?: (el: PickedElement) => void;

	constructor(private readonly extensionUri: vscode.Uri) {
		this.helperJs = fs.readFileSync(vscode.Uri.joinPath(extensionUri, 'media', 'browser-helper.js').fsPath, 'utf8');
	}

	setPickHandler(fn: (el: PickedElement) => void): void { this.onPick = fn; }

	dispose(): void {
		this.panel?.dispose();
		this.server?.close();
	}

	recentConsole(limit = 50): ConsoleEntry[] {
		return this.logs.slice(-limit);
	}

	get currentUrl(): string | undefined { return this.target?.toString(); }

	async open(url: string): Promise<void> {
		let target: URL;
		try { target = new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`); } catch { throw new Error(`Not a valid URL: ${url}`); }
		const local = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(target.hostname);
		if (!local) {
			// Remote sites can't be proxied safely; show them in the plain built-in browser.
			await vscode.commands.executeCommand('simpleBrowser.show', target.toString());
			return;
		}
		this.target = new URL(target.origin);
		await this.ensureProxy();
		const proxied = `http://127.0.0.1:${this.port}${target.pathname}${target.search}${target.hash}`;
		this.showPanel(proxied, target.toString());
	}

	// ---- proxy --------------------------------------------------------------------------------

	private ensureProxy(): Promise<void> {
		if (this.server) { return Promise.resolve(); }
		return new Promise((resolve, reject) => {
			const server = http.createServer((req, res) => this.handle(req, res));
			server.on('upgrade', (req, socket, head) => this.upgrade(req, socket as net.Socket, head));
			server.on('error', reject);
			server.listen(0, '127.0.0.1', () => {
				this.server = server;
				this.port = (server.address() as net.AddressInfo).port;
				resolve();
			});
		});
	}

	private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
		if (req.url === HELPER_PATH) {
			res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
			res.end(this.helperJs);
			return;
		}
		if (req.url === '/__product__/event' && req.method === 'POST') {
			let body = '';
			req.on('data', d => { if (body.length < 200_000) { body += d; } });
			req.on('end', () => { this.onHelperEvent(body); res.writeHead(204); res.end(); });
			return;
		}
		const target = this.target;
		if (!target) { res.writeHead(502); res.end('No target'); return; }
		const lib = target.protocol === 'https:' ? https : http;
		const headers = { ...req.headers, host: target.host, 'accept-encoding': 'identity' };
		delete headers['if-none-match']; delete headers['if-modified-since'];
		const upstream = lib.request({
			protocol: target.protocol, hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80),
			method: req.method, path: req.url, headers, rejectUnauthorized: false,
		}, up => {
			const type = String(up.headers['content-type'] ?? '');
			const outHeaders = { ...up.headers };
			delete outHeaders['content-security-policy'];
			delete outHeaders['content-security-policy-report-only'];
			delete outHeaders['x-frame-options'];
			if (typeof outHeaders.location === 'string') { outHeaders.location = outHeaders.location.replace(target.origin, `http://127.0.0.1:${this.port}`); }
			if (!type.includes('text/html')) {
				res.writeHead(up.statusCode ?? 200, outHeaders);
				up.pipe(res);
				return;
			}
			const chunks: Buffer[] = [];
			up.on('data', d => chunks.push(d));
			up.on('end', () => {
				let html = Buffer.concat(chunks).toString('utf8');
				const tag = `<script src="${HELPER_PATH}"></script>`;
				html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + tag) : tag + html;
				delete outHeaders['content-length'];
				delete outHeaders['transfer-encoding'];
				res.writeHead(up.statusCode ?? 200, outHeaders);
				res.end(html);
			});
		});
		upstream.on('error', e => {
			res.writeHead(502, { 'content-type': 'text/html' });
			res.end(`<body style="font:14px system-ui;padding:40px;color:#888;background:#141416">Can't reach ${target.origin}: ${String(e.message).replace(/</g, '&lt;')}<br><br>Is the dev server running?</body>`);
		});
		req.pipe(upstream);
	}

	/** Forwards WebSocket upgrades (hot reload) to the dev server. */
	private upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
		const target = this.target;
		if (!target) { socket.destroy(); return; }
		const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
		const up = net.connect(port, target.hostname, () => {
			const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				const k = req.rawHeaders[i];
				lines.push(`${k}: ${k.toLowerCase() === 'host' ? target.host : req.rawHeaders[i + 1]}`);
			}
			up.write(lines.join('\r\n') + '\r\n\r\n');
			if (head.length) { up.write(head); }
			up.pipe(socket);
			socket.pipe(up);
		});
		up.on('error', () => socket.destroy());
		socket.on('error', () => up.destroy());
	}

	private onHelperEvent(body: string): void {
		let e: any;
		try { e = JSON.parse(body); } catch { return; }
		if (e.type === 'console') {
			this.logs.push({ level: String(e.level), text: String(e.text).slice(0, 4000), at: Date.now(), url: e.url });
			if (this.logs.length > 500) { this.logs.splice(0, this.logs.length - 500); }
			this.panel?.webview.postMessage({ type: 'consoleCount', errors: this.logs.filter(l => l.level === 'error').length });
		} else if (e.type === 'pick') {
			this.onPick?.(e.element as PickedElement);
			this.panel?.webview.postMessage({ type: 'picked' });
		} else if (e.type === 'nav') {
			this.panel?.webview.postMessage({ type: 'nav', url: this.toPublic(String(e.url)) });
		}
	}

	private toPublic(u: string): string {
		return this.target ? u.replace(`http://127.0.0.1:${this.port}`, this.target.origin) : u;
	}

	// ---- panel --------------------------------------------------------------------------------

	private showPanel(proxied: string, display: string): void {
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		if (!this.panel) {
			this.panel = vscode.window.createWebviewPanel('productAi.browser', 'Browser', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
				enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media],
				portMapping: [{ webviewPort: this.port, extensionHostPort: this.port }],
			});
			this.panel.iconPath = new vscode.ThemeIcon('globe');
			this.panel.onDidDispose(() => { this.panel = undefined; });
			this.panel.webview.onDidReceiveMessage(m => this.onPanelMessage(m));
			const html = webviewHtml(this.panel.webview, media, 'browser.js', 'browser.css', `
<div id="bar">
	<button id="back" title="Back">‹</button><button id="fwd" title="Forward">›</button><button id="reload" title="Reload">↻</button>
	<input id="url" spellcheck="false">
	<button id="pick" title="Design mode: click an element on the page to send it to the agent">Select</button>
	<button id="errors" title="Console errors the agent can see" hidden></button>
</div>
<iframe id="frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"></iframe>`, 'Browser');
			// Allow the iframe to load the local proxy.
			this.panel.webview.html = html.replace("default-src 'none';", `default-src 'none'; frame-src http://127.0.0.1:${this.port};`);
		}
		this.panel.reveal(vscode.ViewColumn.Beside, true);
		this.panel.webview.postMessage({ type: 'load', url: proxied, display });
	}

	private async onPanelMessage(m: any): Promise<void> {
		if (m.type === 'go') { await this.open(String(m.url)); }
	}
}

export function describePicked(el: PickedElement): string {
	const styles = Object.entries(el.styles).map(([k, v]) => `${k}: ${v}`).join('; ');
	return [
		`Selected element on ${el.url}:`,
		`- selector: ${el.selector}`,
		`- size: ${el.rect.w}×${el.rect.h}px`,
		el.text ? `- text: "${el.text.slice(0, 160)}"` : '',
		`- styles: ${styles}`,
		'```html',
		el.html.slice(0, 1500),
		'```',
		'',
	].filter(Boolean).join('\n');
}
