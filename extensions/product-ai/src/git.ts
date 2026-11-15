/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Git worktree helpers so agents can work in isolated checkouts and hand back a patch.

import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function git(cwd: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise(resolve => {
		const p = cp.spawn('git', args, { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
		let stdout = '', stderr = '';
		p.stdout.on('data', d => stdout += d);
		p.stderr.on('data', d => stderr += d);
		p.on('error', e => resolve({ code: 127, stdout, stderr: String(e.message) }));
		p.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
		if (input !== undefined) { p.stdin.end(input); } else { p.stdin.end(); }
	});
}

export async function repoRoot(dir: string): Promise<string | undefined> {
	const r = await git(dir, ['rev-parse', '--show-toplevel']);
	return r.code === 0 ? path.normalize(r.stdout.trim()) : undefined;
}

export interface Worktree { path: string; branch: string; repo: string; base: string }

/** Creates a worktree on a new branch from HEAD. */
export async function createWorktree(repo: string, parentDir: string, name: string): Promise<Worktree> {
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'agent';
	const suffix = Date.now().toString(36);
	const branch = `product/${slug}-${suffix}`;
	const wtPath = path.join(parentDir, `${slug}-${suffix}`);
	fs.mkdirSync(parentDir, { recursive: true });
	const base = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
	if (!base) { throw new Error('This repository has no commits yet. Make a first commit before using worktrees.'); }
	const r = await git(repo, ['worktree', 'add', '-b', branch, wtPath, 'HEAD']);
	if (r.code !== 0) { throw new Error(`git worktree add failed: ${r.stderr.trim()}`); }
	return { path: wtPath, branch, repo, base };
}

/** Everything the agent changed in the worktree (including new files) as a binary-safe patch. */
export async function worktreeDiff(wt: Worktree): Promise<{ patch: string; files: string[] }> {
	await git(wt.path, ['add', '-A']);
	const patch = (await git(wt.path, ['diff', '--cached', '--binary', wt.base])).stdout;
	const files = (await git(wt.path, ['diff', '--cached', '--name-only', wt.base])).stdout.split('\n').filter(Boolean);
	return { patch, files };
}

/**
 * Applies the worktree's changes to the main checkout with a per-file 3-way merge
 * (base = the commit the worktree started from, ours = the user's current file, theirs = the agent's file),
 * so uncommitted local edits are preserved. Overlapping edits get conflict markers.
 */
export async function applyWorktree(wt: Worktree): Promise<{ ok: boolean; files: string[]; conflicts: string[]; message: string }> {
	await git(wt.path, ['add', '-A']);
	const status = (await git(wt.path, ['diff', '--cached', '--name-status', '--no-renames', wt.base])).stdout.split('\n').filter(Boolean);
	const files: string[] = [];
	const conflicts: string[] = [];
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'product-merge-'));
	try {
		for (const line of status) {
			const [code, rel] = line.split('\t');
			const mainFile = path.join(wt.repo, rel);
			const agentFile = path.join(wt.path, rel);
			const baseText = code === 'A' ? undefined : (await git(wt.repo, ['show', `${wt.base}:${rel}`])).stdout;
			const mainExists = fs.existsSync(mainFile);
			files.push(rel);
			if (code === 'D') {
				if (mainExists && fs.readFileSync(mainFile, 'utf8') === baseText) { fs.rmSync(mainFile); }
				else if (mainExists) { conflicts.push(`${rel} (deleted by the agent but changed locally; kept)`); }
				continue;
			}
			const theirs = fs.readFileSync(agentFile);
			if (!mainExists || baseText === undefined) {
				if (mainExists && !fs.readFileSync(mainFile).equals(theirs)) { conflicts.push(`${rel} (created by both; kept yours, agent's version saved as ${rel}.agent)`); fs.writeFileSync(mainFile + '.agent', theirs); continue; }
				fs.mkdirSync(path.dirname(mainFile), { recursive: true });
				fs.writeFileSync(mainFile, theirs);
				continue;
			}
			const ours = fs.readFileSync(mainFile, 'utf8');
			if (ours === baseText) { fs.writeFileSync(mainFile, theirs); continue; }
			// Both changed: 3-way merge.
			const fb = path.join(tmp, 'base'), fo = path.join(tmp, 'ours'), ft = path.join(tmp, 'theirs');
			fs.writeFileSync(fb, baseText); fs.writeFileSync(fo, ours); fs.writeFileSync(ft, theirs);
			const r = await git(tmp, ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'agent', fo, fb, ft]);
			if (r.code < 0 || r.code > 127) { conflicts.push(`${rel} (merge failed)`); continue; }
			fs.writeFileSync(mainFile, r.stdout);
			if (r.code > 0) { conflicts.push(`${rel} (overlapping edits; conflict markers added)`); }
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
	if (!files.length) { return { ok: true, files, conflicts, message: 'No changes to apply.' }; }
	const message = `Applied ${files.length} file${files.length === 1 ? '' : 's'}.` + (conflicts.length ? ` Needs attention:\n- ${conflicts.join('\n- ')}` : '');
	return { ok: conflicts.length === 0, files, conflicts, message };
}

/** Commits the worktree's changes on its branch so they can be merged or pushed later. */
export async function commitWorktree(wt: Worktree, message: string): Promise<boolean> {
	await git(wt.path, ['add', '-A']);
	const r = await git(wt.path, ['-c', 'user.name=Product Agent', '-c', 'user.email=agent@product.local', 'commit', '-m', message]);
	return r.code === 0;
}

export async function removeWorktree(wt: Worktree, deleteBranch: boolean): Promise<void> {
	await git(wt.repo, ['worktree', 'remove', '--force', wt.path]);
	if (deleteBranch) { await git(wt.repo, ['branch', '-D', wt.branch]); }
	try { fs.rmSync(wt.path, { recursive: true, force: true }); } catch { /* already gone */ }
	await git(wt.repo, ['worktree', 'prune']);
}
