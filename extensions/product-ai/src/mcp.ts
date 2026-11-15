/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Minimal Model Context Protocol client (stdio and streamable HTTP transports).
// Servers come from the `productAi.mcpServers` setting and the workspace's `.product/mcp.json`
// (format: { "mcpServers": { "name": { "command", "args", "env" } | { "url", "headers" } } }).

import * as vscode from 'vscode';
import * as cp from 'child_process';
import { ToolSpec } from './providers';
import { readSnapshot } from './changes';
import { workspaceRoot } from './tools';

const PROTOCOL_VERSION = '2025-06-18';
const CALL_TIMEOUT_MS = 120_000;

export interface McpServerConfig {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	disabled?: boolean;
}

interface McpTool {
	name: string;
	description?: string;
	inputSchema?: object;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface Transport {
	request(method: string, params: any, timeoutMs?: number): Promise<any>;
	notify(method: string, params?: any): Promise<void>;
	close(): void;
}

// ---------------------------------------------------------------------------
// Transports

class StdioTransport implements Transport {
	private readonly proc: cp.ChildProcess;
	private buffer = '';
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	private exited = false;

	constructor(cfg: McpServerConfig, cwd: string | undefined, private readonly log: (s: string) => void) {
		this.proc = cp.spawn(cfg.command!, cfg.args ?? [], {
			cwd: cfg.cwd ?? cwd, env: { ...process.env, ...(cfg.env ?? {}) }, shell: process.platform === 'win32', windowsHide: true,
		});
		this.proc.stdout?.setEncoding('utf8');
		this.proc.stdout?.on('data', (d: string) => this.onData(d));
		this.proc.stderr?.on('data', d => this.log(String(d).trimEnd()));
		this.proc.on('error', e => this.fail(e));
		this.proc.on('exit', code => { this.exited = true; this.fail(new Error(`server exited (code ${code})`)); });
	}

	private onData(d: string): void {
		this.buffer += d;
		let nl: number;
		while ((nl = this.buffer.indexOf('\n')) !== -1) {
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (!line) { continue; }
			let msg: any;
			try { msg = JSON.parse(line); } catch { this.log(`(non-JSON) ${line}`); continue; }
			if (msg.id !== undefined && this.pending.has(msg.id)) {
				const p = this.pending.get(msg.id)!;
				this.pending.delete(msg.id);
				clearTimeout(p.timer);
				msg.error ? p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error))) : p.resolve(msg.result);
			} else if (msg.method && msg.id !== undefined) {
				// Server -> client request (ping, roots/list, ...): answer minimally.
				const result = msg.method === 'roots/list' ? { roots: [] } : {};
				this.write({ jsonrpc: '2.0', id: msg.id, result });
			}
		}
	}

	private fail(e: Error): void {
		for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
		this.pending.clear();
	}

	private write(msg: object): void {
		if (this.exited) { throw new Error('server is not running'); }
		this.proc.stdin?.write(JSON.stringify(msg) + '\n');
	}

	request(method: string, params: any, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try { this.write({ jsonrpc: '2.0', id, method, params }); } catch (e: any) { clearTimeout(timer); this.pending.delete(id); reject(e); }
		});
	}

	async notify(method: string, params?: any): Promise<void> {
		this.write({ jsonrpc: '2.0', method, params });
	}

	close(): void {
		try { this.proc.kill(); } catch { /* ignore */ }
	}
}

class HttpTransport implements Transport {
	private nextId = 1;
	private sessionId: string | undefined;

	constructor(private readonly cfg: McpServerConfig) { }

	private async post(body: object, timeoutMs: number): Promise<Response> {
		const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL_VERSION, ...(this.cfg.headers ?? {}) };
		if (this.sessionId) { headers['mcp-session-id'] = this.sessionId; }
		const res = await fetch(this.cfg.url!, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
		const sid = res.headers.get('mcp-session-id');
		if (sid) { this.sessionId = sid; }
		return res;
	}

