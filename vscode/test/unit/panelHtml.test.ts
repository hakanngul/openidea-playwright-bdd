// Unit tests for the panel page: the plugin's web/index.html gets the VS Code theme, the host bridge
// and a content security policy, and its own script keeps working. Run with `npm run test:unit`.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { contentSecurityPolicy, renderPanelHtml } from '../../src/panelHtml';

const root = path.resolve(__dirname, '..', '..', '..');
const template = fs.readFileSync(path.join(root, '..', 'web', 'index.html'), 'utf8');

test('the page gets a content security policy that allows only its nonce-marked scripts', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'NONCE123');
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy('vscode-webview://x', 'NONCE123')}">`));
  assert.ok(html.includes("script-src 'nonce-NONCE123'"));
  assert.equal(html.match(/<script nonce="NONCE123">/g)?.length, 2, 'the bridge and the page script both carry the nonce');
  assert.ok(!/<script>/.test(html), 'no script is left without a nonce');
});

test('the host bridge is defined before the page script that uses window.openidea', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  const bridge = html.indexOf('window.openidea = {');
  const page = html.indexOf("var api = window.openidea;");
  assert.ok(bridge > 0 && page > bridge, 'the bridge comes first');
  assert.ok(html.includes('acquireVsCodeApi()'));
});

test('the page colours come from the VS Code theme', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  assert.ok(html.includes('--openidea-bg: var(--vscode-sideBar-background);'));
  assert.ok(html.includes('--openidea-font-mono: var(--vscode-editor-font-family);'));
});

test('the page itself is unchanged apart from the inserted parts', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  assert.ok(html.includes("if (api) api.onMessage(onReply);"));
  assert.ok(html.includes("send({ type: 'tree' });"));
});

test('a page without a script to attach to is refused', () => {
  assert.throws(() => renderPanelHtml('<html></html>', 'x', 'N'), /no <head>/);
});
