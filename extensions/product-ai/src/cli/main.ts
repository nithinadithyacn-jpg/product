/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// product-agent: Product's coding agent in the terminal.
//
//   product-agent                     interactive session in the current folder
//   product-agent -p "fix the tests"  run one task and exit (add --yes to auto-approve commands)
//   product-agent key anthropic       save an API key to ~/.product/credentials.json
//
// In the session: "/" commands, "@path" attaches a file, "!cmd" runs a shell command yourself.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { ChatMessage, ModelInfo, PROVIDER_LABELS, ProviderKind, providerNeedsKey, streamChat, ToolResult } from '../providers';
import { CLI_TOOLS, READ_ONLY, runCliTool, shell } from './fsTools';

const VERSION = '0.3.0';
const HOME = path.join(os.homedir(), '.product');
const CRED_FILE = path.join(HOME, 'credentials.json');
const CFG_FILE = path.join(HOME, 'cli.json');
const ENV_KEYS: Record<ProviderKind, string> = {
	anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', mistral: 'MISTRAL_API_KEY',
	openrouter: 'OPENROUTER_API_KEY', ollama: 'OLLAMA_API_KEY', custom: 'PRODUCT_API_KEY',
};
const PRESETS: ModelInfo[] = [
	{ id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'anthropic' },
	{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
	{ id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'anthropic' },
	{ id: 'gpt-5.5', label: 'GPT-5.5', provider: 'openai' },
	{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', provider: 'gemini' },
	{ id: 'qwen2.5-coder:14b', label: 'Qwen2.5 Coder (Ollama)', provider: 'ollama' },
];

// ---- terminal styling (monochrome, respects NO_COLOR) ---------------------------------------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => tty ? `\x1b[${code}m${s}\x1b[0m` : s;
const dim = c('2'), bold = c('1'), green = c('32'), red = c('31'), inverse = c('7');

type Mode = 'agent' | 'plan' | 'ask';

interface State {
	root: string;
	model: ModelInfo;
	mode: Mode;
	yes: boolean;
	history: ChatMessage[];
}

function readJson(file: string): any {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeJson(file: string, data: any, secret = false): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', secret ? { mode: 0o600 } : undefined);
}

function apiKeyFor(provider: ProviderKind): string | undefined {
	return process.env[ENV_KEYS[provider]] || readJson(CRED_FILE)[provider];
}

function pickDefaultModel(): ModelInfo {
	const cfg = readJson(CFG_FILE);
	if (cfg.model?.id && cfg.model?.provider) { return cfg.model; }
	return PRESETS.find(m => !providerNeedsKey(m.provider) ? false : !!apiKeyFor(m.provider)) ?? PRESETS[0];
}

function systemPrompt(st: State): string {
	const modeText: Record<Mode, string> = {
		agent: 'You can read, search, create, edit and delete files and run shell commands to complete the task end to end.',
		plan: 'Plan mode: research the code (read-only) and reply with a concrete step-by-step implementation plan with a task checklist. Do not change files.',
		ask: 'Ask mode: read and search only; answer the question. Do not change files.',
	};
	let rules = '';
	for (const f of ['.product/rules.md', 'AGENTS.md']) {
		const p = path.join(st.root, f);
		if (fs.existsSync(p)) { rules += `\n\nProject rules from ${f}:\n${fs.readFileSync(p, 'utf8').slice(0, 20_000)}`; }
	}
	return [
		'You are Product Agent, an expert software engineer working in the user\'s terminal.',
		modeText[st.mode],
		`Project root: ${st.root}. OS: ${os.platform()}. Date: ${new Date().toDateString()}.`,
		'Explore before changing; make minimal edits in the existing style using edit_file with exact unique snippets; verify with the project\'s build or tests when practical.',
		'Never run destructive commands unless asked. Output is shown in a terminal: be concise, use short Markdown.',
	].join('\n') + rules;
}

function expandMentions(text: string, root: string): string {
	const files: string[] = [];
	for (const m of text.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)) {
		const p = path.resolve(root, m[1]);
		if (p.startsWith(root) && fs.existsSync(p) && fs.statSync(p).isFile()) {
			files.push(`<file path="${m[1]}">\n${fs.readFileSync(p, 'utf8').slice(0, 60_000)}\n</file>`);
		}
	}
	return files.length ? `${text}\n\n<attached_files>\n${files.join('\n')}\n</attached_files>` : text;
}

// ---- agent loop -----------------------------------------------------------------------------

async function runTurn(st: State, text: string, ask: (q: string) => Promise<string>, signal: AbortSignal): Promise<void> {
	st.history.push({ role: 'user', content: expandMentions(text, st.root) });
	const tools = st.mode === 'agent' ? CLI_TOOLS : CLI_TOOLS.filter(t => READ_ONLY.has(t.name));
	const apiKey = apiKeyFor(st.model.provider);
	const started = Date.now();
	for (let step = 0; step < 40; step++) {
		if (signal.aborted) { return; }
		let printed = false;
		const res = await streamChat({
			model: st.model, apiKey, system: systemPrompt(st), messages: st.history, tools, signal,
			onText: d => { if (!printed) { process.stdout.write('\n'); printed = true; } process.stdout.write(d); },
		});
		if (printed) { process.stdout.write('\n'); }
		st.history.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls });
		if (!res.toolCalls.length) { break; }
		const results: ToolResult[] = [];
		for (const call of res.toolCalls) {
			const label = toolLabel(call.name, call.input);
			const r = await runCliTool(call.name, call.input, {
				root: st.root, signal,
				approve: async what => {
					if (st.yes) { return true; }
					const a = (await ask(`  ${bold('?')} Allow ${what} ${dim('[y/N]')} `)).trim().toLowerCase();
					return a === 'y' || a === 'yes';
				},
			});
			const stats = /([+]\d+ -\d+)$/.exec(r.summary)?.[1];
			console.log(`  ${r.isError ? red('✕') : dim('·')} ${label}${stats ? ' ' + green(stats.split(' ')[0]) + ' ' + red(stats.split(' ')[1]) : ''}${r.isError ? dim(' — ' + r.summary.slice(0, 80)) : ''}`);
			results.push({ id: call.id, name: call.name, content: r.content, isError: r.isError });
		}
		st.history.push({ role: 'tool', results });
	}
	console.log(dim(`\n  worked for ${Math.max(1, Math.round((Date.now() - started) / 1000))}s`));
}

