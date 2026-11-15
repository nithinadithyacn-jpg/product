/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ToolSpec } from './providers';
import { ChangeTracker, lineDiffStats, readSnapshot, writeText } from './changes';
import type { CodebaseIndex } from './codebaseIndex';
import type { McpManager } from './mcp';
import type { ProductBrowser } from './browser';

export interface ToolContext {
	tracker: ChangeTracker;
	signal: AbortSignal;
	/** Ask the user to approve a shell command. Resolves true to run it. */
	approveCommand: (command: string) => Promise<boolean>;
	/** Show clarifying questions and wait for the answers. */
	askQuestions: (questions: Question[]) => Promise<string>;
	/** Called when a plan file has been written. */
	onPlan: (uri: vscode.Uri, title: string) => void;
	/** Ask the user to approve an MCP tool call. */
	approveMcp: (label: string, args: string) => Promise<boolean>;
	index?: CodebaseIndex;
	mcp?: McpManager;
	browser?: ProductBrowser;
	/** Folder the agent works in (a git worktree for isolated agents). Defaults to the workspace root. */
	root?: vscode.Uri;
}

export interface Question {
	question: string;
	options: string[];
	allow_multiple?: boolean;
}

export interface ToolOutput {
	content: string;
	isError?: boolean;
	/** Short line for the UI card, e.g. "src/app.ts +3 −1" */
	summary?: string;
	fileChanged?: boolean;
}

const MAX_READ_LINES = 800;
const MAX_OUTPUT_CHARS = 30_000;
export const DEFAULT_EXCLUDES_GLOB = '**/{node_modules,.git,out,dist,build,.next,.venv,venv,__pycache__,target}/**';

const READ_ONLY_TOOLS = ['list_dir', 'read_file', 'find_files', 'search_text', 'search_codebase'];

export const TOOL_SPECS: ToolSpec[] = [
	{
		name: 'list_dir',
		description: 'List the files and folders in a workspace directory. Use "." for the workspace root.',
		parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative directory path' } }, required: ['path'] },
	},
	{
		name: 'read_file',
		description: `Read a text file. Returns numbered lines. Reads up to ${MAX_READ_LINES} lines; use start_line to page through large files.`,
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'Workspace-relative file path' },
				start_line: { type: 'integer', description: '1-based line to start from (default 1)' },
				line_count: { type: 'integer', description: `Number of lines (default and max ${MAX_READ_LINES})` },
			},
			required: ['path'],
		},
	},
	{
		name: 'find_files',
		description: 'Find files by glob pattern, e.g. "**/*.tsx" or "src/**/config*". Returns up to 200 paths.',
		parameters: { type: 'object', properties: { glob: { type: 'string' } }, required: ['glob'] },
	},
	{
		name: 'search_text',
		description: 'Search file contents in the workspace with a regular expression (ripgrep syntax). Returns matching lines with paths and line numbers.',
		parameters: {
			type: 'object',
			properties: {
				pattern: { type: 'string', description: 'Regular expression' },
				glob: { type: 'string', description: 'Optional glob to limit which files are searched, e.g. "*.ts"' },
				case_sensitive: { type: 'boolean' },
			},
			required: ['pattern'],
		},
	},
	{
		name: 'search_codebase',
		description: 'Find code relevant to a description (feature, concept, behaviour or symbol names) across the whole workspace using the local codebase index. Use it first when you do not know where something lives; use search_text for exact strings or regexes.',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'What you are looking for, e.g. "where auth tokens are refreshed" or "parseConfig yaml loader"' },
				limit: { type: 'integer', description: 'Max results (default 8, max 20)' },
			},
			required: ['query'],
		},
	},
	{
		name: 'edit_file',
		description: 'Edit an existing file by replacing an exact snippet. old_string must match the file exactly (including whitespace) and be unique unless replace_all is true. Read the file first. Prefer several small edits over rewriting whole files.',
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string' },
				old_string: { type: 'string', description: 'Exact text to replace' },
				new_string: { type: 'string', description: 'Replacement text' },
				replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
			},
			required: ['path', 'old_string', 'new_string'],
		},
	},
	{
		name: 'write_file',
		description: 'Create a new file, or completely overwrite an existing one. Parent folders are created automatically.',
		parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
	},
	{
		name: 'delete_file',
		description: 'Delete a file from the workspace.',
		parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
	},
	{
		name: 'run_command',
		description: 'Run a shell command in the workspace root (e.g. build, test, lint, git status) and return its output. The user may be asked to approve it. Do not start long-running servers or watchers.',
		parameters: {
			type: 'object',
			properties: {
				command: { type: 'string' },
				timeout_seconds: { type: 'integer', description: 'Default 120, max 600' },
			},
			required: ['command'],
		},
	},
];

