/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// "/" commands for the composer: built-ins plus team commands from .product/commands/*.md
// (the file name is the command; $ARGUMENTS in the file is replaced with what follows it).

import * as vscode from 'vscode';
import { readSnapshot } from './changes';
import { Mode, workspaceRoot } from './tools';

export interface SlashCommand {
	name: string;
	description: string;
	mode?: Mode;
	template: string; // $ARGUMENTS is replaced; $FILE is the active file
	custom?: boolean;
}

const BUILTIN: SlashCommand[] = [
	{ name: 'plan', description: 'Research and write a plan before building', mode: 'plan', template: '$ARGUMENTS' },
	{ name: 'ask', description: 'Ask a question without changing files', mode: 'ask', template: '$ARGUMENTS' },
	{ name: 'fix', description: 'Fix the problems reported in the active file', mode: 'agent', template: 'Fix the errors and warnings reported in @$FILE (they are listed in the editor context). Make minimal changes and re-check. $ARGUMENTS' },
	{ name: 'test', description: 'Write or update tests for the active file and run them', mode: 'agent', template: 'Write or update tests for @$FILE using the project\'s existing test framework and conventions, run them, and fix any failures. $ARGUMENTS' },
	{ name: 'explain', description: 'Explain the selected code or active file', mode: 'ask', template: 'Explain how @$FILE works (focus on the selected lines if there are any): purpose, main flow, and anything surprising. $ARGUMENTS' },
	{ name: 'review', description: 'Review current changes for bugs and risks', mode: 'agent', template: 'Review the current uncommitted changes (use `git diff` and `git status`) for bugs, edge cases, security issues and style problems. Report findings as a prioritized list with file:line references. Do not modify files unless I ask. $ARGUMENTS' },
	{ name: 'commit', description: 'Write a commit message and commit the changes', mode: 'agent', template: 'Look at the staged and unstaged changes with git, write a concise conventional commit message, stage the relevant files and commit. Show me the message in your reply. $ARGUMENTS' },
	{ name: 'rules', description: 'Create or update project rules for the agent', mode: 'agent', template: 'Study this project (structure, languages, frameworks, conventions, build and test commands) and write concise rules for AI agents in .product/rules.md. If it exists, update it rather than replacing useful content. $ARGUMENTS' },
];

export async function listCommands(): Promise<SlashCommand[]> {
	const out = [...BUILTIN];
	const root = workspaceRoot();
	if (root) {
		try {
			const dir = vscode.Uri.joinPath(root, '.product', 'commands');
			for (const [file, type] of await vscode.workspace.fs.readDirectory(dir)) {
				if (type !== vscode.FileType.File || !file.endsWith('.md')) { continue; }
				const text = await readSnapshot(vscode.Uri.joinPath(dir, file)) ?? '';
				const name = file.slice(0, -3).toLowerCase().replace(/[^a-z0-9-]/g, '-');
				const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
				const desc = fm ? (/^description\s*:\s*(.*)$/m.exec(fm[1])?.[1] ?? '') : '';
				const modeRaw = fm ? (/^mode\s*:\s*(\w+)/m.exec(fm[1])?.[1] ?? '') : '';
				const body = (fm ? text.slice(fm[0].length) : text).trim();
				const i = out.findIndex(c => c.name === name);
				const cmd: SlashCommand = {
					name, custom: true,
					description: desc || body.split('\n')[0].slice(0, 80),
					mode: (['agent', 'plan', 'ask'].includes(modeRaw) ? modeRaw : undefined) as Mode | undefined,
					template: body.includes('$ARGUMENTS') ? body : `${body}\n\n$ARGUMENTS`,
				};
				if (i === -1) { out.push(cmd); } else { out[i] = cmd; }
			}
		} catch { /* no commands folder */ }
	}
	return out;
}

/** Expands "/name args" into the text sent to the model. Returns undefined when the text is not a command. */
export async function expandCommand(text: string): Promise<{ modelText: string; mode?: Mode } | undefined> {
	const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
	if (!m) { return undefined; }
	const cmd = (await listCommands()).find(c => c.name === m[1].toLowerCase());
	if (!cmd) { return undefined; }
	const ed = vscode.window.activeTextEditor;
	const file = ed && ed.document.uri.scheme === 'file' ? vscode.workspace.asRelativePath(ed.document.uri) : '';
	let body = cmd.template.replace(/\$ARGUMENTS/g, (m[2] ?? '').trim());
	body = file ? body.replace(/\$FILE/g, file) : body.replace(/@?\$FILE/g, 'the active file');
	return { modelText: body.trim() || (m[2] ?? '').trim(), mode: cmd.mode };
}