function toolLabel(name: string, input: any): string {
	switch (name) {
		case 'list_dir': return `Listed ${dim(input.path || '.')}`;
		case 'read_file': return `Read ${dim(input.path)}`;
		case 'find_files': return `Found ${dim(input.query)}`;
		case 'search_text': return `Searched ${dim(input.pattern)}`;
		case 'edit_file': return `Edited ${input.path}`;
		case 'write_file': return `Wrote ${input.path}`;
		case 'delete_file': return `Deleted ${input.path}`;
		case 'run_command': return `Ran ${dim(input.command)}`;
		default: return name;
	}
}

// ---- interactive session ------------------------------------------------------------------

const HELP = `
  ${bold('Commands')}
  /model [n]        list models or switch (e.g. /model 2)
  /mode agent|plan|ask
  /yes              toggle auto-approve for commands and deletes
  /clear            start a fresh conversation
  /key <provider>   save an API key (anthropic, openai, gemini, mistral, openrouter)
  /exit             quit
  @path             attach a file      !cmd   run a shell command yourself
  Ctrl+C            stop the current task (twice to quit)
`;

async function interactive(st: State): Promise<void> {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty, historySize: 200 });
	const ask = (q: string) => new Promise<string>(r => rl.question(q, r));
	let abort: AbortController | undefined;
	let lastSigint = 0;
	rl.on('SIGINT', () => {
		if (abort) { abort.abort(); console.log(dim('\n  stopped')); return; }
		if (Date.now() - lastSigint < 1500) { rl.close(); process.exit(0); }
		lastSigint = Date.now();
		console.log(dim('\n  (Ctrl+C again to quit)'));
		rl.prompt();
	});

	console.log(`\n ${inverse(bold(' P '))} ${bold('Product Agent')} ${dim(VERSION)}`);
	console.log(dim(`   ${st.root}`));
	console.log(dim(`   ${st.model.label} · ${st.mode} · / for commands · @ for files · ! for shell\n`));
	if (providerNeedsKey(st.model.provider) && !apiKeyFor(st.model.provider)) {
		console.log(`  No ${PROVIDER_LABELS[st.model.provider]} key found. Set ${ENV_KEYS[st.model.provider]} or run ${bold('/key ' + st.model.provider)}.\n`);
	}

	while (true) {
		const line = (await ask(`${bold('›')} `)).trim();
		if (!line) { continue; }
		if (line.startsWith('!')) {
			await shell(line.slice(1), st.root, 600_000, undefined, true);
			continue;
		}
		if (line.startsWith('/')) {
			const [cmd, ...rest] = line.slice(1).split(/\s+/);
			const arg = rest.join(' ');
			if (cmd === 'exit' || cmd === 'quit') { rl.close(); return; }
			else if (cmd === 'help') { console.log(HELP); }
			else if (cmd === 'clear') { st.history = []; console.log(dim('  new conversation')); }
			else if (cmd === 'yes') { st.yes = !st.yes; console.log(dim(`  auto-approve ${st.yes ? 'on' : 'off'}`)); }
			else if (cmd === 'mode') {
				if (['agent', 'plan', 'ask'].includes(arg)) { st.mode = arg as Mode; console.log(dim(`  mode: ${st.mode}`)); }
				else { console.log(dim('  /mode agent|plan|ask')); }
			} else if (cmd === 'model') {
				const n = Number(arg);
				if (n >= 1 && n <= PRESETS.length) {
					st.model = PRESETS[n - 1];
					writeJson(CFG_FILE, { ...readJson(CFG_FILE), model: st.model });
					console.log(dim(`  model: ${st.model.label}`));
				} else {
					PRESETS.forEach((m, i) => console.log(`  ${i + 1}. ${m.label} ${dim(m.provider)}${m.id === st.model.id ? ' ' + green('●') : ''}`));
				}
			} else if (cmd === 'key') {
				await saveKey(arg as ProviderKind, ask);
			} else {
				console.log(dim(`  unknown command /${cmd} (try /help)`));
			}
			continue;
		}
		abort = new AbortController();
		try {
			await runTurn(st, line, ask, abort.signal);
		} catch (e: any) {
			if (e?.name !== 'AbortError') { console.log(red(`\n  ${e?.message ?? e}`)); }
		} finally {
			abort = undefined;
		}
		console.log();
	}
}