const ASK_QUESTIONS_SPEC: ToolSpec = {
	name: 'ask_questions',
	description: 'Ask the user 1-4 short multiple-choice clarifying questions and wait for the answers. Use only when a decision genuinely changes what you build; otherwise make a sensible choice.',
	parameters: {
		type: 'object',
		properties: {
			questions: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						question: { type: 'string' },
						options: { type: 'array', items: { type: 'string' }, description: '2-5 concise options' },
						allow_multiple: { type: 'boolean' },
					},
					required: ['question', 'options'],
				},
			},
		},
		required: ['questions'],
	},
};

const WRITE_PLAN_SPEC: ToolSpec = {
	name: 'write_plan',
	description: 'Save the implementation plan as Markdown in .product/plans/. Include a short overview, the approach, and a "## Tasks" section with "- [ ] task" checklist items, each a concrete change naming the files involved.',
	parameters: {
		type: 'object',
		properties: {
			title: { type: 'string', description: 'Short plan title, e.g. "Mission control view"' },
			content: { type: 'string', description: 'Full Markdown content of the plan' },
		},
		required: ['title', 'content'],
	},
};

const OPEN_BROWSER_SPEC: ToolSpec = {
	name: 'open_browser',
	description: 'Open a URL (e.g. http://localhost:3000) in Product Browser beside the editor so the user can see the running app. For localhost pages, console errors become readable with read_browser_console.',
	parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
};

const BROWSER_CONSOLE_SPEC: ToolSpec = {
	name: 'read_browser_console',
	description: 'Read recent console errors and warnings (including uncaught exceptions) from the page open in Product Browser. Use after opening or reloading the app to check it runs cleanly.',
	parameters: { type: 'object', properties: { limit: { type: 'integer', description: 'Max entries (default 30)' } } },
};

export type Mode = 'agent' | 'plan' | 'ask';

export function toolSpecsFor(mode: Mode, mcp?: McpManager): ToolSpec[] {
	const readOnly = TOOL_SPECS.filter(t => READ_ONLY_TOOLS.includes(t.name));
	const external = mcp?.specs(mode !== 'agent') ?? [];
	switch (mode) {
		case 'agent': return [...TOOL_SPECS, ASK_QUESTIONS_SPEC, OPEN_BROWSER_SPEC, BROWSER_CONSOLE_SPEC, ...external];
		case 'plan': return [...readOnly, ASK_QUESTIONS_SPEC, WRITE_PLAN_SPEC, ...external];
		case 'ask': return [...readOnly, ...external];
	}
}

export function workspaceRoot(): vscode.Uri | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri;
}

export function resolvePath(p: string, rootOverride?: vscode.Uri): vscode.Uri {
	const root = rootOverride ?? workspaceRoot();
	if (!root) { throw new Error('No folder is open. Open a folder (File > Open Folder) to let the agent work on files.'); }
	const cleaned = String(p ?? '').replace(/\\/g, '/').replace(/^\.\/?/, '');
	const uri = path.isAbsolute(cleaned) && root.scheme === 'file'
		? vscode.Uri.file(cleaned)
		: vscode.Uri.joinPath(root, cleaned);
	const rel = path.posix.relative(root.path, uri.path);
	if (rel.startsWith('..') || path.posix.isAbsolute(rel)) {
		throw new Error(`Path is outside the workspace: ${p}`);
	}
	return uri;
}

