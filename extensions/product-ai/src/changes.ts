/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Tracks every file the agent touches:
//  - Checkpoints: the content of each file before each user turn, so a turn can be rolled back.
//  - Pending review: files changed since the user last accepted, with Accept / Reject / Diff.

import * as vscode from 'vscode';

export const ORIGINAL_SCHEME = 'product-ai-original';

/** undefined = the file did not exist */
type Snapshot = string | undefined;

export interface PendingChange {
	uri: vscode.Uri;
	relPath: string;
	added: number;
	removed: number;
	created: boolean;
	deleted: boolean;
}

export class ChangeTracker implements vscode.TextDocumentContentProvider {
	/** checkpoint id -> (uri -> content before that turn first touched it) */
	private readonly checkpoints = new Map<string, Map<string, Snapshot>>();
	private readonly checkpointOrder: string[] = [];
	private currentCheckpoint: string | undefined;

	/** uri -> content before the first unreviewed change */
	private readonly pending = new Map<string, Snapshot>();

	private readonly _onDidChangeState = new vscode.EventEmitter<void>();
	/** Fires whenever checkpoints or pending changes change. */
	readonly onDidChangeState = this._onDidChangeState.event;

	// ---- checkpoints ------------------------------------------------------

	beginCheckpoint(id: string): void {
		this.checkpoints.set(id, new Map());
		this.checkpointOrder.push(id);
		this.currentCheckpoint = id;
	}

	hasCheckpointChanges(id: string): boolean {
		return (this.checkpoints.get(id)?.size ?? 0) > 0;
	}

	/** Line stats for `uri` comparing the content before turn `id` to now. */
	async statsSinceCheckpoint(id: string, uri: vscode.Uri): Promise<{ added: number; removed: number; created: boolean; deleted: boolean }> {
		const cp = this.checkpoints.get(id);
		const key = uri.toString();
		const before = cp && cp.has(key) ? cp.get(key) : await readSnapshot(uri);
		const after = await readSnapshot(uri);
		return { ...lineDiffStats(before ?? '', after ?? ''), created: before === undefined && after !== undefined, deleted: after === undefined };
	}

	isPending(uri: vscode.Uri): boolean {
		return this.pending.has(uri.toString());
	}

	/** Restores every file to how it was before checkpoint `id`, undoing that turn and all later ones. */
	async restoreCheckpoint(id: string): Promise<number> {
		const idx = this.checkpointOrder.indexOf(id);
		if (idx === -1) { return 0; }
		const toRestore = new Map<string, Snapshot>();
		// Walk newest -> oldest so the oldest snapshot for each file wins.
		for (let i = this.checkpointOrder.length - 1; i >= idx; i--) {
			for (const [uri, snap] of this.checkpoints.get(this.checkpointOrder[i])!) { toRestore.set(uri, snap); }
		}
		for (const [uri, snap] of toRestore) {
			await writeSnapshot(vscode.Uri.parse(uri), snap);
			// The restored file now matches its pre-turn state; drop it from review if that is also the review baseline.
			if (this.pending.has(uri) && this.pending.get(uri) === snap) { this.pending.delete(uri); }
		}
		for (const removed of this.checkpointOrder.splice(idx)) { this.checkpoints.delete(removed); }
		this.currentCheckpoint = this.checkpointOrder[this.checkpointOrder.length - 1];
		this._onDidChangeState.fire();
		return toRestore.size;
	}

	// ---- recording --------------------------------------------------------

	/** Call before the agent modifies `uri`. Worktree agents pass trackPending=false (they are reviewed as a whole). */
	async recordBefore(uri: vscode.Uri, trackPending = true): Promise<void> {
		const key = uri.toString();
		const needCheckpoint = this.currentCheckpoint && !this.checkpoints.get(this.currentCheckpoint)!.has(key);
		const needPending = trackPending && !this.pending.has(key);
		if (!needCheckpoint && !needPending) { return; }
		const snap = await readSnapshot(uri);
		if (needCheckpoint) { this.checkpoints.get(this.currentCheckpoint!)!.set(key, snap); }
		if (needPending) { this.pending.set(key, snap); }
	}

