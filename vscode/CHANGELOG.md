# Changelog

## 0.2.0

- Run icons in the editor gutter for features and scenarios, through VS Code's Testing API: Run and Debug in the icon's context menu, pass and fail icons, and the Test Explorer. Runs started from the panel or a lens report their results there too.
- Debugging with VS Code's JavaScript debugger, and breakpoints in `.feature` files (language ids `gherkin` and `cucumber`) that stop at the step. Only step lines keep a breakpoint.
- The ▶ Run text lenses are now off by default; `playwrightBdd.codeLens` turns them on.

## 0.1.1

- First VS Code release of Playwright BDD, a port of the OpenIDEA plugin of the same name. The step matching, pattern, results, formatting and package-path code is the plugin's own Rust code, compiled to WebAssembly and shared with the plugin's sources.
- Gherkin language (`.feature`, English and Turkish keywords) with a TextMate grammar.
- Go to Definition from a feature step to its TypeScript `Given`, `When`, `Then` definition, with every matching definition; step definitions in installed npm packages.
- Gutter markers on matched steps, linking to their definitions.
- ▶ Run Feature and ▶ Run lenses. Scenarios run with `npx bddgen` and then `npx playwright test --grep`, in the Playwright folder that holds the nearest `playwright.config.*`.
- Runs open in a **Playwright BDD** terminal with colours: every scenario and step is printed, passed steps in green and failed steps in red. Stopping the terminal, Ctrl+C in it, or closing it stops the whole process tree.
- Steps are painted green or red after a run, from the Playwright JSON report.
- BDD panel in the activity bar: the feature tree with each step's definitions, a click that opens a definition, and the Run buttons. It shows the plugin's own page.
- Formatting of `.feature` files, controlled by the `playwrightBdd.formatOnSave` setting.
- Workspace Trust: navigation and formatting work in any workspace; running Playwright needs a trusted workspace.
- Commands: Open BDD Panel, Refresh Step Index, and the Run Scenario and Run Feature commands used by the lenses.
