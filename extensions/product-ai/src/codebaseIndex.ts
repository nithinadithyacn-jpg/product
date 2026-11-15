/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Local codebase index: files are split into symbol-aligned chunks and ranked with BM25 over
// code-aware tokens (camelCase / snake_case split, path terms boosted). Runs fully offline and
// updates incrementally as files change.

import * as vscode from 'vscode';
import { DEFAULT_EXCLUDES_GLOB } from './tools';

const MAX_FILES = 12_000;
const MAX_FILE_BYTES = 400_000;
const CHUNK_MAX = 60;
const CHUNK_MIN = 12;
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|rb|php|scala|lua|dart|vue|svelte|astro|html|css|scss|less|sql|sh|bash|ps1|md|mdx|json|yaml|yml|toml|ini|gradle|proto|graphql|gql|ex|exs|erl|hs|ml|clj|r|jl|zig|nim|sol|tf|prisma)$/i;
const SYMBOL_LINE = /^\s*(export\s+)?(default\s+)?(async\s+)?(pub(\(\w+\))?\s+)?(static\s+)?(function|class|interface|type|enum|struct|impl|trait|def|fn|func|module|namespace|object|record|const\s+\w+\s*=\s*(async\s*)?\(|public|private|protected)\b/;

interface Chunk {
	path: string;      // workspace-relative
	start: number;     // 1-based
	end: number;
	text: string;
	len: number;       // token count
	alive: boolean;
}

export interface SearchHit { path: string; start: number; end: number; score: number; text: string }

/** Very light English stemming so "tokens"/"token" and "refreshed"/"refresh" match. */
export function stem(w: string): string {
	if (w.length <= 4) { return w; }
	if (w.endsWith('ies')) { return w.slice(0, -3) + 'y'; }
	if (/(ss|us|is)$/.test(w)) { return w; }
	if (/(ches|shes|sses|xes|zes)$/.test(w)) { return w.slice(0, -2); }
	if (w.endsWith('ing') && w.length > 5) { return w.slice(0, -3); }
	if (w.endsWith('ed') && w.length > 5) { return w.slice(0, -2); }
	if (w.endsWith('s')) { return w.slice(0, -1); }
	return w;
}

const STOP = new Set(['the', 'and', 'for', 'are', 'is', 'in', 'of', 'to', 'a', 'an', 'where', 'what', 'how', 'which', 'with', 'this', 'that', 'it', 'be', 'do', 'does', 'on', 'or', 'by', 'from', 'as', 'at']);

export function tokenize(s: string, query = false): string[] {
	const out: string[] = [];
	const push = (t: string) => { if (t.length >= 2 && !(query && STOP.has(t))) { out.push(stem(t)); } };
	for (const raw of s.match(/[A-Za-z_][A-Za-z0-9_]*|\d+/g) ?? []) {
		push(raw.toLowerCase());
		const parts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_]+/);
		if (parts.length > 1) { for (const p of parts) { push(p.toLowerCase()); } }
	}
	return out;
}

export function chunkText(path: string, text: string): Omit<Chunk, 'len' | 'alive'>[] {
	const lines = text.split('\n');
	const chunks: Omit<Chunk, 'len' | 'alive'>[] = [];
	let start = 0;
	for (let i = 0; i <= lines.length; i++) {
		const size = i - start;
		const atSymbol = i < lines.length && SYMBOL_LINE.test(lines[i]) && size >= CHUNK_MIN;
		if (i === lines.length || size >= CHUNK_MAX || atSymbol) {
			if (size > 0) {
				const body = lines.slice(start, i).join('\n');
				if (body.trim()) { chunks.push({ path, start: start + 1, end: i, text: body }); }
			}
			start = i;
		}
	}
	return chunks;
}

export class Bm25 {
	chunks: Chunk[] = [];
	private postings = new Map<string, Map<number, number>>();
	private byPath = new Map<string, number[]>();
	private totalLen = 0;
	private alive = 0;

	addFile(path: string, text: string): void {
		this.removeFile(path);
		const ids: number[] = [];
		const pathTokens = tokenize(path);
		for (const c of chunkText(path, text)) {
			const toks = tokenize(c.text).concat(pathTokens, pathTokens);
			const id = this.chunks.length;
			this.chunks.push({ ...c, len: toks.length, alive: true });
			const tf = new Map<string, number>();
			for (const t of toks) { tf.set(t, (tf.get(t) ?? 0) + 1); }
			for (const [t, n] of tf) {
				let p = this.postings.get(t);
				if (!p) { p = new Map(); this.postings.set(t, p); }
				p.set(id, n);
			}
			this.totalLen += toks.length;
			this.alive++;
			ids.push(id);
		}
		this.byPath.set(path, ids);
	}

	removeFile(path: string): void {
		for (const id of this.byPath.get(path) ?? []) {
			const c = this.chunks[id];
			if (!c.alive) { continue; }
			c.alive = false;
			this.totalLen -= c.len;
			this.alive--;
		}
		this.byPath.delete(path);
	}