	notifyChanged(): void {
		this._onDidChangeState.fire();
	}

	// ---- review -----------------------------------------------------------

	async listPending(): Promise<PendingChange[]> {
		const out: PendingChange[] = [];
		for (const [key, before] of this.pending) {
			const uri = vscode.Uri.parse(key);
			const after = await readSnapshot(uri);
			if (before === after) { continue; }
			const { added, removed } = lineDiffStats(before ?? '', after ?? '');
			out.push({
				uri,
				relPath: vscode.workspace.asRelativePath(uri),
				added, removed,
				created: before === undefined,
				deleted: after === undefined,
			});
		}
		return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
	}

	accept(uri?: vscode.Uri): void {
		if (uri) { this.pending.delete(uri.toString()); } else { this.pending.clear(); }
		this._onDidChangeState.fire();
	}

	async reject(uri?: vscode.Uri): Promise<void> {
		const keys = uri ? [uri.toString()] : [...this.pending.keys()];
		for (const key of keys) {
			if (!this.pending.has(key)) { continue; }
			await writeSnapshot(vscode.Uri.parse(key), this.pending.get(key));
			this.pending.delete(key);
		}
		this._onDidChangeState.fire();
	}

	async openDiff(uri: vscode.Uri): Promise<void> {
		const original = uri.with({ scheme: ORIGINAL_SCHEME, query: uri.scheme });
		const exists = (await readSnapshot(uri)) !== undefined;
		const right = exists ? uri : original.with({ fragment: 'deleted' });
		await vscode.commands.executeCommand('vscode.diff', original, right,
			`${vscode.workspace.asRelativePath(uri)} (Product AI changes)`, { preview: true });
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		if (uri.fragment === 'deleted') { return ''; }
		const real = uri.with({ scheme: uri.query || 'file', query: '', fragment: '' });
		return this.pending.get(real.toString()) ?? '';
	}
}

// ---------------------------------------------------------------------------

export async function readSnapshot(uri: vscode.Uri): Promise<Snapshot> {
	const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
	if (open) { return open.getText(); }
	try {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

/** Writes text through the editor model (keeps open editors, undo stack and dirty state consistent), then saves. */
export async function writeText(uri: vscode.Uri, text: string): Promise<void> {
	let exists = true;
	try { await vscode.workspace.fs.stat(uri); } catch { exists = false; }
	if (!exists) {
		await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
		return;
	}
	const doc = await vscode.workspace.openTextDocument(uri);
	const edit = new vscode.WorkspaceEdit();
	edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
	await vscode.workspace.applyEdit(edit);
	await doc.save();
}

async function writeSnapshot(uri: vscode.Uri, snap: Snapshot): Promise<void> {
	if (snap === undefined) {
		try { await vscode.workspace.fs.delete(uri, { useTrash: false }); } catch { /* already gone */ }
	} else {
		await writeText(uri, snap);
	}
}

/** Cheap line-level diff stats (LCS on lines, bounded). */
export function lineDiffStats(a: string, b: string): { added: number; removed: number } {
	const A = a === '' ? [] : a.split('\n');
	const B = b === '' ? [] : b.split('\n');
	let s = 0;
	while (s < A.length && s < B.length && A[s] === B[s]) { s++; }
	let ea = A.length, eb = B.length;
	while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
	const a2 = A.slice(s, ea), b2 = B.slice(s, eb);
	if (a2.length * b2.length > 4_000_000) { return { added: b2.length, removed: a2.length }; }
	let prev = new Array(b2.length + 1).fill(0);
	for (let i = 1; i <= a2.length; i++) {
		const cur = new Array(b2.length + 1).fill(0);
		for (let j = 1; j <= b2.length; j++) {
			cur[j] = a2[i - 1] === b2[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
		}
		prev = cur;
	}
	const lcs = prev[b2.length];
	return { added: b2.length - lcs, removed: a2.length - lcs };
}
