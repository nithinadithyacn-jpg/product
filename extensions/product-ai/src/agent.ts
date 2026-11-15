/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as os from 'os';
import { ChatMessage, ImageInput, ModelInfo, streamChat, ToolResult } from './providers';
import { ChangeTracker, readSnapshot } from './changes';
import { Mode, Question, resolvePath, runTool, toolSpecsFor, workspaceRoot } from './tools';
import { Config } from './config';
import type { CodebaseIndex } from './codebaseIndex';
import type { McpManager } from './mcp';
import type { ProductBrowser } from './browser';

export interface AgentServices {
	index?: CodebaseIndex;
	mcp?: McpManager;
	browser?: ProductBrowser;
	/** Working folder override (git worktree). */
	root?: vscode.Uri;
}

export interface AgentUI {
	assistantStart(): void;
	text(delta: string): void;
	toolStart(id: string, name: string, input: any): void;
	toolEnd(id: string, name: string, input: any, ok: boolean, summary: string | undefined, fileUri: vscode.Uri | undefined): void | Promise<void>;
	approveCommand(id: string, command: string, label?: string): Promise<boolean>;
	askQuestions(id: string, questions: Question[]): Promise<string>;
	planReady(uri: vscode.Uri, title: string): void;
}

export interface TurnRecord {
	id: string;
	text: string;
	historyIndex: number;
}

export interface AgentState {
	history: ChatMessage[];
	turns: TurnRecord[];
}

const FILE_TOOLS = new Set(['edit_file', 'write_file', 'delete_file', 'write_plan']);

export class Agent {
	private history: ChatMessage[] = [];
	private turns: TurnRecord[] = [];

	private readonly services: AgentServices;

	constructor(private readonly config: Config, private readonly tracker: ChangeTracker, state?: AgentState, services: AgentServices = {}) {
		this.services = { ...services };
		if (state) {
			this.history = state.history ?? [];
			this.turns = state.turns ?? [];
		}
	}

	setRoot(root: vscode.Uri | undefined): void {
		this.services.root = root;
	}

	get state(): AgentState {
		return { history: this.history, turns: this.turns };
	}

	/** Rolls back files and conversation to just before turn `id`. Returns the turn's original text. */
	async restoreTo(id: string): Promise<{ text: string; filesRestored: number } | undefined> {
		const idx = this.turns.findIndex(t => t.id === id);
		if (idx === -1) { return undefined; }
		const turn = this.turns[idx];
		const filesRestored = await this.tracker.restoreCheckpoint(id);
		this.history = this.history.slice(0, turn.historyIndex);
		this.turns = this.turns.slice(0, idx);
		return { text: turn.text, filesRestored };
	}

	async run(turnId: string, userText: string, mode: Mode, model: ModelInfo, ui: AgentUI, signal: AbortSignal, modelText?: string, images?: ImageInput[]): Promise<void> {
		this.tracker.beginCheckpoint(turnId);
		this.turns.push({ id: turnId, text: userText, historyIndex: this.history.length });
		const promptText = modelText ?? userText;
		this.history.push({ role: 'user', content: await expandContext(promptText, mode, this.services.root), images: images?.length ? images : undefined });

		if (this.services.mcp) { await this.services.mcp.ensure(); }
		const apiKey = await this.config.getApiKey(model.provider);
		const system = await buildSystemPrompt(mode, this.config.rulesText, mentionedPaths(promptText), this.services.root);
		const tools = toolSpecsFor(mode, this.services.mcp);

		for (let step = 0; step < this.config.maxAgentSteps; step++) {
			if (signal.aborted) { return; }
			ui.assistantStart();
			const res = await streamChat({ model, apiKey, system, messages: this.history, tools, signal, onText: d => ui.text(d) });
			this.history.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls });
			if (!res.toolCalls.length) { return; }