/** Workspace-relative (or worktree-relative) path for display and tool output. */
export function relPath(uri: vscode.Uri, root?: vscode.Uri): string {
	if (root) { return path.posix.relative(root.path, uri.path) || '.'; }
	return vscode.workspace.asRelativePath(uri);
}

export async function runTool(name: string, input: any, ctx: ToolContext): Promise<ToolOutput> {
	try {
		switch (name) {
			case 'list_dir': return await listDir(input, ctx);
			case 'read_file': return await readFile(input, ctx);
			case 'find_files': return await findFiles(input, ctx);
			case 'search_text': return await searchText(input, ctx);
			case 'edit_file': return await editFile(input, ctx);
			case 'write_file': return await writeFile(input, ctx);
			case 'delete_file': return await deleteFile(input, ctx);
			case 'run_command': return await runCommand(input, ctx);
			case 'ask_questions': return await askQuestions(input, ctx);
			case 'write_plan': return await writePlan(input, ctx);
			case 'open_browser': return await openBrowser(input);
			case 'read_browser_console': {
				const logs = ctx.browser?.recentConsole(Math.min(200, input?.limit ?? 30)) ?? [];
				if (!logs.length) { return { content: ctx.browser?.currentUrl ? 'No console errors or warnings captured.' : 'Product Browser is not open. Use open_browser first.', summary: '0 entries' }; }
				return { content: truncate(logs.map(l => `[${l.level}] ${new Date(l.at).toLocaleTimeString()} ${l.text}`).join('\n')), summary: `${logs.length} entries` };
			}
			case 'search_codebase': return await searchCodebase(input, ctx);
			default:
				if (name.startsWith('mcp_') && ctx.mcp) { return await callMcp(name, input, ctx); }
				return { content: `Unknown tool: ${name}`, isError: true };
		}
	} catch (e: any) {
		return { content: `Error: ${e?.message ?? String(e)}`, isError: true, summary: e?.message };
	}
}

// ---------------------------------------------------------------------------

async function listDir(input: { path: string }, ctx: ToolContext): Promise<ToolOutput> {
	const uri = resolvePath(input.path || '.', ctx.root);
	const entries = await vscode.workspace.fs.readDirectory(uri);
	entries.sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
	const lines = entries.slice(0, 500).map(([n, t]) => t & vscode.FileType.Directory ? `${n}/` : n);
	if (entries.length > 500) { lines.push(`… ${entries.length - 500} more`); }
	return { content: lines.join('\n') || '(empty)', summary: relPath(uri, ctx.root) };
}

async function readFile(input: { path: string; start_line?: number; line_count?: number }, ctx: ToolContext): Promise<ToolOutput> {
	const uri = resolvePath(input.path, ctx.root);
	const text = await readSnapshot(uri);
	if (text === undefined) { return { content: `File not found: ${input.path}`, isError: true, summary: input.path }; }
	const lines = text.split('\n');
	const start = Math.max(1, input.start_line ?? 1);
	const count = Math.min(MAX_READ_LINES, Math.max(1, input.line_count ?? MAX_READ_LINES));
	const slice = lines.slice(start - 1, start - 1 + count);
	const width = String(start + slice.length).length;
	let out = slice.map((l, i) => `${String(start + i).padStart(width)}| ${l}`).join('\n');
	const end = start + slice.length - 1;
	if (end < lines.length) { out += `\n… (${lines.length} lines total; continue with start_line=${end + 1})`; }
	return { content: truncate(out), summary: `${relPath(uri, ctx.root)} L${start}-${end}` };
}

async function findFiles(input: { glob: string }, ctx: ToolContext): Promise<ToolOutput> {
	const pattern = ctx.root ? new vscode.RelativePattern(ctx.root, input.glob) : input.glob;
	const files = await vscode.workspace.findFiles(pattern, DEFAULT_EXCLUDES_GLOB, 200);
	const rels = files.map(f => relPath(f, ctx.root)).sort();
	return { content: rels.join('\n') || 'No files found.', summary: `${input.glob} → ${rels.length}` };
}

