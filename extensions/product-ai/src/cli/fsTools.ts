/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// File-system tools for the terminal agent (no editor APIs).

import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ToolSpec } from '../providers';

export interface CliToolContext {
	root: string;
	approve: (what: string) => Promise<boolean>;
	signal: AbortSignal;
}

const IGNORE = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.next', '.venv', 'venv', '__pycache__', 'target']);
const MAX_READ_LINES = 800;
const MAX_OUT = 30_000;

export const CLI_TOOLS: ToolSpec[] = [
	{ name: 'list_dir', description: 'List files and folders in a directory (relative to the project root; "." for the root).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
	{ name: 'read_file', description: `Read a text file with line numbers (up to ${MAX_READ_LINES} lines; page with start_line).`, parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, line_count: { type: 'integer' } }, required: ['path'] } },
	{ name: 'find_files', description: 'Find files whose path contains all the given words or matches a simple glob like "*.ts" (max 200).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
	{ name: 'search_text', description: 'Search file contents with a regular expression. Returns path:line:text.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, case_sensitive: { type: 'boolean' } }, required: ['pattern'] } },
	{ name: 'edit_file', description: 'Replace an exact, unique snippet in a file (read it first).', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_string', 'new_string'] } },
	{ name: 'write_file', description: 'Create or overwrite a file.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
	{ name: 'delete_file', description: 'Delete a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
	{ name: 'run_command', description: 'Run a shell command in the project root and return its output. Avoid long-running servers.', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'integer' } }, required: ['command'] } },
];

export const READ_ONLY = new Set(['list_dir', 'read_file', 'find_files', 'search_text']);

function resolve(root: string, p: string): string {
	const abs = path.resolve(root, String(p ?? '.'));
	const rel = path.relative(root, abs);
	if (rel.startsWith('..') || path.isAbsolute(rel)) { throw new Error(`Path is outside the project: ${p}`); }
	return abs;
}

function truncate(s: string, max = MAX_OUT): string {
	return s.length <= max ? s : `${s.slice(0, max / 2)}\n… [${s.length - max} characters omitted] …\n${s.slice(-max / 2)}`;
}

function* walk(root: string, dir = root): Generator<string> {
	let entries: fs.Dirent[] = [];
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const e of entries) {
		if (IGNORE.has(e.name)) { continue; }
		const full = path.join(dir, e.name);
		if (e.isDirectory()) { yield* walk(root, full); } else if (e.isFile()) { yield full; }
	}
}

export function diffStats(a: string, b: string): string {
	const A = a ? a.split('\n') : [], B = b ? b.split('\n') : [];
	const setA = new Map<string, number>();
	for (const l of A) { setA.set(l, (setA.get(l) ?? 0) + 1); }
	let common = 0;
	for (const l of B) { const n = setA.get(l) ?? 0; if (n > 0) { common++; setA.set(l, n - 1); } }
	return `+${B.length - common} -${A.length - common}`;
}