	async request(method: string, params: any, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
		const id = this.nextId++;
		const res = await this.post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
		if (!res.ok) { throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`); }
		const type = res.headers.get('content-type') ?? '';
		let msg: any;
		if (type.includes('text/event-stream')) {
			const text = await res.text();
			for (const block of text.split(/\r?\n\r?\n/)) {
				const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
				if (!data) { continue; }
				try { const m = JSON.parse(data); if (m.id === id) { msg = m; } } catch { /* skip */ }
			}
		} else {
			msg = await res.json();
		}
		if (!msg) { throw new Error(`No response to ${method}`); }
		if (msg.error) { throw new Error(msg.error.message ?? JSON.stringify(msg.error)); }
		return msg.result;
	}

	async notify(method: string, params?: any): Promise<void> {
		await this.post({ jsonrpc: '2.0', method, params }, 15_000).catch(() => undefined);
	}

	close(): void {
		if (this.sessionId) {
			fetch(this.cfg.url!, { method: 'DELETE', headers: { 'mcp-session-id': this.sessionId, ...(this.cfg.headers ?? {}) } }).catch(() => undefined);
		}
	}
}

// ---------------------------------------------------------------------------

class McpServer {
	transport?: Transport;
	tools: McpTool[] = [];
	status: 'starting' | 'ready' | 'error' | 'disabled' = 'starting';
	error = '';
	private ready?: Promise<void>;

	constructor(readonly name: string, readonly cfg: McpServerConfig, private readonly log: vscode.OutputChannel) { }

	start(): Promise<void> {
		if (this.ready) { return this.ready; }
		this.ready = (async () => {
			if (this.cfg.disabled) { this.status = 'disabled'; return; }
			try {
				const root = workspaceRoot();
				this.transport = this.cfg.url
					? new HttpTransport(this.cfg)
					: new StdioTransport(this.cfg, root?.scheme === 'file' ? root.fsPath : undefined, s => this.log.appendLine(`[${this.name}] ${s}`));
				await this.transport.request('initialize', {
					protocolVersion: PROTOCOL_VERSION,
					capabilities: { roots: { listChanged: false } },
					clientInfo: { name: 'Product', version: '0.3.0' },
				}, 30_000);
				await this.transport.notify('notifications/initialized');
				const tools: McpTool[] = [];
				let cursor: string | undefined;
				do {
					const r = await this.transport.request('tools/list', cursor ? { cursor } : {}, 30_000);
					tools.push(...(r?.tools ?? []));
					cursor = r?.nextCursor;
				} while (cursor && tools.length < 500);
				this.tools = tools;
				this.status = 'ready';
				this.log.appendLine(`[${this.name}] ready with ${tools.length} tools`);
			} catch (e: any) {
				this.status = 'error';
				this.error = e?.message ?? String(e);
				this.log.appendLine(`[${this.name}] failed: ${this.error}`);
				this.transport?.close();
			}
		})();
		return this.ready;
	}

	async call(tool: string, args: any): Promise<{ text: string; isError: boolean }> {
		if (!this.transport || this.status !== 'ready') { throw new Error(`MCP server "${this.name}" is not ready${this.error ? `: ${this.error}` : ''}`); }
		const r = await this.transport.request('tools/call', { name: tool, arguments: args ?? {} });
		const parts: string[] = [];
		for (const c of r?.content ?? []) {
			if (c.type === 'text') { parts.push(c.text); }
			else if (c.type === 'resource') { parts.push(c.resource?.text ?? `[resource ${c.resource?.uri}]`); }
			else if (c.type === 'image') { parts.push(`[image ${c.mimeType}]`); }
			else { parts.push(JSON.stringify(c)); }
		}
		if (r?.structuredContent && !parts.length) { parts.push(JSON.stringify(r.structuredContent, null, 2)); }
		return { text: parts.join('\n') || '(no output)', isError: !!r?.isError };
	}

	stop(): void {
		this.transport?.close();
	}
}

export class McpManager implements vscode.Disposable {
	private servers = new Map<string, McpServer>();
	private readonly log = vscode.window.createOutputChannel('Product MCP');
	private loading?: Promise<void>;
	private readonly disposables: vscode.Disposable[] = [];

	constructor() {
		this.disposables.push(
			this.log,
			vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('productAi.mcpServers')) { this.reload(); } }),
			vscode.workspace.onDidSaveTextDocument(d => { if (d.uri.path.endsWith('/.product/mcp.json')) { this.reload(); } }),
			vscode.commands.registerCommand('productAi.mcp.show', () => this.showStatus()),
			vscode.commands.registerCommand('productAi.mcp.reload', () => this.reload()),
		);
	}

	dispose(): void {
		for (const s of this.servers.values()) { s.stop(); }
		this.disposables.forEach(d => d.dispose());
	}

	reload(): Promise<void> {
		for (const s of this.servers.values()) { s.stop(); }
		this.servers.clear();
		this.loading = undefined;
		return this.ensure();
	}

	/** Starts all configured servers (once) and waits for them. */
	ensure(): Promise<void> {
		if (!this.loading) {
			this.loading = (async () => {
				const configs = await readConfigs();
				for (const [name, cfg] of Object.entries(configs)) {
					if (!cfg || (!cfg.command && !cfg.url)) { continue; }
					this.servers.set(name, new McpServer(name, cfg, this.log));
				}
				await Promise.all([...this.servers.values()].map(s => s.start()));
			})();
		}
		return this.loading;
	}

	summary(): { name: string; status: string; tools: number; error: string }[] {
		return [...this.servers.values()].map(s => ({ name: s.name, status: s.status, tools: s.tools.length, error: s.error }));
	}

	get hasServers(): boolean {
		return this.servers.size > 0;
	}

	/** Tool specs exposed to the model. Read-only modes only get tools marked read-only. */
	specs(readOnly: boolean): ToolSpec[] {
		const out: ToolSpec[] = [];
		for (const s of this.servers.values()) {
			if (s.status !== 'ready') { continue; }
			for (const t of s.tools) {
				if (readOnly && !t.annotations?.readOnlyHint) { continue; }
				out.push({
					name: toolName(s.name, t.name),
					description: `[MCP: ${s.name}] ${t.description ?? t.annotations?.title ?? t.name}`.slice(0, 1024),
					parameters: t.inputSchema ?? { type: 'object', properties: {} },
				});
			}
		}
		return out;
	}

	find(name: string): { server: McpServer; tool: McpTool } | undefined {
		for (const s of this.servers.values()) {
			for (const t of s.tools) { if (toolName(s.name, t.name) === name) { return { server: s, tool: t }; } }
		}
		return undefined;
	}

	private async showStatus(): Promise<void> {
		await this.ensure();
		const items: (vscode.QuickPickItem & { act?: string })[] = [...this.servers.values()].map(s => ({
			label: `${s.status === 'ready' ? '$(pass)' : s.status === 'error' ? '$(error)' : '$(circle-outline)'} ${s.name}`,
			description: s.status === 'ready' ? `${s.tools.length} tools` : s.status,
			detail: s.error || s.tools.map(t => t.name).slice(0, 12).join(', '),
		}));
		items.push({ label: '$(edit) Edit .product/mcp.json', act: 'edit' }, { label: '$(refresh) Restart servers', act: 'reload' }, { label: '$(output) Show logs', act: 'log' });
		const pick = await vscode.window.showQuickPick(items, { title: 'Product: MCP servers' });
		if (pick?.act === 'reload') { await this.reload(); }
		if (pick?.act === 'log') { this.log.show(); }
		if (pick?.act === 'edit') {
			const root = workspaceRoot();
			if (!root) { return; }
			const uri = vscode.Uri.joinPath(root, '.product', 'mcp.json');
			if ((await readSnapshot(uri)) === undefined) {
				await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify({
					mcpServers: { example: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], disabled: true } },
				}, null, 2) + '\n'));
			}
			await vscode.window.showTextDocument(uri);
		}
	}
}

export function toolName(server: string, tool: string): string {
	return `mcp_${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

async function readConfigs(): Promise<Record<string, McpServerConfig>> {
	const fromSettings = vscode.workspace.getConfiguration('productAi').get<Record<string, McpServerConfig>>('mcpServers') ?? {};
	let fromWorkspace: Record<string, McpServerConfig> = {};
	const root = workspaceRoot();
	if (root) {
		const text = await readSnapshot(vscode.Uri.joinPath(root, '.product', 'mcp.json'));
		if (text) {
			try { fromWorkspace = JSON.parse(text).mcpServers ?? {}; } catch { vscode.window.showWarningMessage('Product: .product/mcp.json is not valid JSON.'); }
		}
	}
	return { ...fromSettings, ...fromWorkspace };
}