function findRipgrep(): string | undefined {
	const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
	for (const nm of ['node_modules', 'node_modules.asar.unpacked']) {
		const p = path.join(vscode.env.appRoot, nm, '@vscode', 'ripgrep', 'bin', exe);
		if (fs.existsSync(p)) { return p; }
	}
	return undefined;
}

async function searchText(input: { pattern: string; glob?: string; case_sensitive?: boolean }, ctx: ToolContext): Promise<ToolOutput> {
	const root = ctx.root ?? workspaceRoot();
	if (!root) { throw new Error('No folder is open.'); }
	const rg = findRipgrep();
	if (rg && root.scheme === 'file') {
		const args = ['--line-number', '--no-heading', '--color', 'never', '--max-columns', '300', '--max-count', '50', '-g', '!node_modules', '-g', '!.git'];
		if (!input.case_sensitive) { args.push('-i'); }
		if (input.glob) { args.push('-g', input.glob); }
		args.push('-e', input.pattern, '.');
		const { stdout, code, stderr } = await exec(rg, args, root.fsPath, 30_000, ctx.signal, false);
		if (code === 1) { return { content: 'No matches.', summary: `"${input.pattern}" → 0` }; }
		if (code !== 0 && !stdout) { return { content: `ripgrep error: ${stderr}`, isError: true }; }
		const lines = stdout.split('\n').filter(Boolean).map(l => l.replace(/^\.[\\/]/, ''));
		const shown = lines.slice(0, 300);
		return {
			content: truncate(shown.join('\n') + (lines.length > shown.length ? `\n… ${lines.length - shown.length} more matches` : '')),
			summary: `"${input.pattern}" → ${lines.length}`,
		};
	}
	// Fallback without ripgrep
	const re = new RegExp(input.pattern, input.case_sensitive ? '' : 'i');
	const g = input.glob ? `**/${input.glob}` : '**/*';
	const files = await vscode.workspace.findFiles(ctx.root ? new vscode.RelativePattern(ctx.root, g) : g, DEFAULT_EXCLUDES_GLOB, 3000);
	const out: string[] = [];
	for (const f of files) {
		if (out.length >= 300 || ctx.signal.aborted) { break; }
		const text = await readSnapshot(f);
		if (!text || text.includes('\u0000')) { continue; }
		text.split('\n').forEach((l, i) => { if (out.length < 300 && re.test(l)) { out.push(`${relPath(f, ctx.root)}:${i + 1}:${l.slice(0, 300)}`); } });
	}
	return { content: out.join('\n') || 'No matches.', summary: `"${input.pattern}" → ${out.length}` };
}

async function editFile(input: { path: string; old_string: string; new_string: string; replace_all?: boolean }, ctx: ToolContext): Promise<ToolOutput> {
	const uri = resolvePath(input.path, ctx.root);
	const before = await readSnapshot(uri);
	if (before === undefined) { return { content: `File not found: ${input.path}. Use write_file to create it.`, isError: true }; }
	const oldStr = normalizeEol(input.old_string ?? '', before);
	const newStr = normalizeEol(input.new_string ?? '', before);
	if (!oldStr) { return { content: 'old_string is empty. Use write_file to create or overwrite a file.', isError: true }; }
	const count = before.split(oldStr).length - 1;
	if (count === 0) { return { content: `old_string was not found in ${input.path}. Re-read the file and copy the exact text.`, isError: true, summary: `${input.path}: no match` }; }
	if (count > 1 && !input.replace_all) { return { content: `old_string matches ${count} places in ${input.path}. Add more surrounding lines to make it unique, or set replace_all.`, isError: true }; }
	const after = input.replace_all ? before.split(oldStr).join(newStr) : before.replace(oldStr, () => newStr);
	await ctx.tracker.recordBefore(uri, !ctx.root);
	await writeText(uri, after);
	ctx.tracker.notifyChanged();
	const { added, removed } = lineDiffStats(before, after);
	return { content: `Edited ${input.path} (+${added} −${removed}).`, summary: `${relPath(uri, ctx.root)} +${added} −${removed}`, fileChanged: true };
}