export async function runCliTool(name: string, input: any, ctx: CliToolContext): Promise<{ content: string; isError?: boolean; summary: string }> {
	try {
		switch (name) {
			case 'list_dir': {
				const dir = resolve(ctx.root, input.path || '.');
				const items = fs.readdirSync(dir, { withFileTypes: true }).filter(e => !IGNORE.has(e.name))
					.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
					.slice(0, 500).map(e => e.isDirectory() ? e.name + '/' : e.name);
				return { content: items.join('\n') || '(empty)', summary: input.path || '.' };
			}
			case 'read_file': {
				const file = resolve(ctx.root, input.path);
				if (!fs.existsSync(file)) { return { content: `File not found: ${input.path}`, isError: true, summary: input.path }; }
				const lines = fs.readFileSync(file, 'utf8').split('\n');
				const start = Math.max(1, input.start_line ?? 1);
				const count = Math.min(MAX_READ_LINES, Math.max(1, input.line_count ?? MAX_READ_LINES));
				const slice = lines.slice(start - 1, start - 1 + count);
				let out = slice.map((l, i) => `${String(start + i).padStart(5)}| ${l}`).join('\n');
				const end = start + slice.length - 1;
				if (end < lines.length) { out += `\n… (${lines.length} lines total; continue with start_line=${end + 1})`; }
				return { content: truncate(out), summary: input.path };
			}
			case 'find_files': {
				const q = String(input.query ?? '').toLowerCase();
				const glob = /[*?]/.test(q) ? new RegExp('^' + q.replace(/[.+^$()|[\]\\{}]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*') + '$') : undefined;
				const words = q.split(/\s+/).filter(Boolean);
				const out: string[] = [];
				for (const f of walk(ctx.root)) {
					const rel = path.relative(ctx.root, f).replace(/\\/g, '/');
					const lower = rel.toLowerCase();
					if (glob ? (glob.test(lower) || glob.test(path.basename(lower))) : words.every(w => lower.includes(w))) { out.push(rel); }
					if (out.length >= 200) { break; }
				}
				return { content: out.join('\n') || 'No files found.', summary: `${input.query} → ${out.length}` };
			}
			case 'search_text': {
				const re = new RegExp(input.pattern, input.case_sensitive ? '' : 'i');
				const out: string[] = [];
				for (const f of walk(ctx.root)) {
					if (out.length >= 300 || ctx.signal.aborted) { break; }
					let text: string;
					try { if (fs.statSync(f).size > 1_000_000) { continue; } text = fs.readFileSync(f, 'utf8'); } catch { continue; }
					if (text.includes('\u0000')) { continue; }
					const rel = path.relative(ctx.root, f).replace(/\\/g, '/');
					text.split('\n').forEach((l, i) => { if (out.length < 300 && re.test(l)) { out.push(`${rel}:${i + 1}:${l.slice(0, 300)}`); } });
				}
				return { content: out.join('\n') || 'No matches.', summary: `"${input.pattern}" → ${out.length}` };
			}
			case 'edit_file': {
				const file = resolve(ctx.root, input.path);
				if (!fs.existsSync(file)) { return { content: `File not found: ${input.path}`, isError: true, summary: input.path }; }
				const before = fs.readFileSync(file, 'utf8');
				const crlf = before.includes('\r\n');
				const norm = (s: string) => crlf ? String(s ?? '').replace(/\r?\n/g, '\r\n') : String(s ?? '').replace(/\r\n/g, '\n');
				const oldS = norm(input.old_string), newS = norm(input.new_string);
				const count = oldS ? before.split(oldS).length - 1 : 0;
				if (!count) { return { content: `old_string not found in ${input.path}. Re-read the file.`, isError: true, summary: `${input.path}: no match` }; }
				if (count > 1 && !input.replace_all) { return { content: `old_string matches ${count} places; add context or set replace_all.`, isError: true, summary: `${input.path}: ambiguous` }; }
				const after = input.replace_all ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
				fs.writeFileSync(file, after);
				return { content: `Edited ${input.path}.`, summary: `${input.path} ${diffStats(before, after)}` };
			}
			case 'write_file': {
				const file = resolve(ctx.root, input.path);
				const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, String(input.content ?? ''));
				return { content: `Wrote ${input.path}.`, summary: `${input.path} ${diffStats(before, String(input.content ?? ''))}` };
			}
			case 'delete_file': {
				const file = resolve(ctx.root, input.path);
				if (!(await ctx.approve(`delete ${input.path}`))) { return { content: 'The user declined.', isError: true, summary: 'skipped' }; }
				fs.rmSync(file);
				return { content: `Deleted ${input.path}.`, summary: `${input.path} deleted` };
			}
			case 'run_command': {
				if (!(await ctx.approve(`run: ${input.command}`))) { return { content: 'The user declined to run this command.', isError: true, summary: 'skipped' }; }
				const timeout = Math.min(600, Math.max(5, input.timeout_seconds ?? 120)) * 1000;
				const r = await shell(String(input.command), ctx.root, timeout, ctx.signal);
				return { content: truncate(`$ ${input.command}\n${(r.out || '(no output)').trim()}\n[exit code ${r.code}${r.timedOut ? ', timed out' : ''}]`, 12_000), isError: r.code !== 0, summary: `${input.command} → exit ${r.code}` };
			}
			default: return { content: `Unknown tool ${name}`, isError: true, summary: name };
		}
	} catch (e: any) {
		return { content: `Error: ${e?.message ?? e}`, isError: true, summary: String(e?.message ?? e) };
	}
}

export function shell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, inherit = false): Promise<{ code: number; out: string; timedOut: boolean }> {
	return new Promise(res => {
		const p = cp.spawn(command, { cwd, shell: true, windowsHide: true, stdio: inherit ? 'inherit' : 'pipe', env: { ...process.env, FORCE_COLOR: inherit ? process.env.FORCE_COLOR : '0' } });
		let out = '', timedOut = false;
		p.stdout?.on('data', d => { if (out.length < 200_000) { out += d; } });
		p.stderr?.on('data', d => { if (out.length < 200_000) { out += d; } });
		const kill = () => { try { process.platform === 'win32' && p.pid ? cp.exec(`taskkill /pid ${p.pid} /T /F`) : p.kill('SIGTERM'); } catch { /* ignore */ } };
		const t = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
		signal?.addEventListener('abort', kill, { once: true });
		p.on('error', e => { out += e.message; });
		p.on('close', code => { clearTimeout(t); res({ code: code ?? 1, out, timedOut }); });
	});
}
