/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Product. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Optional embeddings for the codebase index (OpenAI, Gemini or Ollama).
// Vectors are cached on disk by content hash so unchanged code is never embedded twice.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_BASE_URLS, ProviderKind } from './providers';

export interface EmbeddingConfig { provider: 'off' | 'openai' | 'gemini' | 'ollama'; model?: string; baseUrl?: string }

const DEFAULT_MODELS: Record<string, string> = {
	openai: 'text-embedding-3-small',
	gemini: 'gemini-embedding-001',
	ollama: 'nomic-embed-text',
};

export function hashText(s: string): string {
	return crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
}

export function cosine(a: Float32Array, b: Float32Array): number {
	let dot = 0, na = 0, nb = 0;
	for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
	return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export class Embedder {
	private cache = new Map<string, Float32Array>();
	private dirty = false;
	private readonly cacheFile: string;

	constructor(readonly cfg: EmbeddingConfig, private readonly apiKey: string | undefined, cacheDir: string) {
		this.cacheFile = path.join(cacheDir, `embeddings-${cfg.provider}-${(cfg.model ?? DEFAULT_MODELS[cfg.provider] ?? '').replace(/[^\w.-]/g, '_')}.json`);
		try {
			const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) as Record<string, string>;
			for (const [k, v] of Object.entries(raw)) { this.cache.set(k, new Float32Array(Buffer.from(v, 'base64').buffer.slice(0))); }
		} catch { /* no cache yet */ }
	}

	get model(): string { return this.cfg.model ?? DEFAULT_MODELS[this.cfg.provider]; }

	get(hash: string): Float32Array | undefined { return this.cache.get(hash); }

	/** Embeds the texts whose hashes are not cached yet, in batches. */
	async ensure(items: { hash: string; text: string }[], signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<void> {
		const todo = items.filter(i => !this.cache.has(i.hash));
		const unique = [...new Map(todo.map(i => [i.hash, i])).values()];
		for (let i = 0; i < unique.length; i += 64) {
			if (signal?.aborted) { break; }
			const batch = unique.slice(i, i + 64);
			const vecs = await this.embed(batch.map(b => b.text.slice(0, 6000)), signal);
			batch.forEach((b, j) => { if (vecs[j]) { this.cache.set(b.hash, vecs[j]); } });
			this.dirty = true;
			onProgress?.(Math.min(i + 64, unique.length), unique.length);
		}
		this.save();
	}

	async embedQuery(text: string): Promise<Float32Array | undefined> {
		return (await this.embed([text]))[0];
	}

	private async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
		const { provider } = this.cfg;
		if (provider === 'ollama') {
			const base = (this.cfg.baseUrl || DEFAULT_BASE_URLS.ollama).replace(/\/v1\/?$/, '').replace(/\/$/, '');
			const res = await fetch(`${base}/api/embed`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: this.model, input: texts }) });
			if (!res.ok) { throw new Error(`Ollama embeddings ${res.status}: ${(await res.text()).slice(0, 200)}`); }
			return ((await res.json() as any).embeddings ?? []).map((v: number[]) => Float32Array.from(v));
		}
		const base = (this.cfg.baseUrl || DEFAULT_BASE_URLS[provider as ProviderKind]).replace(/\/$/, '');
		const res = await fetch(`${base}/embeddings`, {
			method: 'POST', signal,
			headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey ?? ''}` },
			body: JSON.stringify({ model: this.model, input: texts }),
		});
		if (!res.ok) { throw new Error(`${provider} embeddings ${res.status}: ${(await res.text()).slice(0, 200)}`); }
		const data = ((await res.json() as any).data ?? []) as { index: number; embedding: number[] }[];
		const out: Float32Array[] = [];
		for (const d of data) { out[d.index ?? out.length] = Float32Array.from(d.embedding); }
		return out;
	}

	save(): void {
		if (!this.dirty) { return; }
		try {
			fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
			const obj: Record<string, string> = {};
			for (const [k, v] of this.cache) { obj[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64'); }
			fs.writeFileSync(this.cacheFile, JSON.stringify(obj));
			this.dirty = false;
		} catch { /* best effort */ }
	}
}

/** Blends lexical and vector scores (both normalised to 0..1). */
export function blend(lexical: Map<number, number>, vector: Map<number, number>, wLex = 0.45): Map<number, number> {
	const maxL = Math.max(1e-9, ...lexical.values());
	const out = new Map<number, number>();
	for (const [id, s] of lexical) { out.set(id, wLex * (s / maxL)); }
	for (const [id, s] of vector) { out.set(id, (out.get(id) ?? 0) + (1 - wLex) * Math.max(0, s)); }
	return out;
}
