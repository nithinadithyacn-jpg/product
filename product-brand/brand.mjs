#!/usr/bin/env node
// Applies Product branding on top of upstream VS Code (Code - OSS).
// Re-run after every upstream merge:  node product-brand/brand.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const writeJson = (f, v) => fs.writeFileSync(path.join(root, f), JSON.stringify(v, null, '\t') + '\n');

// ---- product.json -----------------------------------------------------------
const product = readJson('product.json');
const overrides = readJson('product-brand/product.overrides.json');
for (const key of overrides.$remove ?? []) delete product[key];
for (const [k, v] of Object.entries(overrides)) if (!k.startsWith('$')) product[k] = v;

// Drop Microsoft-specific built-in extensions that come from the MS marketplace
product.builtInExtensions = (product.builtInExtensions ?? []).filter(
	(e) => !(overrides.$removeBuiltInExtensions ?? []).includes(e.name)
);
writeJson('product.json', product);

// ---- package.json -----------------------------------------------------------
const pkg = readJson('package.json');
pkg.name = 'product-dev';
pkg.author = { name: 'Product' };
writeJson('package.json', pkg);

console.log(`Branded as "${product.nameLong}" (${product.applicationName})`);