			const results: ToolResult[] = [];
			for (const call of res.toolCalls) {
				if (signal.aborted) {
					results.push({ id: call.id, name: call.name, content: 'Cancelled by the user.', isError: true });
					continue;
				}
				ui.toolStart(call.id, call.name, call.input);
				let planUri: vscode.Uri | undefined;
				const out = await runTool(call.name, call.input, {
					tracker: this.tracker,
					signal,
					approveCommand: async cmd => this.config.autoRunCommands || ui.approveCommand(call.id, cmd),
					approveMcp: (label, args) => ui.approveCommand(call.id, args, `Use ${label}?`),
					index: this.services.index,
					mcp: this.services.mcp,
					browser: this.services.browser,
					root: this.services.root,
					askQuestions: qs => ui.askQuestions(call.id, qs),
					onPlan: (uri, title) => { planUri = uri; ui.planReady(uri, title); },
				});
				let fileUri: vscode.Uri | undefined = planUri;
				if (!fileUri && FILE_TOOLS.has(call.name) && out.fileChanged) {
					try { fileUri = resolvePath(call.input?.path, this.services.root); } catch { /* ignore */ }
				}
				await ui.toolEnd(call.id, call.name, call.input, !out.isError, out.summary, fileUri);
				results.push({ id: call.id, name: call.name, content: out.content, isError: out.isError });
			}
			this.history.push({ role: 'tool', results });
			if (signal.aborted) { return; }
		}
		ui.assistantStart();
		ui.text(`\n\n_Paused after ${this.config.maxAgentSteps} steps. Send "continue" to keep going._`);
	}
}

// ---------------------------------------------------------------------------

/** Adds the active editor context and the contents of @-mentioned files. */
async function expandContext(userText: string, mode: Mode, root?: vscode.Uri): Promise<string> {
	let out = userText;
	const mentions = [...new Set([...userText.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)].map(m => m[1]))].slice(0, 10);
	const attached: string[] = [];
	for (const m of mentions) {
		try {
			const uri = resolvePath(m, root);
			const text = await readSnapshot(uri);
			if (text !== undefined && !text.includes('\u0000')) {
				attached.push(`<file path="${m}">\n${text.length > 60_000 ? text.slice(0, 60_000) + '\n… (truncated)' : text}\n</file>`);
			}
		} catch { /* not a file */ }
	}
	if (attached.length) { out += `\n\n<attached_files>\n${attached.join('\n')}\n</attached_files>`; }

	const ed = vscode.window.activeTextEditor;
	if (ed && ed.document.uri.scheme === 'file') {
		const rel = vscode.workspace.asRelativePath(ed.document.uri);
		let ctx = `Active file: ${rel} (cursor at line ${ed.selection.active.line + 1})`;
		if (!ed.selection.isEmpty) {
			const sel = ed.document.getText(ed.selection);
			if (sel.length < 20_000) {
				ctx += `\nSelected lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n\`\`\`${ed.document.languageId}\n${sel}\n\`\`\``;
			}
		}
		const diags = vscode.languages.getDiagnostics(ed.document.uri)
			.filter(d => d.severity <= vscode.DiagnosticSeverity.Warning).slice(0, 20)
			.map(d => `- line ${d.range.start.line + 1}: ${d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning'}: ${d.message.split('\n')[0]}`);
		if (diags.length) { ctx += `\nProblems in this file:\n${diags.join('\n')}`; }
		out += `\n\n<editor_context>\n${ctx}\n</editor_context>`;
	}
	if (mode === 'plan') { out += `\n\n(Plan mode: research and write a plan; do not implement yet.)`; }
	return out;
}

function mentionedPaths(text: string): string[] {
	return [...text.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)].map(m => m[1].replace(/\\/g, '/'));
}

/** Converts a simple glob (*, **, ?, {a,b}) to a RegExp. */
export function globToRegExp(glob: string): RegExp {
	let re = '';
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*') {
			if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') { i++; re += '(?:/)?'; } }
			else { re += '[^/]*'; }
		} else if (c === '?') { re += '[^/]'; }
		else if (c === '{') { const end = glob.indexOf('}', i); re += '(?:' + glob.slice(i + 1, end).split(',').map(x => x.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')'; i = end; }
		else { re += c.replace(/[.+^$()|[\]\\]/g, '\\$&'); }
	}
	return new RegExp(`(^|/)${re}$`);
}

interface Rule { name: string; description: string; globs: string[]; always: boolean; body: string }

