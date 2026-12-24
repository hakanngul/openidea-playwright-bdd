// Turns the plugin's web/index.html (copied to dist/panel.html) into the page of the VS Code webview:
// the VS Code theme for the page's colour variables, the host bridge that the page's script uses as
// `window.openidea`, and a content security policy that allows only those scripts.

const BRIDGE = `(function () {
  var vscode = acquireVsCodeApi();
  window.openidea = {
    postMessage: function (text) { vscode.postMessage(String(text)); },
    onMessage: function (callback) {
      window.addEventListener('message', function (event) {
        if (typeof event.data === 'string') callback(event.data);
      });
    }
  };
})();`;

/** Maps the page's colour variables (`--openidea-*`) to the theme's colours. */
export const THEME = `:root {
  --openidea-bg: var(--vscode-sideBar-background);
  --openidea-bg-elevated: var(--vscode-editorWidget-background);
  --openidea-fg: var(--vscode-sideBar-foreground, var(--vscode-foreground));
  --openidea-fg-muted: var(--vscode-descriptionForeground);
  --openidea-border: var(--vscode-panel-border);
  --openidea-accent: var(--vscode-focusBorder);
  --openidea-bg-hover: var(--vscode-list-hoverBackground);
  --openidea-font-mono: var(--vscode-editor-font-family);
  --openidea-font-ui: var(--vscode-font-family);
}`;

/**
 * The Run buttons (`button.run` in web/index.html) are filled green blocks in the plugin's page. In
 * VS Code they are quiet icon buttons: a small green play glyph, no fill, the toolbar hover colour,
 * and a focus ring for the keyboard. The page's own <style> comes after this one, so the selector
 * repeats the class to out-specify its `button.run` rules.
 */
export const RUN_BUTTONS = `button.run.run {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin: 0;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  color: var(--vscode-testing-iconPassed, #3fb950);
  font-size: 9px;
  line-height: 1;
}
button.run.run:hover {
  background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2));
  filter: none;
}
button.run.run:active {
  background: var(--vscode-toolbar-activeBackground, rgba(128, 128, 128, 0.3));
}
button.run.run:focus-visible {
  outline: 1px solid var(--vscode-focusBorder, #0078d4);
  outline-offset: -1px;
}`;

/** The content security policy of the page: its own scripts (by nonce) and the extension's images. */
export function contentSecurityPolicy(cspSource: string, nonce: string): string {
  return [
    "default-src 'none'",
    `img-src ${cspSource} data:`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
}

/** The page with the theme, the bridge and the policy. The page's own script gets the same nonce. */
export function renderPanelHtml(template: string, cspSource: string, nonce: string): string {
  if (!template.includes('<head>') || !template.includes('<script>')) {
    throw new Error('the panel page has no <head> or no script to attach to');
  }
  return template
    .replace('<head>', `<head>\n<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(cspSource, nonce)}">\n<style>${THEME}\n${RUN_BUTTONS}</style>`)
    .replace('<script>', `<script nonce="${nonce}">${BRIDGE}</script>\n<script nonce="${nonce}">`);
}

/** A random nonce for the content security policy. */
export function newNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}
