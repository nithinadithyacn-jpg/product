/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Provider-neutral chat types plus two wire adapters:
//  - Anthropic Messages API
//  - OpenAI-compatible Chat Completions (OpenAI, Gemini, Ollama, OpenRouter, Groq, LM Studio, ...)

export type ProviderKind = 'anthropic' | 'openai' | 'gemini' | 'mistral' | 'ollama' | 'openrouter' | 'custom';

export interface ModelInfo {
	id: string;          // id sent to the API
	label: string;       // shown in the picker
	provider: ProviderKind;
	baseUrl?: string;    // override the provider's default endpoint
	maxTokens?: number;
}

export interface ToolCall {
	id: string;
	name: string;
	input: any;
}

export interface ToolResult {
	id: string;
	name: string;
	content: string;
	isError?: boolean;
}

export interface ImageInput {
	mediaType: string; // image/png, image/jpeg, image/gif, image/webp
	data: string;      // base64, no data: prefix
}

export type ChatMessage =
	| { role: 'user'; content: string; images?: ImageInput[] }
	| { role: 'assistant'; text: string; toolCalls: ToolCall[] }
	| { role: 'tool'; results: ToolResult[] };

export interface ToolSpec {
	name: string;
	description: string;
	parameters: object; // JSON schema
}

export interface ChatRequest {
	model: ModelInfo;
	apiKey: string | undefined;
	system: string;
	messages: ChatMessage[];
	tools?: ToolSpec[];
	signal?: AbortSignal;
	onText?: (delta: string) => void;
	maxTokens?: number;
}

export interface ChatResponse {
	text: string;
	toolCalls: ToolCall[];
	stopReason: string;
}

export const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
	anthropic: 'https://api.anthropic.com',
	openai: 'https://api.openai.com/v1',
	gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
	mistral: 'https://api.mistral.ai/v1',
	ollama: 'http://localhost:11434/v1',
	openrouter: 'https://openrouter.ai/api/v1',
	custom: 'http://localhost:8080/v1',
};

export const PROVIDER_LABELS: Record<ProviderKind, string> = {
	anthropic: 'Anthropic (Claude)',
	openai: 'OpenAI',
	gemini: 'Google Gemini',
	mistral: 'Mistral',
	ollama: 'Ollama (local)',
	openrouter: 'OpenRouter',
	custom: 'Custom OpenAI-compatible',
};

export function providerNeedsKey(kind: ProviderKind): boolean {
	return kind !== 'ollama' && kind !== 'custom';
}

export class ProviderError extends Error {
	constructor(message: string, readonly status?: number) {
		super(message);
	}
}

export async function streamChat(req: ChatRequest): Promise<ChatResponse> {
	if (providerNeedsKey(req.model.provider) && !req.apiKey) {
		throw new ProviderError(`No API key set for ${PROVIDER_LABELS[req.model.provider]}. Run "Product AI: Set API Key".`);
	}
	return req.model.provider === 'anthropic' ? streamAnthropic(req) : streamOpenAI(req);
}

// ---------------------------------------------------------------------------
// Server-sent events

export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) { break; }
			buffer += decoder.decode(value, { stream: true });
			let idx: number;
			while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
				const raw = buffer.slice(0, idx);
				buffer = buffer.slice(idx).replace(/^\r?\n\r?\n/, '');
				const evt = parseSSEBlock(raw);
				if (evt) { yield evt; }
			}
		}
		const tail = parseSSEBlock(buffer);
		if (tail) { yield tail; }
	} finally {
		reader.releaseLock();
	}
}

function parseSSEBlock(raw: string): { event?: string; data: string } | undefined {
	let event: string | undefined;
	const data: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (line.startsWith('event:')) { event = line.slice(6).trim(); }
		else if (line.startsWith('data:')) { data.push(line.slice(5).replace(/^ /, '')); }
	}
	return data.length ? { event, data: data.join('\n') } : undefined;
}

async function postJSON(url: string, headers: Record<string, string>, body: object, signal?: AbortSignal): Promise<Response> {
	let res: Response;
	try {
		res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
	} catch (e: any) {
		if (e?.name === 'AbortError') { throw e; }
		throw new ProviderError(`Could not reach ${new URL(url).host}: ${e?.message ?? e}`);
	}
	if (!res.ok || !res.body) {
		const text = await res.text().catch(() => '');
		let msg = text;
		try { const j = JSON.parse(text); msg = j?.error?.message ?? j?.message ?? text; } catch { /* not JSON */ }
		throw new ProviderError(`${res.status} ${res.statusText}: ${msg.slice(0, 500)}`, res.status);
	}
	return res;
}

function safeParseJSON(s: string): any {
	if (!s.trim()) { return {}; }
	try { return JSON.parse(s); } catch { return { __unparsed: s }; }
}

// ---------------------------------------------------------------------------
// Anthropic