async function writeFile(input: { path: string; content: string }, ctx: ToolContext): Promise<ToolOutput> {
	const uri = resolvePath(input.path, ctx.root);
	const before = await readSnapshot(uri);
	await ctx.tracker.recordBefore(uri, !ctx.root);
	await writeText(uri, input.content ?? '');
	ctx.tracker.notifyChanged();
	const { added, removed } = lineDiffStats(before ?? '', input.content ?? '');
	return {
		content: `${before === undefined ? 'Created' : 'Overwrote'} ${input.path} (+${added} −${removed}).`,
		summary: `${relPath(uri, ctx.root)} ${before === undefined ? '(new)' : ''} +${added} −${removed}`,
		fileChanged: true,
	};
}

async function deleteFile(input: { path: string }, ctx: ToolContext): Promise<ToolOutput> {
	const uri = resolvePath(input.path, ctx.root);
	if (await readSnapshot(uri) === undefined) { return { content: `File not found: ${input.path}`, isError: true }; }
	await ctx.tracker.recordBefore(uri, !ctx.root);
	await vscode.workspace.fs.delete(uri, { useTrash: false });
	ctx.tracker.notifyChanged();
	return { content: `Deleted ${input.path}.`, summary: `${relPath(uri, ctx.root)} (deleted)`, fileChanged: true };
}

async function runCommand(input: { command: string; timeout_seconds?: number }, ctx: ToolContext): Promise<ToolOutput> {
	const root = ctx.root ?? workspaceRoot();
	if (!root || root.scheme !== 'file') { throw new Error('Commands need a local folder to be open.'); }
	if (!(await ctx.approveCommand(input.command))) {
		return { content: 'The user declined to run this command.', isError: true, summary: 'skipped' };
	}
	const timeout = Math.min(600, Math.max(5, input.timeout_seconds ?? 120)) * 1000;
	const { stdout, stderr, code, timedOut } = await exec(input.command, [], root.fsPath, timeout, ctx.signal, true);
	let out = '';
	if (stdout) { out += stdout; }
	if (stderr) { out += (out ? '\n' : '') + stderr; }
	out = truncate(out.trim() || '(no output)', 12_000);
	const status = timedOut ? `timed out after ${timeout / 1000}s` : `exit code ${code}`;
	return { content: `$ ${input.command}\n${out}\n[${status}]`, isError: code !== 0, summary: `${input.command} → ${status}` };
}

async function askQuestions(input: { questions: Question[] }, ctx: ToolContext): Promise<ToolOutput> {
	const qs = (input.questions ?? []).filter(q => q && q.question).slice(0, 4).map(q => ({
		question: String(q.question),
		options: (q.options ?? []).map(String).slice(0, 6),
		allow_multiple: !!q.allow_multiple,
	}));
	if (!qs.length) { return { content: 'No questions given.', isError: true }; }
	const answers = await ctx.askQuestions(qs);
	return { content: answers, summary: `${qs.length} question${qs.length === 1 ? '' : 's'}` };
}

function slugify(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'plan';
}

