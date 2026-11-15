/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Agent sessions: each is an independent conversation + agent that can run in the background.
// Sessions and their transcripts are saved per workspace and restored on restart.

import * as vscode from 'vscode';
import { Agent, AgentServices, AgentState } from './agent';
import { ChangeTracker } from './changes';
import { Config } from './config';
import { ChatMessage, ImageInput, PROVIDER_LABELS, ProviderError } from './providers';
import { Mode, Question, workspaceRoot } from './tools';
import { applyWorktree, commitWorktree, createWorktree, removeWorktree, repoRoot, Worktree } from './git';
import { modelKey } from './config';

export type UiEvent = { type: string;[k: string]: any };
export type SessionStatus = 'new' | 'running' | 'review' | 'done' | 'error';

interface FileStat { uri: string; rel: string; added: number; removed: number }

interface SavedSession {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	events: UiEvent[];
	agent: AgentState;
	files: FileStat[];
	lastError?: boolean;
	isolated?: boolean;
	worktree?: Worktree & { applied?: boolean };
	modelKey?: string;
}

const MAX_EVENTS = 3000;
const MAX_SESSIONS = 100;

export class Session {
	title = 'New agent';
	createdAt = Date.now();
	updatedAt = Date.now();
	events: UiEvent[] = [];
	files = new Map<string, FileStat>();
	lastError = false;
	isolated = false;
	worktree?: Worktree & { applied?: boolean };
	modelKey?: string;
	agent: Agent;
	abort?: AbortController;
	readonly approvals = new Map<string, (ok: boolean) => void>();
	readonly questions = new Map<string, (answers: string) => void>();

	constructor(readonly id: string, config: Config, tracker: ChangeTracker, services: AgentServices, saved?: SavedSession) {
		this.agent = new Agent(config, tracker, saved?.agent, services);
		if (saved) {
			this.title = saved.title;
			this.createdAt = saved.createdAt;
			this.updatedAt = saved.updatedAt;
			this.events = saved.events ?? [];
			this.lastError = !!saved.lastError;
			this.isolated = !!saved.isolated;
			this.worktree = saved.worktree;
			this.modelKey = saved.modelKey;
			for (const f of saved.files ?? []) { this.files.set(f.uri, f); }
			if (this.worktree && !this.worktree.applied) { this.agent.setRoot(vscode.Uri.file(this.worktree.path)); }
		}
	}

	get running(): boolean { return !!this.abort; }

	get totals(): { added: number; removed: number } {
		let added = 0, removed = 0;
		for (const f of this.files.values()) { added += f.added; removed += f.removed; }
		return { added, removed };
	}

	get preview(): string {
		for (let i = this.events.length - 1; i >= 0; i--) {
			const e = this.events[i];
			if (e.type === 'text' && e.delta?.trim()) { return e.delta.trim().replace(/\s+/g, ' ').slice(0, 120); }
			if (e.type === 'error') { return e.message; }
		}
		return '';
	}
}

export class SessionStore implements vscode.Disposable {
	private readonly sessions = new Map<string, Session>();
	private _currentId: string | undefined;
	private saveTimer: NodeJS.Timeout | undefined;
	private readonly file: vscode.Uri;
	private readonly worktreeDir: string;

	private readonly _onDidChangeList = new vscode.EventEmitter<void>();
	readonly onDidChangeList = this._onDidChangeList.event;
	private readonly _onDidChangeCurrent = new vscode.EventEmitter<void>();
	readonly onDidChangeCurrent = this._onDidChangeCurrent.event;
	private readonly _onEvent = new vscode.EventEmitter<{ session: Session; event: UiEvent }>();
	readonly onEvent = this._onEvent.event;