function toAnthropicMessages(messages: ChatMessage[]): any[] {
	const out: any[] = [];
	for (const m of messages) {
		if (m.role === 'user') {
			if (m.images?.length) {
				out.push({ role: 'user', content: [...m.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), { type: 'text', text: m.content }] });
			} else {
				out.push({ role: 'user', content: m.content });
			}
		} else if (m.role === 'assistant') {
			const content: any[] = [];
			if (m.text) { content.push({ type: 'text', text: m.text }); }
			for (const c of m.toolCalls) { content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input ?? {} }); }
			if (content.length) { out.push({ role: 'assistant', content }); }
		} else {
			out.push({
				role: 'user',
				content: m.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: r.isError || undefined })),
			});
		}
	}
	// Anthropic requires alternating roles; merge consecutive user turns.
	const merged: any[] = [];
	for (const m of out) {
		const prev = merged[merged.length - 1];
		if (prev && prev.role === m.role) {
			const toBlocks = (c: any) => typeof c === 'string' ? [{ type: 'text', text: c }] : c;
			prev.content = [...toBlocks(prev.content), ...toBlocks(m.content)];
		} else {
			merged.push(m);
		}
	}
	return merged;
}

async function streamAnthropic(req: ChatRequest): Promise<ChatResponse> {
	const base = (req.model.baseUrl || DEFAULT_BASE_URLS.anthropic).replace(/\/$/, '');
	const body: any = {
		model: req.model.id,
		max_tokens: req.maxTokens ?? req.model.maxTokens ?? 16000,
		system: req.system,
		messages: toAnthropicMessages(req.messages),
		stream: true,
	};
	if (req.tools?.length) {
		body.tools = req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
	}
	const res = await postJSON(`${base}/v1/messages`, {
		'x-api-key': req.apiKey ?? '',
		'anthropic-version': '2023-06-01',
	}, body, req.signal);

	let text = '';
	let stopReason = 'end_turn';
	const blocks = new Map<number, { type: string; id?: string; name?: string; json: string }>();
	for await (const evt of readSSE(res.body!)) {
		const d = safeParseJSON(evt.data);
		switch (d.type) {
			case 'content_block_start': {
				const b = d.content_block;
				blocks.set(d.index, { type: b.type, id: b.id, name: b.name, json: '' });
				if (b.type === 'text' && b.text) { text += b.text; req.onText?.(b.text); }
				break;
			}
			case 'content_block_delta': {
				const b = blocks.get(d.index);
				if (d.delta?.type === 'text_delta') { text += d.delta.text; req.onText?.(d.delta.text); }
				else if (d.delta?.type === 'input_json_delta' && b) { b.json += d.delta.partial_json; }
				break;
			}
			case 'message_delta':
				if (d.delta?.stop_reason) { stopReason = d.delta.stop_reason; }
				break;
			case 'error':
				throw new ProviderError(d.error?.message ?? 'Anthropic stream error');
		}
	}
	const toolCalls: ToolCall[] = [...blocks.entries()]
		.sort((a, b) => a[0] - b[0])
		.filter(([, b]) => b.type === 'tool_use')
		.map(([, b]) => ({ id: b.id!, name: b.name!, input: safeParseJSON(b.json) }));
	return { text, toolCalls, stopReason };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible

function toOpenAIMessages(system: string, messages: ChatMessage[]): any[] {
	const out: any[] = [{ role: 'system', content: system }];
	for (const m of messages) {
		if (m.role === 'user') {
			if (m.images?.length) {
				out.push({ role: 'user', content: [{ type: 'text', text: m.content }, ...m.images.map(i => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))] });
			} else {
				out.push({ role: 'user', content: m.content });
			}
		} else if (m.role === 'assistant') {
			const msg: any = { role: 'assistant', content: m.text || null };
			if (m.toolCalls.length) {
				msg.tool_calls = m.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } }));
			}
			out.push(msg);
		} else {
			for (const r of m.results) { out.push({ role: 'tool', tool_call_id: r.id, content: r.content }); }
		}
	}
	return out;
}

async function streamOpenAI(req: ChatRequest): Promise<ChatResponse> {
	const base = (req.model.baseUrl || DEFAULT_BASE_URLS[req.model.provider]).replace(/\/$/, '');
	const body: any = {
		model: req.model.id,
		messages: toOpenAIMessages(req.system, req.messages),
		stream: true,
	};
	if (req.tools?.length) {
		body.tools = req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
	}
	const headers: Record<string, string> = {};
	if (req.apiKey) { headers['authorization'] = `Bearer ${req.apiKey}`; }
	if (req.model.provider === 'openrouter') { headers['x-title'] = 'Product'; }
	const res = await postJSON(`${base}/chat/completions`, headers, body, req.signal);

	let text = '';
	let stopReason = 'stop';
	const calls = new Map<number, { id: string; name: string; args: string }>();
	for await (const evt of readSSE(res.body!)) {
		if (evt.data === '[DONE]') { break; }
		const d = safeParseJSON(evt.data);
		if (d.error) { throw new ProviderError(d.error.message ?? JSON.stringify(d.error)); }
		const choice = d.choices?.[0];
		if (!choice) { continue; }
		const delta = choice.delta ?? {};
		if (typeof delta.content === 'string' && delta.content) { text += delta.content; req.onText?.(delta.content); }
		for (const tc of delta.tool_calls ?? []) {
			const i = tc.index ?? 0;
			const cur = calls.get(i) ?? { id: '', name: '', args: '' };
			if (tc.id) { cur.id = tc.id; }
			if (tc.function?.name) { cur.name += tc.function.name; }
			if (tc.function?.arguments) { cur.args += tc.function.arguments; }
			calls.set(i, cur);
		}
		if (choice.finish_reason) { stopReason = choice.finish_reason; }
	}
	const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({
		id: c.id || `call_${i}_${Date.now()}`,
		name: c.name,
		input: safeParseJSON(c.args),
	}));
	return { text, toolCalls, stopReason };
}
