# Playwright BDD

Gherkin step navigation for [Playwright BDD](https://github.com/vitalets/playwright-bdd) TypeScript projects. Jump from a `.feature` step to its `Given`, `When` or `Then` definition, see every definition that matches a step in the BDD panel, and run a scenario or a whole feature from the editor.

This is the VS Code version of the [Playwright BDD plugin for OpenIDEA](https://github.com/hakanngul/openidea-playwright-bdd). The step matching, the panel's data, the formatter and the run reports are the plugin's own Rust code, compiled to WebAssembly and shared with it.

## Features

- **Go to Definition** on a feature step opens the TypeScript step definition at its line. A step that matches more than one definition lists all of them.
- **Step markers:** a navigation icon in the gutter of each matched step; its hover links to the definition.
- **▶ Run Feature** above the `Feature:` line and **▶ Run** above each scenario. They run `npx bddgen` and then `npx playwright test --grep …` in the Playwright folder that holds the nearest `playwright.config.*`.
- **Run terminal:** the output of each run is written to a terminal that shows colours. Every scenario and every step is printed: a passed step in green (`✓`), a failed step in red (`✘`). Stopping the terminal, pressing Ctrl+C in it, or closing it stops Playwright and every process it started.
- **Step colours after a run:** the steps of the scenarios that ran are painted green when they passed and red when they failed, from the Playwright JSON report.
- **BDD panel** (activity bar): the feature tree with each step's definitions. Click a definition to open it at its line, or use the ▶ buttons to run a scenario or a feature.
- **Formatting** of `.feature` files: two-space indentation by section, aligned data tables, at most one blank line in a row, and doc strings kept as written. English and Turkish keywords are both recognised.
- **Packages:** when the project has no step definitions of its own, steps declared in installed npm packages (a shared step library in `node_modules`) are found through `package.json` entry points and relative imports.
- **Patterns:** Cucumber Expressions (`{string}`, `{int}`, …) and regular expression literals are matched against the Gherkin text.

## Requirements

- VS Code 1.90 or later. Built and tested on VS Code 1.90.2; not tested in VSCodium or Cursor.
- A Playwright BDD project with a `playwright.config.*` file and step definitions, installed with npm. Node.js and `npx` must be on the `PATH`.
- Running scenarios needs a trusted workspace (see Workspace Trust below). Navigation, the markers, the panel and the formatter work in any workspace.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `playwrightBdd.formatOnSave` | `true` | Formats `.feature` files with the plugin's formatter when a format command runs. When off, Format Document leaves `.feature` files unchanged. |

## Commands

| Command | Description |
| --- | --- |
| Playwright BDD: Open BDD Panel | Shows the BDD panel |
| Playwright BDD: Refresh Step Index | Rebuilds the step index after step definitions change (also the panel's ↻ button) |
| Playwright BDD: Run Scenario | Runs one scenario (used by the ▶ Run lenses) |
| Playwright BDD: Run Feature | Runs every scenario of a feature (used by the ▶ Run Feature lens) |

Run Scenario and Run Feature are hidden from the Command Palette; they take the feature and the name from the lens or the panel.

## Usage

1. Open a Playwright BDD project and a `.feature` file.
2. Put the cursor on a step and press `F12` (Go to Definition), or click the step's gutter marker.
3. Click **▶ Run** above a scenario or **▶ Run Feature** above the `Feature:` line, or use the ▶ buttons in the BDD panel. The output appears in the **Playwright BDD** terminal.

## Formatting

To format `.feature` files, choose **Playwright BDD** as the formatter for Gherkin: run **Format Document** once and pick it, or set `"[gherkin]": { "editor.defaultFormatter": "hakanngul.playwright-bdd" }` in your settings. Format on save also needs `"[gherkin]": { "editor.formatOnSave": true }`. The `playwrightBdd.formatOnSave` setting turns the formatter off without changing those settings.

## Workspace Trust

In an untrusted workspace the extension still provides navigation, markers, the panel and formatting, but it does not start Node.js or Playwright. Running a scenario then offers to open **Manage Workspace Trust**.

## Installing alongside Cucumber Java

The Cucumber Java extension for VS Code uses the same language id (`gherkin`) and Gherkin grammar, so both can be installed together without errors. Things that appear twice on a feature file:

- **Run lenses:** both extensions add run lenses to scenarios.
- **Formatting:** both register a Gherkin formatter. VS Code asks which one to use; pick one as the default formatter for Gherkin.
- **Hover, completion, diagnostics, symbols and code actions** on feature files come from Cucumber Java; this extension does not provide them.

## Differences from the OpenIDEA plugin

- **Run windows:** OpenIDEA lists each Playwright folder as a Run window configuration. In VS Code the folder is picked for you: the nearest `playwright.config.*` above the feature file.
- **Panel location:** the BDD panel is in the activity bar, since VS Code does not offer the right-hand panel that OpenIDEA uses.
- **Step colours in the terminal:** Playwright is run with `FORCE_COLOR=1` so its own lines are coloured; the plain step lines written by the step reporter are coloured by the extension.
- **Formatting on save:** the setting is the same; VS Code's own format-on-save and default-formatter settings decide when it runs.

## Limitations

- TypeScript step definitions only (`Given`, `When`, `Then`, `And`, `But` calls from `playwright-bdd` or `@cucumber/cucumber`). Java steps are handled by the Cucumber Java extension.
- A scenario's steps appear in the terminal only up to the step that failed; Playwright stops a scenario there.
- `bddgen` must succeed: a feature with a step that has no definition stops the run before Playwright starts, as it does with Playwright BDD itself.
- Runs use the Playwright folder's own configuration and need the project's dependencies installed.
- Running on Windows has not been tested.

## Development

```sh
npm install
npm run build          # engine (cargo, wasm32-unknown-unknown), panel page, bundle
npm run test:unit      # wasm bridge, run helpers, panel page
npm run test:integration   # VS Code 1.90.2 on a copy of test/fixtures/sample-playwright
npm run package        # playwright-bdd-0.1.1.vsix
```

The engine is `engine/`: it includes the plugin's `src/` modules by path (`gherkin.rs`, `pattern.rs`, `ts_steps.rs`, `format.rs`, `results.rs`, `package_paths.rs`) and `features.rs` mirrors the editor logic of `src/lib.rs`. `cargo test --manifest-path engine/Cargo.toml` checks the mirror. The plugin's own tests run with `cargo test` in the repository root.

Set `PLAYWRIGHT_BDD_NODE_MODULES` to a folder with installed packages to run the integration test that starts a real scenario.

## License

Licensed under the [Apache License 2.0](LICENSE).
