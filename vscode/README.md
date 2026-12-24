# Playwright BDD

Gherkin step navigation for [Playwright BDD](https://github.com/vitalets/playwright-bdd) TypeScript projects. Jump from a `.feature` step to its `Given`, `When` or `Then` definition, see every definition that matches a step in the BDD panel, and run or debug a scenario or a whole feature from the editor gutter, with breakpoints in `.feature` files.

This is the VS Code version of the [Playwright BDD plugin for OpenIDEA](https://github.com/hakanngul/openidea-playwright-bdd). The step matching, the panel's data, the formatter and the run reports are the plugin's own Rust code, compiled to WebAssembly and shared with it.

## Features

- **Go to Definition** on a feature step opens the TypeScript step definition at its line. A step that matches more than one definition lists all of them.
- **Step markers:** a navigation icon in the gutter of each matched step; its hover links to the definition.
- **Run icons in the gutter:** every `Feature:`, `Scenario:` and `Scenario Outline:` line of a feature under a `playwright.config.*` is a test of VS Code's Testing API. Click the icon to run it; right-click it for **Run Test** and **Debug Test**. The icon shows passed or failed after a run, and the same tests are listed in the Test Explorer. A run is `npx bddgen` and then `npx playwright test --grep …` in the folder of the nearest `playwright.config.*`.
- **Debugging with breakpoints:** click in the gutter of a step line to set a breakpoint, then choose **Debug Test**. Playwright runs under VS Code's built-in JavaScript debugger (one worker, no test timeout) and stops at that step; breakpoints in step definitions work too.
- **Run CodeLens** (off by default): set `playwrightBdd.codeLens` to show **▶ Run** text above features and scenarios as well.
- **Run terminal:** the output of each run is written to a terminal that shows colours. Every scenario and every step is printed: a passed step in green (`✓`), a failed step in red (`✘`). Stopping the terminal, pressing Ctrl+C in it, or closing it stops Playwright and every process it started.
- **Step colours after a run:** the steps of the scenarios that ran are painted green when they passed and red when they failed, from the Playwright JSON report.
- **BDD panel** (activity bar): the feature tree with each step's definitions. Click a definition to open it at its line, or use the ▶ buttons to run a scenario or a feature.
- **Formatting** of `.feature` files: two-space indentation by section, aligned data tables, at most one blank line in a row, and doc strings kept as written. English and Turkish keywords are both recognised.
- **Packages:** steps declared in installed npm packages (a shared step library in `node_modules`) are found through `package.json` entry points and relative imports, also next to the project's own steps. A package definition is used only for a step that no project definition matches.
- **Patterns:** Cucumber Expressions (`{string}`, `{int}`, …) and regular expression literals are matched against the Gherkin text.

## Requirements

- VS Code 1.90 or later. Built and tested on VS Code 1.90.2; debugging with feature breakpoints also checked on 1.151.0; not tested in VSCodium or Cursor.
- A Playwright BDD project with a `playwright.config.*` file and step definitions, installed with npm. Node.js and `npx` must be on the `PATH`.
- Running and debugging scenarios needs a trusted workspace (see Workspace Trust below). Navigation, the markers, the panel and the formatter work in any workspace.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `playwrightBdd.codeLens` | `false` | Shows **▶ Run** / **▶ Run Feature** text above scenarios and features. |
| `playwrightBdd.formatOnSave` | `true` | Formats `.feature` files with the plugin's formatter when a format command runs. When off, Format Document leaves `.feature` files unchanged. |

## Commands

| Command | Description |
| --- | --- |
| Playwright BDD: Open BDD Panel | Shows the BDD panel |
| Playwright BDD: Refresh Step Index | Rebuilds the step index after step definitions change (also the panel's ↻ button) |
| Playwright BDD: Run Scenario | Runs one scenario (used by the optional ▶ Run lenses) |
| Playwright BDD: Run Feature | Runs every scenario of a feature (used by the ▶ Run Feature lens) |

Run Scenario and Run Feature are hidden from the Command Palette; they take the feature and the name from the lens or the panel. To run from the keyboard, use VS Code's **Test: Run Test at Cursor** and **Test: Debug Test at Cursor**.

## Usage

1. Open a Playwright BDD project and a `.feature` file.
2. Put the cursor on a step and press `F12` (Go to Definition), or click the step's gutter marker.
3. Click the run icon next to a `Scenario:` or `Feature:` line (right-click for Run or Debug), use the Test Explorer, or use the ▶ buttons in the BDD panel. The output appears in the **Playwright BDD** terminal and in the test results.
4. To debug, set a breakpoint on a step line and choose **Debug Test**.

## Formatting

To format `.feature` files, choose **Playwright BDD** as the formatter for Gherkin: run **Format Document** once and pick it, or set `"[gherkin]": { "editor.defaultFormatter": "testfly.playwright-bdd" }` in your settings. Format on save also needs `"[gherkin]": { "editor.formatOnSave": true }`. The `playwrightBdd.formatOnSave` setting turns the formatter off without changing those settings.

## Workspace Trust

In an untrusted workspace the extension still provides navigation, markers, the panel and formatting, but it does not start Node.js or Playwright. Running a scenario then offers to open **Manage Workspace Trust**.

## Installing alongside Cucumber Java

The Cucumber Java extension for VS Code uses the same language id (`gherkin`) and Gherkin grammar, so both can be installed together without errors. Things that appear twice on a feature file:

- **Run actions:** Cucumber Java adds its own run actions to scenarios; this extension's text lenses are off unless `playwrightBdd.codeLens` is set.
- **Formatting:** both register a Gherkin formatter. VS Code asks which one to use; pick one as the default formatter for Gherkin.
- **Hover, completion, diagnostics, symbols and code actions** on feature files come from Cucumber Java; this extension does not provide them.

## Differences from the OpenIDEA plugin

- **Run windows:** OpenIDEA lists each Playwright folder as a Run window configuration. In VS Code the folder is picked for you: the nearest `playwright.config.*` above the feature file.
- **Panel location:** the BDD panel is in the activity bar, since VS Code does not offer the right-hand panel that OpenIDEA uses.
- **Step colours in the terminal:** Playwright is run with `FORCE_COLOR=1` so its own lines are coloured; the plain step lines written by the step reporter are coloured by the extension.
- **Formatting on save:** the setting is the same; VS Code's own format-on-save and default-formatter settings decide when it runs.

## Debugging notes

- Only step lines take a breakpoint. One set on any other line of a feature (Feature, Scenario, tag, comment, blank, Examples or table line) is removed at once, so the run icon stays free. Debug is in the run icon's context menu.
- The debugger needs a source map from the generated spec to the feature. With `sourceMaps: true` in `defineBddConfig`, `bddgen` writes it. Without it, a debug run adds one to the generated spec from the line table `bddgen` writes there.
- A feature reached through a symbolic link may not bind its breakpoints: the debugger matches files by path.
- A breakpoint in a feature stops at its step; a `Background` step stops once for each scenario.
- **A breakpoint on a `Scenario Outline` step stops only for the first example.** The debugger binds one line of generated code per feature line. To stop for every example, put the breakpoint in the step definition.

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
npm run package        # playwright-bdd-0.2.0.vsix
```

The engine is `engine/`: it includes the plugin's `src/` modules by path (`gherkin.rs`, `pattern.rs`, `ts_steps.rs`, `format.rs`, `results.rs`, `package_paths.rs`, `generated.rs`) and `features.rs` mirrors the editor logic of `src/lib.rs`. `cargo test --manifest-path engine/Cargo.toml` checks the mirror. The plugin's own tests run with `cargo test` in the repository root.

Set `PLAYWRIGHT_BDD_NODE_MODULES` to a folder with installed packages to run the integration test that starts a real scenario.

## License

Licensed under the [Apache License 2.0](LICENSE).
