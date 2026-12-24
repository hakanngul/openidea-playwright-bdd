# Playwright BDD

Gherkin step navigation for [Playwright BDD](https://github.com/vitalets/playwright-bdd) TypeScript projects in [OpenIDEA](https://github.com/l0ng-ai/openidea). Jump from a `.feature` step to its `Given`, `When` or `Then` definition, see every definition that matches a step in the BDD panel, and run a scenario from the editor.

## Features

- **Go to definition** on a feature step opens the TypeScript step definition at its line. Steps that match more than one definition show all of them.
- **Definitions from shared packages:** steps declared in installed npm packages (for example a shared step library in `node_modules`) are found through `package.json` entry points and relative imports, also next to the project's own steps. A package definition is used only for a step that no project definition matches.
- **Generated files are ignored:** `bddgen` output (`.features-gen/`, or a file that starts with `// Generated from:`) is not listed as a step definition.
- **Patterns:** Cucumber Expressions (`{string}`, `{int}`, …) and regular expression literals are matched against the Gherkin text.
- **Editor markers:** a line marker on each matched step, a **▶ Run** code lens on each scenario, and a **▶ Run Feature** code lens on the `Feature:` line that runs every scenario of the feature.
- **BDD panel:** the feature tree with each step's definitions. Click a step to open its definition, or use the ▶ buttons to run a scenario or a feature.
- **Run window:** a scenario runs as `npx bddgen && npx playwright test --grep <scenario>` in the Playwright folder, and a feature runs the same way with a `--grep` pattern that selects its scenarios. The output streams into OpenIDEA's Run window. Each finished scenario is printed with its steps, passed steps marked `✓` in green and failed steps `✘` in red.
- **Step colours after a run:** the feature's steps are painted green or red from the Playwright JSON report.

Every Playwright folder in the project (each folder with a `playwright.config.*` file) appears as its own Run window configuration, so a repository with several Playwright projects, such as `examples/api` and `examples/web`, can run each one separately.

## Requirements

- OpenIDEA 1.24 or later (`engines.openidea = "^1.24"`).
- A Playwright BDD project with a `playwright.config.*` file and generated tests (`bddgen`), installed with npm (`npx` on the `PATH`).
- Running scenarios needs the `process:sh` permission (see below). Navigation and the panel work without it.

## Permissions

| Permission | Required | Used for |
| --- | --- | --- |
| `project.read` | Yes (low risk) | Reading feature files, step definitions and `package.json` files in the open project |
| `process:sh` | Optional (high risk) | Running `npx bddgen && npx playwright test` for a scenario or a feature in the Run window |

`process:sh` lets the plugin start a shell, which can run any command on your machine. It is requested only so that a scenario can be run from the editor, and it is limited to the command above. Without it, you can still navigate steps, use the panel and read the step index; you can grant or revoke the permission under **Settings › Plugins › Playwright BDD**.

## Installation

Install **Playwright BDD** from the OpenIDEA marketplace (Settings › Plugins › Available), or download the `.oiplugin` package from the [Releases](https://github.com/hakanngul/openidea-playwright-bdd/releases) page and choose **Install Plugin from Package File…**.

## Usage

1. Open a Playwright BDD project and open a `.feature` file.
2. Put the caret on a step and use **Go to Definition** (or <kbd>Cmd</kbd>+click) to open its TypeScript definition.
3. Click **▶ Run** above a scenario, **▶ Run Feature** above the `Feature:` line, or use the ▶ buttons in the BDD panel. The output appears in the Run window.

### Commands

| Command | Description |
| --- | --- |
| Playwright BDD: Open BDD Panel | Shows the BDD panel (also under Tools) |
| Playwright BDD: Refresh Step Index | Rebuilds the step index after step definitions change |

**Playwright BDD: Run Scenario** and **Playwright BDD: Run Feature** are used by the code lenses and are not shown in the command palette.

## Formatting

The plugin provides a Gherkin formatter for `.feature` files: two-space indentation by section, aligned data tables, at most one blank line in a row, and doc strings kept as written. English and Turkish keywords are both recognised. The plugin setting **Format .feature files** (`formatOnSave`, on by default) turns the formatter off: when it is off, the formatter returns no changes. OpenIDEA runs a plugin's formatter only when it is chosen as the formatter for Gherkin in the IDE's language settings, and it reformats on save only when the IDE's own format-on-save option (Reformat code on save) is on. The plugin setting cannot start either of those.

## Limitations

- TypeScript step definitions only (`Given`, `When`, `Then`, `And`, `But` calls from playwright-bdd or `@cucumber/cucumber`). Java steps are handled by the separate **Cucumber Java** plugin.
- Gherkin keywords in English and Turkish are recognised.
- A scenario's steps appear in the Run window only up to the step that ran; steps after a failure are not printed.
- Runs use the Playwright folder's own configuration and need Node.js and the project's dependencies installed.

## Development

```sh
cargo test                  # unit tests
openidea-plugin build       # wasm32-wasip2 release build and checks
openidea-plugin link .      # link the folder into OpenIDEA; use Reload from Disk after each build
openidea-plugin check       # validate the package the way OpenIDEA will install it
```

### Project layout

| Path | Contents |
| --- | --- |
| `src/lib.rs` | `Plugin` implementation, providers, the Run window integration, tests |
| `src/gherkin.rs` | Gherkin parser (English and Turkish keywords) |
| `src/ts_steps.rs` | TypeScript step definition scanner |
| `src/pattern.rs` | Cucumber Expression and regular expression matching |
| `src/packages.rs` | Step definitions in installed npm packages |
| `src/generated.rs` | Recognising `bddgen` output |
| `src/results.rs` | Reads Playwright JSON reports for step colours |
| `src/format.rs` | Gherkin formatter for Format Document and format on save |
| `web/` | The BDD panel page |

## License

Licensed under the [Apache License 2.0](LICENSE).