	constructor(ctx: vscode.ExtensionContext, private readonly config: Config, private readonly tracker: ChangeTracker, private readonly services: AgentServices = {}) {
		const base = ctx.storageUri ?? vscode.Uri.joinPath(ctx.globalStorageUri, 'no-folder');
		this.file = vscode.Uri.joinPath(base, 'agent-sessions.json');
		this.worktreeDir = vscode.Uri.joinPath(ctx.globalStorageUri, 'worktrees').fsPath;
		tracker.onDidChangeState(() => this._onDidChangeList.fire());
	}

	dispose(): void {
		for (const s of this.sessions.values()) { this.stop(s.id); }
		this.flush();
	}

	async load(): Promise<void> {
		try {
			const raw = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(this.file)));
			for (const saved of (raw.sessions ?? []) as SavedSession[]) {
				// Anything that was running when the window closed is finished now.
				saved.events = (saved.events ?? []).map(e => e.type === 'approval' || e.type === 'questions' ? { ...e, resolved: true } : e);
				this.sessions.set(saved.id, new Session(saved.id, this.config, this.tracker, this.services, saved));
			}
			this._currentId = raw.currentId && this.sessions.has(raw.currentId) ? raw.currentId : undefined;
		} catch { /* first run */ }
		this._onDidChangeList.fire();
	}

	// ---- queries ----------------------------------------------------------

	get current(): Session {
		let s = this._currentId ? this.sessions.get(this._currentId) : undefined;
		if (!s) { s = this.create(); }
		return s;
	}

	list(): Session[] {
		return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	}

	status(s: Session): SessionStatus {
		if (s.running) { return 'running'; }
		if (!s.events.length) { return 'new'; }
		if ([...s.files.keys()].some(k => this.tracker.isPending(vscode.Uri.parse(k)))) { return 'review'; }
		return s.lastError ? 'error' : 'done';
	}

	// ---- mutations --------------------------------------------------------

	create(opts: { isolated?: boolean; modelKey?: string; select?: boolean } = {}): Session {
		// Reuse an untouched session rather than piling up empty ones.
		const empty = opts.isolated || opts.modelKey ? undefined : this.list().find(s => !s.events.length && !s.running && !s.isolated);
		const s = empty ?? new Session(`s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, this.config, this.tracker, this.services);
		s.isolated = !!opts.isolated;
		s.modelKey = opts.modelKey;
		this.sessions.set(s.id, s);
		this.prune();
		if (opts.select !== false) { this.select(s.id); } else { this._onDidChangeList.fire(); }
		return s;
	}

	/** Same task in parallel isolated worktrees, one per model. */
	async bestOfN(text: string, mode: Mode, modelKeys: string[], modelText?: string): Promise<void> {
		const runs = modelKeys.map((key, i) => {
			const s = this.create({ isolated: true, modelKey: key, select: i === 0 });
			const m = this.config.models.find(mm => modelKey(mm) === key);
			s.title = `${makeTitle(text)} · ${m?.label ?? key}`;
			return this.send(s.id, text, mode, modelText);
		});
		await Promise.all(runs);
	}

	async setIsolated(id: string, isolated: boolean): Promise<void> {
		const s = this.sessions.get(id);
		if (!s || s.events.length) { return; }
		s.isolated = isolated;
		this._onDidChangeList.fire();
	}

	async applyWorktree(id: string): Promise<void> {
		const s = this.sessions.get(id);
		if (!s?.worktree || s.running) { return; }
		const res = await applyWorktree(s.worktree);
		if (res.files.length) {
			await commitWorktree(s.worktree, `Product agent: ${s.title}`);
			s.worktree.applied = true;
		}
		if (res.ok) {
			this.emit(s, { type: 'note', text: `${res.message} The branch ${s.worktree.branch} keeps a commit of these changes.` });
		} else {
			this.emit(s, { type: 'error', message: res.message });
		}
		this._onDidChangeList.fire();
	}

	async discardWorktree(id: string): Promise<void> {
		const s = this.sessions.get(id);
		if (!s?.worktree || s.running) { return; }
		await removeWorktree(s.worktree, !s.worktree.applied);
		this.emit(s, { type: 'note', text: s.worktree.applied ? 'Worktree removed (its branch was kept).' : 'Worktree and its branch were discarded.' });
		s.worktree = undefined;
		s.isolated = false;
		s.agent.setRoot(undefined);
		this._onDidChangeList.fire();
	}

	select(id: string): void {
		if (!this.sessions.has(id) || this._currentId === id) { return; }
		this._currentId = id;
		this._onDidChangeCurrent.fire();
		this._onDidChangeList.fire();
		this.scheduleSave();
	}

	delete(id: string): void {
		const s = this.sessions.get(id);
		if (!s) { return; }
		this.stop(id);
		this.sessions.delete(id);
		if (this._currentId === id) {
			this._currentId = this.list()[0]?.id;
			this._onDidChangeCurrent.fire();
		}
		this._onDidChangeList.fire();
		this.scheduleSave();
	}

	rename(id: string, title: string): void {
		const s = this.sessions.get(id);
		if (!s || !title.trim()) { return; }
		s.title = title.trim().slice(0, 80);
		this._onDidChangeList.fire();
		this.scheduleSave();
	}

	stop(id: string): void {
		const s = this.sessions.get(id);
		if (!s) { return; }
		s.abort?.abort();
		for (const r of s.approvals.values()) { r(false); }
		for (const r of s.questions.values()) { r('The user skipped these questions. Make reasonable assumptions and continue.'); }
		s.approvals.clear();
		s.questions.clear();
	}

	answerApproval(id: string, callId: string, ok: boolean): void {
		const s = this.sessions.get(id);
		s?.approvals.get(callId)?.(ok);
		s?.approvals.delete(callId);
		if (s) { this.emit(s, { type: 'approvalResolved', id: callId, ok }); }
	}

	answerQuestions(id: string, callId: string, answers: string): void {
		const s = this.sessions.get(id);
		s?.questions.get(callId)?.(answers);
		s?.questions.delete(callId);
		if (s) { this.emit(s, { type: 'answers', id: callId, text: answers }); }
	}

	async restore(id: string, turnId: string): Promise<{ text: string; files: number } | undefined> {
		const s = this.sessions.get(id);
		if (!s) { return undefined; }
		this.stop(id);
		const res = await s.agent.restoreTo(turnId);
		if (!res) { return undefined; }
		const idx = s.events.findIndex(e => e.type === 'user' && e.turnId === turnId);
		if (idx !== -1) { s.events = s.events.slice(0, idx); }
		this.recomputeFiles(s);
		this._onDidChangeList.fire();
		this.scheduleSave();
		return { text: res.text, files: res.filesRestored };
	}

	// ---- running ----------------------------------------------------------

	async send(id: string, text: string, mode: Mode, modelText?: string, images?: (ImageInput & { thumb?: string })[]): Promise<void> {
		const s = this.sessions.get(id);
		if (!s || s.running || (!text.trim() && !images?.length)) { return; }
		const model = (s.modelKey && this.config.models.find(m => modelKey(m) === s.modelKey)) || this.config.selectedModel;
		if (!model) {
			this.emit(s, { type: 'error', message: 'No models configured. Add one in Settings → Product AI → Models.' }, false);
			return;
		}
		if (!(await this.config.hasKeyFor(model))) {
			this.emit(s, { type: 'error', message: `Add your ${PROVIDER_LABELS[model.provider]} API key to use ${model.label || model.id}.`, needsKey: true }, false);
			return;
		}

		if (!s.events.length && s.title === 'New agent') { s.title = makeTitle(text); }
		if (s.isolated && !s.worktree) {
			const root = workspaceRoot();
			const repo = root?.scheme === 'file' ? await repoRoot(root.fsPath) : undefined;
			if (!repo) {
				this.emit(s, { type: 'error', message: 'Worktrees need the open folder to be a git repository with at least one commit.' }, false);
				return;
			}
			try {
				s.worktree = await createWorktree(repo, this.worktreeDir, makeTitle(text));
				s.agent.setRoot(vscode.Uri.file(s.worktree.path));
				this.emit(s, { type: 'note', text: `Working in an isolated worktree on branch ${s.worktree.branch}. Uncommitted changes in your workspace are not included.` });
			} catch (e: any) {
				this.emit(s, { type: 'error', message: e?.message ?? String(e) }, false);
				return;
			}
		}
		const turnId = `t${Date.now().toString(36)}`;
		const started = Date.now();
		s.abort = new AbortController();
		s.lastError = false;
		const signal = s.abort.signal;
		this.emit(s, { type: 'user', turnId, text, mode, model: model.label || model.id, thumbs: images?.map(i => i.thumb).filter(Boolean) });
		this._onDidChangeList.fire();

		try {
			await s.agent.run(turnId, text, mode, model, {
				assistantStart: () => this.emit(s, { type: 'assistantStart' }),
				text: delta => this.emit(s, { type: 'text', delta }),
				toolStart: (callId, name, input) => this.emit(s, { type: 'toolStart', id: callId, name, ...describeTool(name, input) }),
				toolEnd: async (callId, name, _input, ok, summary, fileUri) => {
					this.emit(s, { type: 'toolEnd', id: callId, name, ok, summary });
					if (fileUri && ok) {
						const st = await this.tracker.statsSinceCheckpoint(turnId, fileUri);
						const rel = vscode.workspace.asRelativePath(fileUri);
						this.emit(s, { type: 'file', turnId, uri: fileUri.toString(), rel, ...st });
						this.recomputeFiles(s);
						this._onDidChangeList.fire();
					}
				},
				approveCommand: (callId, command, label) => new Promise<boolean>(resolve => {
					if (signal.aborted) { resolve(false); return; }
					s.approvals.set(callId, resolve);
					this.emit(s, { type: 'approval', id: callId, command, label });
					this._onDidChangeList.fire();
				}),
				askQuestions: (callId, questions: Question[]) => new Promise<string>(resolve => {
					if (signal.aborted) { resolve('Cancelled.'); return; }
					s.questions.set(callId, resolve);
					this.emit(s, { type: 'questions', id: callId, questions });
					this._onDidChangeList.fire();
				}),
				planReady: (uri, title) => {
					this.emit(s, { type: 'plan', uri: uri.toString(), rel: vscode.workspace.asRelativePath(uri), title });
					vscode.commands.executeCommand('markdown.showPreview', uri).then(undefined, () => vscode.window.showTextDocument(uri));
				},
			}, signal, modelText, images?.map(i => ({ mediaType: i.mediaType, data: i.data })));
		} catch (e: any) {
			if (e?.name !== 'AbortError' && !signal.aborted) {
				const needsKey = e instanceof ProviderError && (e.status === 401 || e.status === 403);
				s.lastError = true;
				this.emit(s, { type: 'error', message: e?.message ?? String(e), needsKey });
			}
		} finally {
			s.abort = undefined;
			s.approvals.clear();
			s.questions.clear();
			this.emit(s, { type: 'done', turnId, stopped: signal.aborted, hasChanges: this.tracker.hasCheckpointChanges(turnId), elapsedMs: Date.now() - started });
			this._onDidChangeList.fire();
			this.scheduleSave();
			if (this._currentId !== s.id || !vscode.window.state.focused) {
				vscode.window.showInformationMessage(`Agent finished: ${s.title}`, 'Open').then(pick => {
					if (pick) { this.select(s.id); vscode.commands.executeCommand('productAi.chat.focus'); }
				});
			}
		}
	}

	// ---- internals --------------------------------------------------------

	private emit(s: Session, event: UiEvent, persist = true): void {
		if (persist) {
			const last = s.events[s.events.length - 1];
			if (event.type === 'text' && last?.type === 'text') {
				last.delta += event.delta;
			} else if (event.type === 'file') {
				// Keep one card per file per turn.
				const i = s.events.findIndex(e => e.type === 'file' && e.turnId === event.turnId && e.uri === event.uri);
				if (i !== -1) { s.events[i] = event; } else { s.events.push(event); }
			} else {
				s.events.push({ ...event });
			}
			if (s.events.length > MAX_EVENTS) { s.events.splice(0, s.events.length - MAX_EVENTS); }
			s.updatedAt = Date.now();
		}
		this._onEvent.fire({ session: s, event });
		this.scheduleSave();
	}

	private recomputeFiles(s: Session): void {
		// Keep the latest per-turn stats per file; drop files no longer referenced by any event.
		const latest = new Map<string, FileStat>();
		for (const e of s.events) {
			if (e.type === 'file') { latest.set(e.uri, { uri: e.uri, rel: e.rel, added: e.added, removed: e.removed }); }
		}
		s.files = latest;
	}

	private prune(): void {
		const list = this.list();
		for (const s of list.slice(MAX_SESSIONS)) { if (!s.running) { this.sessions.delete(s.id); } }
	}

	private scheduleSave(): void {
		if (this.saveTimer) { return; }
		this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.flush(); }, 1500);
	}

	private flush(): void {
		const data = {
			currentId: this._currentId,
			sessions: this.list().filter(s => s.events.length).map<SavedSession>(s => ({
				id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
				events: s.events, files: [...s.files.values()], lastError: s.lastError,
				isolated: s.isolated, worktree: s.worktree, modelKey: s.modelKey,
				agent: { turns: s.agent.state.turns, history: compactHistory(s.agent.state.history) },
			})),
		};
		const bytes = new TextEncoder().encode(JSON.stringify(data));
		vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.file, '..'))
			.then(() => vscode.workspace.fs.writeFile(this.file, bytes))
			.then(undefined, () => { /* best effort */ });
	}
}

function makeTitle(text: string): string {
	const first = text.replace(/@[\w./\\-]+/g, '').trim().split('\n')[0].replace(/\s+/g, ' ');
	const t = first.length > 48 ? first.slice(0, 47).replace(/\s+\S*$/, '') + '…' : first;
	return t ? t[0].toUpperCase() + t.slice(1) : 'New agent';
}

/** Shrinks large tool outputs before saving; the model only needs the gist of old results. */
function compactHistory(history: ChatMessage[]): ChatMessage[] {
	return history.map(m => m.role === 'user' ? (m.images?.length ? { role: 'user', content: m.content + `\n[${m.images.length} image(s) were attached]` } : m) : m.role !== 'tool' ? m : {
		role: 'tool',
		results: m.results.map(r => r.content.length > 4000 ? { ...r, content: r.content.slice(0, 2000) + '\n… (trimmed) …\n' + r.content.slice(-1000) } : r),
	});
}

export function describeTool(name: string, input: any): { verb: string; target: string } {
	const p = String(input?.path ?? '');
	switch (name) {
		case 'list_dir': return { verb: 'Listed', target: p || '.' };
		case 'read_file': return { verb: 'Read', target: p };
		case 'find_files': return { verb: 'Found', target: String(input?.glob ?? '') };
		case 'search_text': return { verb: 'Searched', target: String(input?.pattern ?? '') };
		case 'edit_file': return { verb: 'Edited', target: p };
		case 'write_file': return { verb: 'Wrote', target: p };
		case 'delete_file': return { verb: 'Deleted', target: p };
		case 'run_command': return { verb: 'Ran', target: String(input?.command ?? '') };
		case 'ask_questions': return { verb: 'Asked', target: 'questions' };
		case 'write_plan': return { verb: 'Planned', target: String(input?.title ?? '') };
		case 'open_browser': return { verb: 'Opened', target: String(input?.url ?? '') };
		case 'read_browser_console': return { verb: 'Checked', target: 'browser console' };
		case 'search_codebase': return { verb: 'Searched codebase', target: String(input?.query ?? '') };
		default: return { verb: name, target: '' };
	}
}