function parseRule(name: string, text: string): Rule {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	const meta: Record<string, string> = {};
	if (fm) { for (const line of fm[1].split(/\r?\n/)) { const m = /^(\w+)\s*:\s*(.*)$/.exec(line); if (m) { meta[m[1]] = m[2].trim(); } } }
	const globs = (meta.globs ?? '').replace(/^\[|\]$/g, '').split(',').map(g => g.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
	return {
		name, description: meta.description ?? '', globs,
		always: meta.alwaysApply === 'true' || (!globs.length && !meta.description),
		body: (fm ? text.slice(fm[0].length) : text).trim(),
	};
}

async function readRules(relevantPaths: string[]): Promise<string> {
	const root = workspaceRoot();
	if (!root) { return ''; }
	const parts: string[] = [];
	for (const name of ['.product/rules.md', 'AGENTS.md']) {
		const text = await readSnapshot(vscode.Uri.joinPath(root, name));
		if (text?.trim()) { parts.push(`From ${name}:\n${text.trim().slice(0, 20_000)}`); }
	}
	const available: string[] = [];
	try {
		const dir = vscode.Uri.joinPath(root, '.product', 'rules');
		for (const [file, type] of await vscode.workspace.fs.readDirectory(dir)) {
			if (type !== vscode.FileType.File || !file.endsWith('.md')) { continue; }
			const text = await readSnapshot(vscode.Uri.joinPath(dir, file));
			if (!text) { continue; }
			const rule = parseRule(file, text);
			const matches = rule.globs.length && relevantPaths.some(p => rule.globs.some(g => globToRegExp(g).test(p)));
			if (rule.always || matches) { parts.push(`From .product/rules/${file}${rule.globs.length ? ` (applies to ${rule.globs.join(', ')})` : ''}:\n${rule.body.slice(0, 10_000)}`); }
			else { available.push(`- .product/rules/${file}${rule.description ? `: ${rule.description}` : ''}${rule.globs.length ? ` (for ${rule.globs.join(', ')})` : ''}`); }
		}
	} catch { /* no rules folder */ }
	if (available.length) { parts.push(`Other project rules you can read with read_file when relevant:\n${available.join('\n')}`); }
	return parts.join('\n\n');
}

const MODE_INTRO: Record<Mode, string> = {
	agent: `You are in Agent mode: you can read, search, create, edit and delete files, run shell commands, open the built-in browser, and ask the user clarifying questions, to complete their request end to end.`,
	plan: `You are in Plan mode. Research the codebase (read-only), ask clarifying questions with ask_questions if a decision would change the plan, then save a concrete implementation plan with write_plan. Do not implement the plan. After saving, reply with a 2-3 sentence summary.`,
	ask: `You are in Ask mode: you can read and search the workspace but cannot change files or run commands. Answer questions and propose changes as code blocks.`,
};

async function buildSystemPrompt(mode: Mode, userRules: string, mentioned: string[], rootOverride?: vscode.Uri): Promise<string> {
	const root = rootOverride ?? workspaceRoot();
	const ed = vscode.window.activeTextEditor;
	const relevant = [...mentioned, ...(ed && ed.document.uri.scheme === 'file' ? [vscode.workspace.asRelativePath(ed.document.uri)] : [])];
	const projectRules = await readRules(relevant);
	const lines = [
		`You are Product AI, an expert software engineer working inside the Product code editor.`,
		MODE_INTRO[mode],
		``,
		`Environment:`,
		`- OS: ${os.platform()} (${os.release()})`,
		`- Workspace root: ${root ? root.fsPath : '(no folder open)'}${rootOverride ? ' (an isolated git worktree; the user applies your changes when you are done)' : ''}`,
		`- Date: ${new Date().toDateString()}`,
		``,
		`How to work:`,
		`- Explore before changing: use search_codebase to find relevant code by description, search_text for exact strings, and read_file to read it.`,
		`- Make focused, minimal edits that match the existing style. Use edit_file with an exact, unique old_string; read the file first.`,
		`- Use write_file only for new files or full rewrites of small files.`,
		`- After changes, run the project's build, type-check or tests with run_command when practical, and fix what breaks.`,
		`- For web apps, start the dev server only if the user asks; you can open a running URL with open_browser.`,
		`- Never run destructive commands (rm -rf, git reset --hard, force pushes, dropping databases) unless the user explicitly asked.`,
		`- All file paths are relative to the workspace root. Files the user mentions as @path are attached to their message.`,
		`- The user reviews your file changes as diffs, so don't paste whole files into chat.`,
		`- Be concise. Finish with a short summary of what changed and anything the user should do next. Use Markdown.`,
	];
	if (projectRules) { lines.push('', `Project rules (follow these):`, projectRules); }
	if (userRules.trim()) { lines.push('', `User rules (follow these):`, userRules.trim()); }
	return lines.join('\n');
}