async function writePlan(input: { title: string; content: string }, ctx: ToolContext): Promise<ToolOutput> {
	const title = String(input.title || 'Plan');
	const rel = `.product/plans/${slugify(title)}.md`;
	const uri = resolvePath(rel, ctx.root);
	let content = String(input.content ?? '');
	if (!/^#\s/m.test(content.split('\n')[0] ?? '')) { content = `# ${title}\n\n${content}`; }
	await ctx.tracker.recordBefore(uri, !ctx.root);
	await writeText(uri, content);
	ctx.tracker.notifyChanged();
	ctx.onPlan(uri, title);
	return { content: `Plan saved to ${rel}. Tell the user it is ready to review and that they can press Build to implement it.`, summary: rel, fileChanged: true };
}

async function searchCodebase(input: { query: string; limit?: number }, ctx: ToolContext): Promise<ToolOutput> {
	if (!ctx.index) { return { content: 'The codebase index is not available. Use search_text instead.', isError: true }; }
	const limit = Math.min(20, Math.max(1, input.limit ?? 8));
	const hits = await ctx.index.search(String(input.query ?? ''), limit);
	if (!hits.length) { return { content: 'No relevant code found. Try other words, or search_text for exact strings.', summary: `"${input.query}" → 0` }; }
	const out = hits.map(h => {
		const lines = h.text.split('\n');
		const shown = lines.slice(0, 30).map((l, i) => `${String(h.start + i).padStart(5)}| ${l}`).join('\n');
		return `${h.path}:${h.start}-${h.end}\n${shown}${lines.length > 30 ? `\n  … (${lines.length - 30} more lines; read_file for the rest)` : ''}`;
	}).join('\n\n');
	return { content: truncate(out), summary: `"${input.query}" → ${hits.length}` };
}

async function callMcp(name: string, input: any, ctx: ToolContext): Promise<ToolOutput> {
	const found = ctx.mcp!.find(name);
	if (!found) { return { content: `MCP tool ${name} is not available.`, isError: true }; }
	const label = `${found.server.name} › ${found.tool.annotations?.title ?? found.tool.name}`;
	const autoApprove = vscode.workspace.getConfiguration('productAi').get<boolean>('mcp.autoApprove', false) || !!found.tool.annotations?.readOnlyHint;
	if (!autoApprove && !(await ctx.approveMcp(label, JSON.stringify(input ?? {}, null, 2)))) {
		return { content: 'The user declined this tool call.', isError: true, summary: 'skipped' };
	}
	const r = await found.server.call(found.tool.name, input);
	return { content: truncate(r.text), isError: r.isError, summary: label };
}

async function openBrowser(input: { url: string }): Promise<ToolOutput> {
	let url = String(input.url ?? '').trim();
	if (!/^https?:\/\//i.test(url)) { url = `http://${url}`; }
	await vscode.commands.executeCommand('productAi.openBrowser', url);
	return { content: `Opened ${url} in Product Browser.`, summary: url };
}

// ---------------------------------------------------------------------------

function exec(cmd: string, args: string[], cwd: string, timeoutMs: number, signal: AbortSignal, shell: boolean)
	: Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
	return new Promise(resolve => {
		const child = cp.spawn(cmd, args, { cwd, shell, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
		let stdout = '', stderr = '', timedOut = false, done = false;
		const cap = (s: string, add: string) => s.length > 200_000 ? s : s + add;
		child.stdout?.on('data', d => stdout = cap(stdout, d.toString()));
		child.stderr?.on('data', d => stderr = cap(stderr, d.toString()));
		const kill = () => { try { process.platform === 'win32' && child.pid ? cp.exec(`taskkill /pid ${child.pid} /T /F`) : child.kill('SIGTERM'); } catch { /* ignore */ } };
		const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
		const onAbort = () => kill();
		signal.addEventListener('abort', onAbort, { once: true });
		const finish = (code: number) => {
			if (done) { return; }
			done = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			resolve({ stdout, stderr, code, timedOut });
		};
		child.on('error', e => { stderr += String(e.message); finish(127); });
		child.on('close', code => finish(code ?? 1));
	});
}

function truncate(s: string, max = MAX_OUTPUT_CHARS): string {
	if (s.length <= max) { return s; }
	const half = Math.floor(max / 2);
	return `${s.slice(0, half)}\n… [${s.length - max} characters omitted] …\n${s.slice(-half)}`;
}

function normalizeEol(s: string, fileText: string): string {
	return fileText.includes('\r\n') ? s.replace(/\r?\n/g, '\r\n') : s.replace(/\r\n/g, '\n');
}