	get fileCount(): number { return this.byPath.size; }

	search(query: string, limit = 10): SearchHit[] {
		const terms = [...new Set(tokenize(query, true))];
		if (!terms.length || !this.alive) { return []; }
		const avg = this.totalLen / Math.max(1, this.alive);
		const scores = new Map<number, number>();
		const k1 = 1.2, b = 0.75;
		for (const t of terms) {
			const p = this.postings.get(t);
			if (!p) { continue; }
			let df = 0;
			for (const id of p.keys()) { if (this.chunks[id].alive) { df++; } }
			if (!df) { continue; }
			const idf = Math.log(1 + (this.alive - df + 0.5) / (df + 0.5));
			for (const [id, tf] of p) {
				const c = this.chunks[id];
				if (!c.alive) { continue; }
				const s = idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * c.len / avg));
				scores.set(id, (scores.get(id) ?? 0) + s);
			}
		}
		// Prefer chunks matching more distinct query terms.
		const ranked = [...scores.entries()].map(([id, s]) => {
			const c = this.chunks[id];
			const have = new Set(tokenize(c.text + ' ' + c.path));
			const covered = terms.filter(t => have.has(t)).length / terms.length;
			return { id, score: s * (0.5 + covered) };
		}).sort((a, b2) => b2.score - a.score);
		const out: SearchHit[] = [];
		const perFile = new Map<string, number>();
		for (const r of ranked) {
			const c = this.chunks[r.id];
			const n = perFile.get(c.path) ?? 0;
			if (n >= 3) { continue; }
			perFile.set(c.path, n + 1);
			out.push({ path: c.path, start: c.start, end: c.end, score: r.score, text: c.text });
			if (out.length >= limit) { break; }
		}
		return out;
	}

	compactIfNeeded(): void {
		if (this.chunks.length < 1000 || this.alive > this.chunks.length * 0.6) { return; }
		const files = new Map<string, string[]>();
		for (const c of this.chunks) { if (c.alive) { (files.get(c.path) ?? files.set(c.path, []).get(c.path)!).push(c.text); } }
		this.chunks = []; this.postings.clear(); this.byPath.clear(); this.totalLen = 0; this.alive = 0;
		for (const [p, parts] of files) { this.addFile(p, parts.join('\n')); }
	}
}

export class CodebaseIndex implements vscode.Disposable {
	private readonly bm25 = new Bm25();
	private building?: Promise<void>;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly status: vscode.StatusBarItem;

	constructor() {
		this.status = vscode.window.createStatusBarItem('productAi.index', vscode.StatusBarAlignment.Right, 99);
		this.status.name = 'Product Index';
		this.status.command = 'productAi.index.rebuild';
		const watcher = vscode.workspace.createFileSystemWatcher('**/*');
		this.disposables.push(
			this.status, watcher,
			watcher.onDidChange(u => this.update(u)),
			watcher.onDidCreate(u => this.update(u)),
			watcher.onDidDelete(u => { this.bm25.removeFile(vscode.workspace.asRelativePath(u)); }),
			vscode.commands.registerCommand('productAi.index.rebuild', () => { this.building = undefined; return this.ensure(); }),
		);
	}

	dispose(): void { this.disposables.forEach(d => d.dispose()); }

	ensure(): Promise<void> {
		if (!this.building) { this.building = this.build(); }
		return this.building;
	}

	private async build(): Promise<void> {
		if (!vscode.workspace.workspaceFolders?.length) { return; }
		this.status.text = '$(sync~spin) Indexing';
		this.status.show();
		const started = Date.now();
		const files = await vscode.workspace.findFiles('**/*', DEFAULT_EXCLUDES_GLOB, MAX_FILES);
		let n = 0;
		for (const uri of files) {
			if (!TEXT_EXT.test(uri.path)) { continue; }
			await this.indexFile(uri);
			if (++n % 200 === 0) { await new Promise(r => setTimeout(r, 0)); }
		}
		this.status.text = `$(database) ${this.bm25.fileCount}`;
		this.status.tooltip = `Product codebase index: ${this.bm25.fileCount} files, built in ${((Date.now() - started) / 1000).toFixed(1)}s. Click to rebuild.`;
	}

	private async indexFile(uri: vscode.Uri): Promise<void> {
		try {
			const stat = await vscode.workspace.fs.stat(uri);
			if (stat.size > MAX_FILE_BYTES) { return; }
			const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
			if (text.includes('\u0000')) { return; }
			this.bm25.addFile(vscode.workspace.asRelativePath(uri), text);
		} catch { /* unreadable */ }
	}

	private async update(uri: vscode.Uri): Promise<void> {
		if (!this.building || !TEXT_EXT.test(uri.path) || /[\\/](node_modules|\.git|out|dist|build)[\\/]/.test(uri.path)) { return; }
		await this.indexFile(uri);
		this.bm25.compactIfNeeded();
	}

	async search(query: string, limit: number): Promise<SearchHit[]> {
		await this.ensure();
		return this.bm25.search(query, limit);
	}
}
