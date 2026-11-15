// Smoke test: runs inside a real Product window (extension host). Launched by .github/workflows/product-smoke.yml.
const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

function mockOpenAI() {
	let n = 0;
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', d => body += d);
		req.on('end', () => {
			if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head></head><body><h1>mock app</h1></body></html>'); return; }
			n++;
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const d = o => `data: ${JSON.stringify(o)}\n\n`;
			if (n === 1) {
				res.end(d({ choices: [{ delta: { content: 'Creating the file.' } }] }) +
					d({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'hi from agent\n' }) } }] } }] }) +
					d({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n');
			} else {
				res.end(d({ choices: [{ delta: { content: 'Done: created hello.txt.' } }] }) + d({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
			}
		});
	});
	return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

async function step(name, fn) {
	const t = Date.now();
	try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t}ms)`); }
	catch (e) { console.log(`  ✕ ${name}: ${e && e.stack || e}`); throw e; }
}

exports.run = async function () {
	console.log('Product smoke test');
	const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
	const ext = vscode.extensions.getExtension('product.product-ai');
	await step('extension is present and activates', async () => { assert.ok(ext, 'product.product-ai not found'); await ext.activate(); });
	await step('commands are registered', async () => {
		const all = await vscode.commands.getCommands(true);
		for (const c of ['productAi.openChat', 'productAi.newChat', 'productAi.inlineEdit', 'productAi.agentsWindow', 'productAi.openBrowser', 'productAi.tab.menu', 'productAi.mcp.show', 'productAi.index.rebuild', 'productAi.runTask']) {
			assert.ok(all.includes(c), `missing command ${c}`);
		}
	});
	await step('Product Dark is the default theme', async () => {
		assert.strictEqual(vscode.workspace.getConfiguration('workbench').get('colorTheme'), 'Product Dark');
	});
	const server = await mockOpenAI();
	const port = server.address().port;
	await step('agent runs a task end to end with a mock model', async () => {
		await vscode.workspace.getConfiguration('productAi').update('models', [{ id: 'mock', label: 'Mock', provider: 'custom', baseUrl: `http://127.0.0.1:${port}/v1` }], vscode.ConfigurationTarget.Global);
		const r = await vscode.commands.executeCommand('productAi.runTask', { prompt: 'create hello.txt' });
		assert.ok(!r.error, `agent error: ${r.error}`);
		assert.strictEqual(fs.readFileSync(path.join(ws, 'hello.txt'), 'utf8'), 'hi from agent\n');
		assert.strictEqual(r.status, 'review');
		assert.deepStrictEqual(r.files.map(f => f.rel), ['hello.txt']);
	});
	await step('reject all reverts the agent\'s file', async () => {
		await vscode.commands.executeCommand('productAi.rejectAll');
		assert.ok(!fs.existsSync(path.join(ws, 'hello.txt')));
	});
	await step('chat and agents views open', async () => {
		await vscode.commands.executeCommand('productAi.openChat');
		await vscode.commands.executeCommand('workbench.view.extension.productAi');
	});
	await step('Agents Window opens and closes', async () => {
		await vscode.commands.executeCommand('productAi.agentsWindow');
		await new Promise(r => setTimeout(r, 1000));
		await vscode.commands.executeCommand('productAi.agentsWindow');
	});
	await step('Product Browser opens a local page', async () => {
		await vscode.commands.executeCommand('productAi.openBrowser', `http://localhost:${port}/`);
		await new Promise(r => setTimeout(r, 1500));
	});
	await step('codebase index builds', async () => {
		fs.writeFileSync(path.join(ws, 'auth.ts'), 'export function refreshAuthToken() { return 1; }\n');
		await vscode.commands.executeCommand('productAi.index.rebuild');
	});
	server.close();
	console.log('Product smoke test passed');
};
