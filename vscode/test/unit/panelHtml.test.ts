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

test('the Run buttons are quiet icon buttons in the theme, with a visible focus ring', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  assert.match(style, /button\.run\.run \{[^}]*background: transparent;/, 'no filled background');
  assert.match(style, /button\.run\.run \{[^}]*color: var\(--vscode-testing-iconPassed/, 'a muted green from the theme');
  assert.match(style, /button\.run\.run:hover \{[^}]*var\(--vscode-toolbar-hoverBackground/, 'the toolbar hover colour');
  assert.match(style, /button\.run\.run:focus-visible \{[^}]*var\(--vscode-focusBorder/, 'a keyboard focus ring');
});

test('the Run button override comes after the theme and out-specifies the page\'s button.run rules', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  const theme = html.indexOf(':root {\n  --openidea-bg');
  const override = html.indexOf('button.run.run {');
  assert.ok(theme > 0 && override > theme, 'the override is in the injected style, after the theme');
  // The page's own <style> comes after the injected one, so the override needs a higher specificity:
  // button.run.run (0,2,1) beats button.run (0,1,1), and its hover (0,3,1) beats button.run:hover (0,2,1).
  assert.ok(html.indexOf('button.run:hover {') > override, 'the page style comes later in the document');
  assert.ok(html.includes('button.run.run:hover {'));
});

test('the page itself is unchanged apart from the inserted parts', () => {
  const html = renderPanelHtml(template, 'vscode-webview://x', 'N');
  assert.ok(html.includes("if (api) api.onMessage(onReply);"));
  assert.ok(html.includes("send({ type: 'tree' });"));
});

test('a page without a script to attach to is refused', () => {
  assert.throws(() => renderPanelHtml('<html></html>', 'x', 'N'), /no <head>/);
});