async function saveKey(provider: ProviderKind, ask: (q: string) => Promise<string>): Promise<void> {
	if (!ENV_KEYS[provider] || provider === 'custom') { console.log(dim('  /key anthropic|openai|gemini|mistral|openrouter')); return; }
	const key = (await ask(`  ${PROVIDER_LABELS[provider]} API key: `)).trim();
	if (!key) { return; }
	writeJson(CRED_FILE, { ...readJson(CRED_FILE), [provider]: key }, true);
	console.log(dim(`  saved to ${CRED_FILE}`));
}

// ---- entry ----------------------------------------------------------------------------------

export async function main(argv: string[]): Promise<number> {
	const args = [...argv];
	const flag = (name: string) => { const i = args.indexOf(name); if (i === -1) { return false; } args.splice(i, 1); return true; };
	const opt = (name: string) => { const i = args.indexOf(name); if (i === -1) { return undefined; } const v = args[i + 1]; args.splice(i, 2); return v; };

	if (flag('--version') || flag('-v')) { console.log(VERSION); return 0; }
	if (flag('--help') || flag('-h')) {
		console.log(`product-agent ${VERSION}\n\nUsage:\n  product-agent                 interactive session\n  product-agent -p "<task>"     run one task and exit\n  product-agent key <provider>  save an API key\n\nOptions:\n  --mode agent|plan|ask   --model <id>   --provider <name>   --base-url <url>\n  --yes                   approve commands and deletes automatically\n  --cwd <dir>             project folder (default: current folder)\n${HELP}`);
		return 0;
	}
	const root = path.resolve(opt('--cwd') ?? process.cwd());
	const st: State = { root, model: pickDefaultModel(), mode: 'agent', yes: flag('--yes') || flag('-y'), history: [] };
	const mode = opt('--mode'); if (mode && ['agent', 'plan', 'ask'].includes(mode)) { st.mode = mode as Mode; }
	const modelId = opt('--model'); const provider = opt('--provider') as ProviderKind | undefined; const baseUrl = opt('--base-url');
	if (modelId) { st.model = PRESETS.find(m => m.id === modelId) ?? { id: modelId, label: modelId, provider: provider ?? st.model.provider }; }
	if (provider) { st.model = { ...st.model, provider }; }
	if (baseUrl) { st.model = { ...st.model, baseUrl }; }

	if (args[0] === 'key') {
		const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
		await saveKey(args[1] as ProviderKind, q => new Promise(r => rl.question(q, r)));
		rl.close();
		return 0;
	}

	const prompt = opt('-p') ?? opt('--print');
	if (prompt !== undefined) {
		const ac = new AbortController();
		process.on('SIGINT', () => ac.abort());
		try {
			await runTurn(st, prompt, async q => { process.stdout.write(q + 'n (use --yes to allow)\n'); return 'n'; }, ac.signal);
			return 0;
		} catch (e: any) {
			console.error(red(e?.message ?? String(e)));
			return 1;
		}
	}
	await interactive(st);
	return 0;
}

if (require.main === module) {
	main(process.argv.slice(2)).then(code => process.exit(code));
}
