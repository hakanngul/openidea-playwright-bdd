//! Playwright BDD for OpenIDEA: from a Gherkin step to its `Given`/`When`/
//! `Then` definition in a TypeScript project, and running a scenario.
//!
//! A scenario runs in the IDE's own **Run** window: the project's Playwright
//! folders are offered as run configurations (`launch_configurations`), and
//! `host::start_run` streams the output there. When a run ends, its JSON
//! report paints the feature's steps green or red. The BDD window
//! (`web/index.html`) shows the feature tree and the same Run actions.

mod format;
mod generated;
mod gherkin;
mod package_paths;
mod packages;
mod pattern;
mod results;
mod ts_steps;

use openidea_plugin::host::Project;
use format::{FormatSettings, format_feature};
use openidea_plugin::language_features::{CodeLens, FormatOptions, LanguageFeatures};
use openidea_plugin::providers::{Document, LineMarker, Providers};
use openidea_plugin::views::{View, ViewEvent, Viewport, Views};
use openidea_plugin::{
    ConsoleRule, DecorationColors, Error, Event, Invocation, LaunchConfigurations, Location, Plugin,
    PluginLaunchConfiguration, PluginRunConfiguration, Position, Range, StyledDecoration, TextEdit, host,
    register_plugin,
};
use pattern::Pattern;
use regex::Regex;
use results::{StepStatus, TestResult};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const VIEW_BDD: &str = "bdd";
const MAX_TS_FILES: u32 = 4000;
const MAX_FEATURES: u32 = 200;
const MAX_CONFIGS: u32 = 64;
/// What the Run window executes: the generated tests first (`bddgen`, as
/// playwright-bdd needs), then Playwright with the list and JSON reporters and,
/// when the plugin wrote it, the step reporter (`PW_STEP_REPORTER`). `"$@"`
/// receives the arguments the IDE appends to the run, such as `--grep <scenario>`.
const RUN_SCRIPT: &str = "npx bddgen && npx playwright test \"--reporter=list,json${PW_STEP_REPORTER:+,$PW_STEP_REPORTER}\" \"$@\"";

/// The plugin's setting that formats `.feature` files (`settings.schema.json`).
const SETTING_FORMAT_ON_SAVE: &str = "formatOnSave";

/// The step reporter's file name in the plugin folder.
const STEP_REPORTER_FILE: &str = "step-reporter.js";

/// The Playwright reporter behind the scenario lines in the Run window. After
/// each test it prints the scenario, its tags and its steps: `✓` for a passed
/// step, `✘` for a failed one. The console rules colour those lines.
const STEP_REPORTER_SOURCE: &str = r#"'use strict';
// Written by the OpenIDEA "Playwright BDD" plugin. Prints each finished scenario
// with its steps: ✓ for a passed step, ✘ for a failed one.
class ScenarioSteps {
  onTestEnd(test, result) {
    const lines = [''];
    for (const tag of test.tags || []) lines.push('  ' + tag);
    lines.push('  Scenario: ' + test.title);
    for (const step of result.steps) {
      if (step.category !== 'test.step') continue;
      lines.push('    ' + (step.error ? '✘' : '✓') + '  ' + step.title);
    }
    process.stdout.write(lines.join('\n') + '\n');
  }
}
module.exports = ScenarioSteps;
"#;

#[derive(Debug, Clone)]
struct LocatedDef {
    path: String,
    line: u32,
    column: u32,
    pattern: Pattern,
    /// Found in an installed package; used only when no project definition matches.
    fallback: bool,
}

#[derive(Default)]
struct Index {
    root: Option<String>,
    generation: u64,
    defs: Vec<LocatedDef>,
}

/// What a run selects in a feature file.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    /// One scenario, by its name.
    Scenario(String),
    /// Every scenario of the feature, by the feature's name.
    Feature(String),
}

impl Target {
    /// The name as written in the feature, without surrounding spaces.
    fn name(&self) -> &str {
        match self {
            Target::Scenario(name) | Target::Feature(name) => name.trim(),
        }
    }

    /// The `--grep` pattern. Playwright matches it against each test's title path
    /// joined by spaces, such as `[bdd] tests/bdd/orders/siparis.feature.spec.js Shop API (DummyJSON) A profile ...`.
    /// A feature is matched by its spec file's name and its describe segment, so a
    /// feature with the same name in another file is not run.
    fn grep(&self, path: &str) -> String {
        match self {
            Target::Scenario(_) => regex_escape(self.name()),
            Target::Feature(_) => {
                let file = path.rsplit('/').next().unwrap_or(path);
                format!("(^| |/){}\\S* {} ", regex_escape(file), regex_escape(self.name()))
            }
        }
    }
}

/// A scenario or feature started in the Run window and not finished yet.
#[derive(Debug, Clone)]
struct ActiveRun {
    /// The run id the IDE returned; `run-exited` names it.
    id: String,
    /// The run configuration (one per Playwright folder).
    config: String,
    /// The feature file the run belongs to.
    path: String,
    /// The scenario or feature name, for the panel.
    label: String,
    /// The JSON report Playwright writes (`PLAYWRIGHT_JSON_OUTPUT_NAME`).
    report: String,
}

#[derive(Default)]
pub struct Main {
    index: Index,
    /// Runs started and not yet exited.
    runs: Vec<ActiveRun>,
    /// Results of the last finished run, for the panel and the decorations.
    last: Vec<TestResult>,
}

fn is_feature(doc: &Document) -> bool {
    doc.language == "gherkin" || doc.path.ends_with(".feature")
}

/// The step definitions of one project, rebuilt when its files change.
impl Main {
    fn definitions(&mut self, project: &Project) -> Result<&[LocatedDef], Error> {
        let root = project.root()?;
        let generation = project.generation()?;
        if self.index.root.as_deref() == Some(root.as_str()) && self.index.generation == generation {
            return Ok(&self.index.defs);
        }
        let mut files = project.find_files("**/*.ts", MAX_TS_FILES)?;
        files.extend(project.find_files("**/*.js", MAX_TS_FILES)?);
        files.retain(|path| !path.contains("/node_modules/") && !path.contains("/dist/") && !path.ends_with(".d.ts"));
        let (mut defs, imported) = read_definitions(project, &root, &files);
        // A shared step library in an installed package can add steps next to
        // the project's own. The file walk skips node_modules, so follow
        // package entry points.
        for (path, def) in packages::package_definitions(project, &imported) {
            defs.push(LocatedDef { path, line: def.line, column: def.column, pattern: def.pattern, fallback: true });
        }
        self.index = Index { root: Some(root), generation, defs };
        Ok(&self.index.defs)
    }

    /// Starts a scenario or a feature in the Run window: the nearest Playwright
    /// folder's run configuration, with `--grep` for the target.
    fn start_run(&mut self, path: &str, target: &Target) -> Result<(), String> {
        let name = target.name();
        if name.is_empty() {
            return Err(match target {
                Target::Scenario(_) => "This scenario has no name to filter by.".to_owned(),
                Target::Feature(_) => "This feature has no name to filter by.".to_owned(),
            });
        }
        let project = host::project_of(path)
            .or_else(host::invoking_project)
            .ok_or_else(|| "Open the project with the feature file first.".to_owned())?;
        let root = project.root().unwrap_or_default();
        let config = nearest_playwright_config(&project, path)
            .ok_or_else(|| "No playwright.config.* above this feature file.".to_owned())?;
        let id = config_id(&relative_to(&root, dir_of(&config)));
        if self.runs.iter().any(|run| run.config == id) {
            return Err("This Playwright folder is already running. Wait for it to finish.".to_owned());
        }
        let report = report_path(&id).ok_or_else(|| "The plugin directory is not available.".to_owned())?;
        // An empty report first: a run that crashes must not read the previous one.
        let _ = host::fs::write_file(&report, "");
        // The configuration's environment names this file; writing it again keeps it present.
        let _ = write_step_reporter();
        let _ = host::set_console_rules(&console_rules());
        let args = ["--grep".to_owned(), target.grep(path)];
        let run_id = host::start_run(&id, &args, false).map_err(|error| match error {
            Error::Denied(_) => denied_run(),
            other => format!("The run could not be started: {other}"),
        })?;
        self.runs.push(ActiveRun {
            id: run_id,
            config: id,
            path: path.to_owned(),
            label: name.to_owned(),
            report,
        });
        Ok(())
    }

    /// A run in the Run window exited: paints its feature and answers the page.
    fn run_exited(&mut self, run_id: &str, exit: Option<i32>) {
        let Some(position) = self.runs.iter().position(|run| run.id == run_id) else { return };
        let run = self.runs.remove(position);
        let report = host::fs::read_file(&run.report).unwrap_or_default();
        let tests = results::parse(&report);
        let error = results::first_error(&report);
        let passed = tests.iter().filter(|test| test.status == StepStatus::Passed).count();
        let failed = tests.iter().filter(|test| test.status == StepStatus::Failed).count();
        let _ = host::clear_decorations("run");
        let _ = self.decorate(&run.path, &tests);
        let summary: Vec<Value> = tests
            .iter()
            .map(|test| {
                json!({
                    "title": test.title,
                    "status": test.status.as_str(),
                    "steps": test.steps.iter().map(|(title, status)| json!({ "title": title, "status": status.as_str() })).collect::<Vec<_>>(),
                })
            })
            .collect();
        self.last = tests;
        let message = json!({
            "type": "run-result",
            "payload": { "exit": exit, "passed": passed, "failed": failed, "scenario": run.label, "error": error, "tests": summary }
        })
        .to_string();
        let _ = host::post_view_message(VIEW_BDD, &message);
    }

    /// Paints every feature line that the run reported: green when it passed,
    /// red when it failed.
    fn decorate(&self, path: &str, tests: &[TestResult]) -> Result<(), Error> {
        let Some(project) = host::project_of(path) else { return Ok(()) };
        let text = project.read_file(path)?;
        let lines: Vec<&str> = text.lines().collect();
        let mut items = Vec::new();
        for (line, status) in step_statuses(&text, tests) {
            let Some(source) = lines.get(line as usize) else { continue };
            let width = source.encode_utf16().count() as u32;
            let background = match status {
                StepStatus::Passed => "#5fb86526",
                StepStatus::Failed => "#e5576533",
                StepStatus::Skipped => continue,
            };
            items.push(StyledDecoration {
                range: Range::new(Position::new(line, 0), Position::new(line, width)),
                style: String::new(),
                hover: Some(format!("{} · last run", status.as_str())),
                after: None,
                markdown_hover: None,
                colors: Some(DecorationColors { foreground: None, background: Some(background.to_owned()) }),
            });
        }
        host::set_styled_decorations(path, "run", &items)
    }
}

/// The status of each feature step line, matched to the run's scenario and
/// step titles. A run of a whole feature reports every scenario, so each one is
/// matched on its own.
fn step_statuses(text: &str, tests: &[TestResult]) -> Vec<(u32, StepStatus)> {
    let mut out = Vec::new();
    for scenario in gherkin::feature(text).scenarios {
        if scenario.name.is_empty() {
            continue;
        }
        for step in scenario.steps {
            if let Some(status) = scenario_step_status(tests, &scenario.name, &step.text) {
                out.push((step.line, status));
            }
        }
    }
    out
}

/// The tests of one scenario: those with its exact title; else a Scenario
/// Outline's examples, whose titles have the example values in place of the
/// `<placeholder>`s; else the tests whose title contains the name or is part of it.
fn tests_of<'a>(tests: &'a [TestResult], scenario: &str) -> Vec<&'a TestResult> {
    let exact: Vec<&TestResult> = tests.iter().filter(|test| test.title == scenario).collect();
    if !exact.is_empty() {
        return exact;
    }
    if let Some(pattern) = results::placeholder_regex(scenario).and_then(|source| Regex::new(&format!("^{source}$")).ok()) {
        let examples: Vec<&TestResult> = tests.iter().filter(|test| pattern.is_match(&test.title)).collect();
        if !examples.is_empty() {
            return examples;
        }
    }
    tests.iter().filter(|test| test.title.contains(scenario) || scenario.contains(&test.title)).collect()
}

/// The status of one step of a scenario in the reported tests. A Scenario
/// Outline reports one test per example: a failed example fails the step, a
/// passed one passes it.
fn scenario_step_status(tests: &[TestResult], scenario: &str, step: &str) -> Option<StepStatus> {
    let matched = tests_of(tests, scenario);
    let statuses: Vec<StepStatus> = matched.iter().filter_map(|test| results::step_status(test, step)).collect();
    if statuses.contains(&StepStatus::Failed) {
        Some(StepStatus::Failed)
    } else if statuses.contains(&StepStatus::Passed) {
        Some(StepStatus::Passed)
    } else {
        statuses.first().copied()
    }
}

/// The position just after the last character of `text`, in UTF-16 units.
fn end_of(text: &str) -> Position {
    let line = text.matches('\n').count() as u32;
    let column = text.rsplit('\n').next().unwrap_or("").encode_utf16().count() as u32;
    Position::new(line, column)
}

/// Whether `formatOnSave` is on. An unreadable setting counts as on, its default.
fn format_on_save_enabled() -> bool {
    host::setting_bool(SETTING_FORMAT_ON_SAVE).unwrap_or(true)
}

/// The arguments of every Playwright run configuration: `sh -c <RUN_SCRIPT> sh`.
/// The IDE appends the run's own arguments, which reach `"$@"`.
fn run_args() -> Vec<String> {
    vec!["-c".to_owned(), RUN_SCRIPT.to_owned(), "sh".to_owned()]
}

/// The run configuration id for a Playwright folder, relative to the project
/// root (`""` for the root itself): `playwright-root`, `playwright-examples-api`.
fn config_id(relative_dir: &str) -> String {
    let slug: String = relative_dir
        .trim_matches('/')
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    if slug.is_empty() { "playwright-root".to_owned() } else { format!("playwright-{slug}") }
}

/// `path` relative to `root`, without slashes at either end; `path` itself
/// when it is outside `root`.
fn relative_to(root: &str, path: &str) -> String {
    let root = root.trim_end_matches('/');
    let path = path.trim_end_matches('/');
    if path == root {
        return String::new();
    }
    path.strip_prefix(root).and_then(|rest| rest.strip_prefix('/')).unwrap_or(path).to_owned()
}

/// The folder holding `file`, without its trailing slash.
fn dir_of(file: &str) -> &str {
    file.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("")
}

/// Where the configuration's JSON report goes (`PLAYWRIGHT_JSON_OUTPUT_NAME`).
fn report_path(config: &str) -> Option<String> {
    host::fs::plugin_dir().ok().map(|dir| format!("{dir}/{config}.json"))
}

/// Writes the step reporter into the plugin folder and returns its path, or
/// `None` when the folder is not available.
fn write_step_reporter() -> Option<String> {
    let path = format!("{}/{STEP_REPORTER_FILE}", host::fs::plugin_dir().ok()?);
    host::fs::write_file(&path, STEP_REPORTER_SOURCE).ok()?;
    Some(path)
}

/// The environment of a configuration's run: where the JSON report goes and,
/// when it could be written, the step reporter.
fn run_env(config: &str) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Some(report) = report_path(config) {
        env.push(("PLAYWRIGHT_JSON_OUTPUT_NAME".to_owned(), report));
    }
    if let Some(reporter) = write_step_reporter() {
        env.push(("PW_STEP_REPORTER".to_owned(), reporter));
    }
    env
}

/// `--grep` takes a regular expression; the scenario name is literal text.
fn regex_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if "\\^$.|?*+()[]{}".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Colours the list reporter's pass and fail marks in the Run window.
fn console_rules() -> Vec<ConsoleRule> {
    let rule = |pattern: &str, foreground: &str| ConsoleRule {
        pattern: pattern.to_owned(),
        ignore_case: false,
        foreground: Some(foreground.to_owned()),
        background: None,
        styles: Vec::new(),
        whole_line: true,
        enabled: true,
    };
    vec![rule("✓", "green"), rule("✘", "red")]
}

/// Every Playwright config file in the project, outside `node_modules`.
fn playwright_configs(project: &Project) -> Vec<String> {
    let root = project.root().unwrap_or_default();
    project
        .find_files("**/playwright.config.*", MAX_CONFIGS)
        .unwrap_or_default()
        .into_iter()
        .map(|path| if path.starts_with('/') { path } else { format!("{root}/{path}") })
        .filter(|path| !path.contains("/node_modules/"))
        .filter(|path| path.rsplit('/').next().is_some_and(|name| CONFIG_NAMES.contains(&name)))
        .collect()
}

const CONFIG_NAMES: &[&str] =
    &["playwright.config.ts", "playwright.config.js", "playwright.config.mjs", "playwright.config.cjs", "playwright.config.mts", "playwright.config.cts"];

/// The nearest Playwright config above the feature file, inside the project:
/// the repo can hold several (examples/api, examples/web, ...).
fn nearest_playwright_config(project: &Project, feature_path: &str) -> Option<String> {
    let root = project.root().ok()?;
    let root = root.trim_end_matches('/');
    let mut dir = feature_path.trim_end_matches('/');
    while let Some(cut) = dir.rfind('/') {
        dir = &dir[..cut];
        if !dir.starts_with(root) {
            break;
        }
        for name in CONFIG_NAMES {
            let candidate = format!("{dir}/{name}");
            if project.exists(&candidate).unwrap_or(false) {
                return Some(candidate);
            }
        }
        if dir == root {
            break;
        }
    }
    None
}

/// The `{path, <key>}` argument of a Run lens: `key` is `scenario` or `feature`.
fn lens_argument(arg: Option<&str>, key: &str) -> Result<(String, String), Error> {
    let raw = arg.ok_or_else(|| Error::Invalid("Run this from a Run action in a feature file.".to_owned()))?;
    let value: Value = serde_json::from_str(raw).map_err(|e| Error::Invalid(format!("bad run argument: {e}")))?;
    Ok((value["path"].as_str().unwrap_or("").to_owned(), value[key].as_str().unwrap_or("").to_owned()))
}

fn denied_run() -> String {
    "Running tests needs the 'process:sh' permission. Allow it in Settings › Plugins › Playwright BDD.".to_owned()
}

/// The definitions of the project's own files, and the packages those files
/// import.
fn read_definitions(project: &Project, root: &str, files: &[String]) -> (Vec<LocatedDef>, BTreeSet<String>) {
    let mut defs = Vec::new();
    let mut imported = BTreeSet::new();
    for path in files {
        let Ok(text) = project.read_file(path) else { continue };
        // bddgen output (the generated spec files) is not a place where steps are defined.
        if generated::is_generated(&relative_to(root, path), &text) {
            continue;
        }
        imported.extend(package_paths::imported_packages(&text));
        for def in ts_steps::step_definitions(&text) {
            defs.push(LocatedDef { path: path.clone(), line: def.line, column: def.column, pattern: def.pattern, fallback: false });
        }
    }
    (defs, imported)
}

/// The definitions whose pattern matches a step text: the project's own ones,
/// or those of installed packages when it has none for this step.
fn matching<'a>(defs: &'a [LocatedDef], text: &str) -> Vec<&'a LocatedDef> {
    package_paths::prefer_own(defs.iter().filter(|def| def.pattern.matches(text)), |def| def.fallback)
}

fn location(def: &LocatedDef) -> Location {
    // The whole line is the target; the caret lands on the call.
    let at = Position::new(def.line, def.column);
    Location { path: def.path.clone(), range: Range::new(at, at) }
}

impl Providers for Main {
    fn definition(&mut self, doc: &Document, at: Position) -> Vec<Location> {
        if !is_feature(doc) {
            return Vec::new();
        }
        let Some(project) = host::project_of(&doc.path) else { return Vec::new() };
        let defs = match self.definitions(&project) {
            Ok(defs) => defs,
            Err(_) => return Vec::new(),
        };
        let Some(step) = gherkin::steps(&doc.text).into_iter().find(|step| step.line == at.line) else {
            return Vec::new();
        };
        matching(defs, &step.text).iter().map(|def| location(def)).collect()
    }

    fn line_markers(&mut self, doc: &Document) -> Vec<LineMarker> {
        if !is_feature(doc) {
            return Vec::new();
        }
        let Some(project) = host::project_of(&doc.path) else { return Vec::new() };
        let defs = match self.definitions(&project) {
            Ok(defs) => defs,
            Err(_) => return Vec::new(),
        };
        gherkin::steps(&doc.text)
            .into_iter()
            .filter_map(|step| {
                let first = matching(defs, &step.text).into_iter().next()?.clone();
                Some(LineMarker {
                    line: step.line,
                    icon: Some("navigate".to_owned()),
                    tooltip: "Go to step definition".to_owned(),
                    target: Some(location(&first)),
                })
            })
            .collect()
    }
}

impl Main {
    /// The feature tree of the window's project, with every step's matches.
    fn tree(&mut self) -> String {
        let project = host::invoking_project().or_else(|| host::projects().ok().and_then(|all| all.into_iter().next()));
        let Some(project) = project else {
            return json!({ "type": "tree", "payload": { "features": [], "defs": 0, "steps": 0, "matched": 0, "message": "Open a project with .feature files." } })
                .to_string();
        };
        let defs = match self.definitions(&project) {
            Ok(defs) => defs.to_vec(),
            Err(error) => {
                return json!({ "type": "tree", "payload": { "features": [], "defs": 0, "steps": 0, "matched": 0, "message": format!("The project could not be indexed: {error}") } })
                    .to_string();
            }
        };
        let files = project.find_files("**/*.feature", MAX_FEATURES).unwrap_or_default();
        let mut features = Vec::new();
        let mut steps = 0;
        let mut matched = 0;
        for path in &files {
            let Ok(text) = project.read_file(path) else { continue };
            let feature = gherkin::feature(&text);
            let scenarios: Vec<Value> = feature
                .scenarios
                .iter()
                .map(|scenario| {
                    let steps: Vec<Value> = scenario
                        .steps
                        .iter()
                        .map(|step| {
                            steps += 1;
                            let hits = matching(&defs, &step.text);
                            if !hits.is_empty() {
                                matched += 1;
                            }
                            let hits: Vec<Value> = hits
                                .iter()
                                .take(3)
                                .map(|def| json!({ "path": def.path, "line": def.line + 1 }))
                                .collect();
                            let status = scenario_step_status(&self.last, &scenario.name, &step.text);
                            json!({ "keyword": step.keyword, "text": step.text, "line": step.line + 1, "definitions": hits, "status": status.map(|s| s.as_str()) })
                        })
                        .collect();
                    json!({ "name": scenario.name, "line": scenario.line + 1, "steps": steps })
                })
                .collect();
            features.push(json!({ "path": path, "name": feature.name, "scenarios": scenarios }));
        }
        json!({
            "type": "tree",
            "payload": {
                "features": features,
                "defs": defs.len(),
                "steps": steps,
                "matched": matched,
                "run": self.runs.last().map(|run| json!({ "running": true, "scenario": run.label })),
                "message": if files.is_empty() { "No .feature files in this project." } else { "" },
            }
        })
        .to_string()
    }
}

impl LanguageFeatures for Main {
    /// A Run Feature lens on the `Feature:` line and a Run lens on each scenario.
    fn code_lenses(&mut self, doc: &Document) -> Vec<CodeLens> {
        if !is_feature(doc) {
            return Vec::new();
        }
        let feature = gherkin::feature(&doc.text);
        let mut lenses = Vec::new();
        if let Some(line) = feature.line {
            lenses.push(CodeLens {
                range: Range::new(Position::new(line, 0), Position::new(line, 0)),
                title: "▶ Run Feature".to_owned(),
                command: "run-feature".to_owned(),
                argument: Some(json!({ "path": doc.path, "feature": feature.name }).to_string()),
            });
        }
        lenses.extend(feature.scenarios.iter().map(|scenario| CodeLens {
            range: Range::new(Position::new(scenario.line, 0), Position::new(scenario.line, 0)),
            title: "▶ Run".to_owned(),
            command: "run-scenario".to_owned(),
            argument: Some(json!({ "path": doc.path, "scenario": scenario.name }).to_string()),
        }));
        lenses
    }

    /// Formats the whole document with the Gherkin formatter. Empty when the
    /// `formatOnSave` setting is off or nothing changes.
    fn format(&mut self, doc: &Document, _range: Option<Range>, options: FormatOptions) -> Result<Vec<TextEdit>, Error> {
        if !is_feature(doc) || !format_on_save_enabled() {
            return Ok(Vec::new());
        }
        let formatted = format_feature(&doc.text, FormatSettings { tab_size: options.tab_size, insert_spaces: options.insert_spaces });
        if formatted == doc.text {
            return Ok(Vec::new());
        }
        Ok(vec![TextEdit { range: Range::new(Position::new(0, 0), end_of(&doc.text)), text: formatted }])
    }
}

impl Plugin for Main {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "open-panel" => {
                host::reveal_view(VIEW_BDD)?;
                Ok(None)
            }
            "run-scenario" => {
                let (path, scenario) = lens_argument(arg, "scenario")?;
                self.start_run(&path, &Target::Scenario(scenario)).map_err(Error::Failed)?;
                Ok(None)
            }
            "run-feature" => {
                let (path, feature) = lens_argument(arg, "feature")?;
                self.start_run(&path, &Target::Feature(feature)).map_err(Error::Failed)?;
                Ok(None)
            }
            "refresh" => {
                self.index = Index::default();
                host::notify(openidea_plugin::NotificationLevel::Info, "Playwright BDD", "Step index refreshed.");
                Ok(None)
            }
            _ => Err(Error::NotFound(format!("command {id}"))),
        }
    }

    /// `run-exited` arrives here for every run, even without a subscription.
    fn handle_events(&mut self, events: &[Event], _ctx: &Invocation) {
        for exited in events.iter().filter_map(|event| event.run_exited()) {
            self.run_exited(&exited.id, exited.status);
        }
    }
}

impl LaunchConfigurations for Main {
    /// One Run window configuration per Playwright config folder in the
    /// project: `sh -c '<RUN_SCRIPT>' sh`, run in that folder, with the JSON
    /// report written to the plugin directory.
    fn launch_configurations(&mut self, project_root: &str) -> Vec<PluginLaunchConfiguration> {
        let Some(project) = host::projects()
            .ok()
            .and_then(|all| all.into_iter().find(|project| project.root().ok().as_deref() == Some(project_root)))
        else {
            return Vec::new();
        };
        playwright_configs(&project)
            .into_iter()
            .map(|config| {
                let dir = dir_of(&config).to_owned();
                let id = config_id(&relative_to(project_root, &dir));
                let label = match relative_to(project_root, &dir) {
                    folder if folder.is_empty() => "root".to_owned(),
                    folder => folder,
                };
                PluginLaunchConfiguration {
                    config: PluginRunConfiguration {
                        name: format!("Playwright BDD · {label}"),
                        program: "sh".to_owned(),
                        args: run_args(),
                        cwd: Some(dir),
                        test: false,
                        framework: None,
                        id: id.clone(),
                    },
                    env: run_env(&id),
                    debugger: None,
                }
            })
            .collect()
    }
}

impl Views for Main {
    fn render(&mut self, view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        match view {
            VIEW_BDD => Ok(View::message("Playwright BDD opens in its web view.")),
            other => Err(Error::NotFound(other.to_owned())),
        }
    }

    fn handle(&mut self, view: &str, event: ViewEvent, _ctx: &Invocation) -> Result<(), Error> {
        if view != VIEW_BDD {
            return Ok(());
        }
        let ViewEvent::Message(text) = event else { return Ok(()) };
        let message: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        match message["type"].as_str().unwrap_or("") {
            "tree" | "refresh" => {
                if message["type"] == "refresh" {
                    self.index = Index::default();
                }
                let reply = self.tree();
                host::post_view_message(VIEW_BDD, &reply)?;
            }
            "run" => {
                let path = message["path"].as_str().unwrap_or("");
                let target = match message["feature"].as_str() {
                    Some(feature) => Target::Feature(feature.to_owned()),
                    None => Target::Scenario(message["scenario"].as_str().unwrap_or("").to_owned()),
                };
                let reply = match self.start_run(path, &target) {
                    Ok(()) => json!({ "type": "run-started", "payload": { "scenario": target.name() } }),
                    Err(reason) => json!({ "type": "error", "payload": { "message": reason } }),
                }
                .to_string();
                host::post_view_message(VIEW_BDD, &reply)?;
            }
            "open" => {
                let path = message["path"].as_str().unwrap_or("");
                let line = message["line"].as_u64().unwrap_or(1).max(1) as u32;
                if !path.is_empty() {
                    host::open_location(path, line, 0)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

register_plugin!(Main, providers, language_features, views, launch_configurations);

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;
    use openidea_plugin::{OutputMode, PluginExecutionConfiguration};

    fn install() -> MockHost {
        MockHost::install()
    }

    #[test]
    fn definition_points_at_the_typescript_step() {
        let host = install();
        host.add_project("/p");
        host.add_file(
            "/p/steps/login.ts",
            "import { createBdd } from 'playwright-bdd';\nconst { When } = createBdd(test);\nWhen('{string} parolasıyla giriş yaparsam', async () => {});\n",
        );
        let doc = Document {
            path: "/p/features/login.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "Özellik: Giriş\n  Senaryo: x\n    Eğer ki \"demo-pass\" parolasıyla giriş yaparsam\n".to_owned(),
        };
        let locations = Main::default().definition(&doc, Position::new(2, 8));
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].path, "/p/steps/login.ts");
        assert_eq!(locations[0].range.start.line, 2);
    }

    #[test]
    fn definition_is_empty_for_an_unmatched_step() {
        let host = install();
        host.add_project("/p");
        host.add_file("/p/steps/login.ts", "Given('another step', () => {});\n");
        let doc = Document {
            path: "/p/features/login.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "  Given nothing matches this\n".to_owned(),
        };
        assert!(Main::default().definition(&doc, Position::new(0, 4)).is_empty());
    }

    #[test]
    fn the_panel_tree_matches_feature_steps() {
        let host = install();
        host.add_file(
            "/project/features/a.feature",
            "Özellik: Giriş\n  Senaryo: x\n    Diyelim ki \"a\" parolasıyla giriş yaparsam\n    O zaman hiçbir şey\n",
        );
        host.add_file("/project/steps/a.ts", "When('{string} parolasıyla giriş yaparsam', () => {});\n");
        let value: Value = serde_json::from_str(&Main::default().tree()).unwrap();
        assert_eq!(value["payload"]["steps"], 2);
        assert_eq!(value["payload"]["matched"], 1);
        assert_eq!(
            value["payload"]["features"][0]["scenarios"][0]["steps"][0]["definitions"][0]["path"],
            "/project/steps/a.ts"
        );
    }

    fn step_doc(text: &str) -> Document {
        Document { path: "/project/features/a.feature".to_owned(), language: "gherkin".to_owned(), version: 1, text: text.to_owned() }
    }

    fn add_package(host: &MockHost, name: &str, main: &str, source: &str) {
        host.add_file(&format!("/project/node_modules/{name}/package.json"), &format!(r#"{{"main":"{main}"}}"#));
        host.add_file(&format!("/project/node_modules/{name}/{main}"), source);
    }

    #[test]
    fn package_steps_are_used_next_to_project_steps_which_win() {
        let host = install();
        host.add_file("/project/package.json", r#"{"dependencies":{"pw-lib":"1"}}"#);
        add_package(&host, "pw-lib", "steps.js", "Then('the response status is {int}', s);\nGiven('I open the shop', o);\n");
        host.add_file("/project/steps/shop.ts", "Given('I open the shop', f);\n");
        let doc = step_doc("    Then the response status is 401\n    Given I open the shop\n");
        let mut main = Main::default();
        let shared = main.definition(&doc, Position::new(0, 8));
        assert_eq!(shared.len(), 1);
        assert_eq!(shared[0].path, "/project/node_modules/pw-lib/steps.js");
        let own = main.definition(&doc, Position::new(1, 8));
        assert_eq!(own.len(), 1);
        assert_eq!(own[0].path, "/project/steps/shop.ts");
        let targets: Vec<String> = main.line_markers(&doc).into_iter().map(|m| m.target.unwrap().path).collect();
        assert_eq!(targets, ["/project/node_modules/pw-lib/steps.js", "/project/steps/shop.ts"]);
    }

    #[test]
    fn an_imported_step_library_is_read_before_a_large_package_uses_up_the_file_limit() {
        let host = install();
        host.add_file("/project/package.json", r#"{"dependencies":{"aaa-big":"1","playwright-bdd":"1","zzz-steps":"1"}}"#);
        add_package(&host, "aaa-big", "f0.js", "import './f1.js';\n");
        for i in 1..250 {
            host.add_file(&format!("/project/node_modules/aaa-big/f{i}.js"), &format!("import './f{}.js';\n", i + 1));
        }
        add_package(&host, "zzz-steps", "steps.js", "Then('the response status is {int}', s);\n");
        host.add_file("/project/steps/setup.ts", "import { steps } from 'zzz-steps/bdd';\n");
        let found = Main::default().definition(&step_doc("    Then the response status is 401\n"), Position::new(0, 8));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].path, "/project/node_modules/zzz-steps/steps.js");
    }

    #[test]
    fn bddgen_output_is_not_indexed_as_step_definitions() {
        let host = install();
        let call = "  Given('I open the shop', async () => {});\n";
        host.add_file("/project/.features-gen/a.feature.spec.js", call);
        host.add_file("/project/tests/bdd/a.feature.spec.js", &format!("// Generated from: features/a.feature\n{call}"));
        let doc = step_doc("    Given I open the shop\n");
        assert!(Main::default().definition(&doc, Position::new(0, 8)).is_empty());
        host.add_file("/project/steps/shop.ts", call);
        let found = Main::default().definition(&doc, Position::new(0, 8));
        assert_eq!(found.iter().map(|l| l.path.as_str()).collect::<Vec<_>>(), ["/project/steps/shop.ts"]);
    }

    #[test]
    fn the_nearest_config_wins() {
        let host = install();
        host.add_file("/project/examples/api/playwright.config.ts", "export default {};");
        host.add_file("/project/examples/api/features/a.feature", "");
        let project = host::projects().unwrap().into_iter().next().unwrap();
        assert_eq!(
            nearest_playwright_config(&project, "/project/examples/api/features/a.feature").as_deref(),
            Some("/project/examples/api/playwright.config.ts")
        );
        assert_eq!(nearest_playwright_config(&project, "/project/other/a.feature"), None);
    }

    /// What the IDE does with the export: its configurations are known to `start_run`.
    fn register_configs(host: &MockHost, root: &str) {
        let configs = Main::default().launch_configurations(root);
        host.set_execution_configurations(
            configs
                .into_iter()
                .map(|launch| PluginExecutionConfiguration { launch, output_mode: OutputMode::Pipes })
                .collect(),
        );
    }

    #[test]
    fn config_ids_and_folders_come_from_the_project_root() {
        assert_eq!(config_id(""), "playwright-root");
        assert_eq!(config_id("examples/api"), "playwright-examples-api");
        assert_eq!(relative_to("/p", "/p"), "");
        assert_eq!(relative_to("/p", "/p/examples/api"), "examples/api");
        assert_eq!(relative_to("/p", "/project/x"), "/project/x");
        assert_eq!(dir_of("/p/examples/api/playwright.config.ts"), "/p/examples/api");
    }

    #[test]
    fn scenario_names_are_escaped_for_grep() {
        assert_eq!(regex_escape("Sipariş (401) [x]"), "Sipariş \\(401\\) \\[x\\]");
    }

    #[test]
    fn the_run_script_builds_the_bdd_tests_before_playwright() {
        assert_eq!(run_args(), ["-c", RUN_SCRIPT, "sh"]);
        assert!(RUN_SCRIPT.starts_with("npx bddgen && npx playwright test"));
        assert!(RUN_SCRIPT.ends_with("\"$@\""));
    }

    #[test]
    fn the_step_reporter_is_added_only_when_it_was_written() {
        assert!(RUN_SCRIPT.contains("${PW_STEP_REPORTER:+,$PW_STEP_REPORTER}"));
    }

    #[test]
    fn the_step_reporter_prints_scenario_and_step_marks() {
        assert!(STEP_REPORTER_SOURCE.contains("'  Scenario: '"));
        assert!(STEP_REPORTER_SOURCE.contains("category !== 'test.step'"));
        assert!(STEP_REPORTER_SOURCE.contains("step.error ? '✘' : '✓'"));
    }

    #[test]
    fn the_pass_and_fail_rules_colour_whole_lines() {
        assert!(console_rules().iter().all(|rule| rule.whole_line));
    }

    #[test]
    fn launch_configurations_offer_one_folder_per_playwright_config() {
        let host = install();
        host.add_project("/project");
        host.add_file("/project/playwright.config.ts", "export default {};");
        host.add_file("/project/examples/api/playwright.config.ts", "export default {};");
        host.add_file("/project/node_modules/lib/playwright.config.ts", "export default {};");
        let configs = Main::default().launch_configurations("/project");
        let mut ids: Vec<String> = configs.iter().map(|c| c.config.id.clone()).collect();
        ids.sort();
        assert_eq!(ids, ["playwright-examples-api", "playwright-root"]);
        let api = configs.iter().find(|c| c.config.id == "playwright-examples-api").unwrap();
        assert_eq!(api.config.cwd.as_deref(), Some("/project/examples/api"));
        assert_eq!(api.config.program, "sh");
        assert_eq!(api.config.args, run_args());
        assert!(api.debugger.is_none());
    }

    #[test]
    fn a_scenario_starts_its_folders_configuration_with_grep() {
        let host = install().with_capabilities(&["project.read", "process:sh"]);
        host.add_project("/project");
        host.add_file("/project/examples/api/playwright.config.ts", "export default {};");
        host.add_file("/project/examples/api/features/a.feature", "");
        register_configs(&host, "/project");
        let mut main = Main::default();
        main.start_run("/project/examples/api/features/a.feature", &Target::Scenario("Token (x)".to_owned())).unwrap();
        let runs = host.configuration_runs();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].1, "playwright-examples-api");
        assert_eq!(runs[0].2, ["--grep", "Token \\(x\\)"]);
        assert!(!runs[0].3);
        assert_eq!(main.runs.len(), 1);
        // The same folder's report file is shared, so a second run there waits.
        assert!(main.start_run("/project/examples/api/features/a.feature", &Target::Feature("other".to_owned())).is_err());
    }

    #[test]
    fn a_finished_run_paints_its_feature_and_leaves_the_list() {
        let host = install().with_capabilities(&["project.read", "process:sh"]);
        host.add_project("/project");
        host.add_file("/project/examples/api/playwright.config.ts", "export default {};");
        let feature = "/project/examples/api/features/a.feature";
        host.add_file(feature, "Özellik: x\n  Senaryo: Tokensız istek reddedilir\n    Eğer ki \"/api/orders\" adresine GET isteği atarım\n");
        register_configs(&host, "/project");
        let mut main = Main::default();
        main.start_run(feature, &Target::Scenario("Tokensız istek reddedilir".to_owned())).unwrap();
        let run_id = main.runs[0].id.clone();
        let report = main.runs[0].report.clone();
        host::fs::write_file(
            &report,
            r#"{"suites":[{"specs":[{"title":"Tokensız istek reddedilir","tests":[{"results":[{"status":"passed","steps":[]}]}]}]}]}"#,
        )
        .unwrap();
        main.run_exited(&run_id, Some(0));
        assert!(main.runs.is_empty());
        assert_eq!(main.last.len(), 1);
        assert_eq!(main.last[0].status, StepStatus::Passed);
    }

    #[test]
    fn the_real_report_paints_the_ran_scenario_green() {
        // examples/api/features/orders/siparis.feature, as run on 2026-12-21.
        let feature = "\u{feff}# language: tr\nÖzellik: Sipariş API\n\n  @id:ORD-BDD-01\n  Senaryo: Tokensız istek reddedilir\n    Eğer ki \"/api/orders\" adresine GET isteği atarım\n    O zaman yanıt kodu 401 olmalı\n\n  @id:ORD-BDD-02\n  Senaryo: Token ile sipariş listesi alınır\n    Diyelim ki giriş yapıp token alırım\n    Eğer ki token ile \"/api/orders\" adresine GET isteği atarım\n    O zaman sipariş yanıt kodu 200 olmalı\n";
        // The real JSON report: passed steps carry no status field at all.
        let report = r#"{"suites":[{"specs":[{"title":"Token ile sipariş listesi alınır","tests":[{"results":[{"status":"passed","steps":[{"title":"Diyelim ki giriş yapıp token alırım","steps":[{"title":"POST /api/login"}]},{"title":"Eğer ki token ile \"/api/orders\" adresine GET isteği atarım","steps":[{"title":"GET /api/orders"}]},{"title":"O zaman sipariş yanıt kodu 200 olmalı"}]}]}]}]}]}"#;
        let tests = results::parse(report);
        assert_eq!(
            step_statuses(feature, &tests),
            [(10, StepStatus::Passed), (11, StepStatus::Passed), (12, StepStatus::Passed)]
        );
    }

    #[test]
    fn step_statuses_map_report_steps_to_feature_lines() {
        let feature = "Özellik: Sipariş\n  Senaryo: Tokensız istek reddedilir\n    Eğer ki \"/api/orders\" adresine GET isteği atarım\n    O zaman yanıt kodu 401 olmalı\n";
        let report = r#"{"suites":[{"specs":[{"title":"Tokensız istek reddedilir","tests":[{"results":[{"status":"failed","steps":[{"title":"Eğer ki \"/api/orders\" adresine GET isteği atarım","status":"passed","steps":[]},{"title":"O zaman yanıt kodu 401 olmalı","status":"failed","steps":[]}]}]}]}]}]}"#;
        let tests = results::parse(report);
        let statuses = step_statuses(feature, &tests);
        assert_eq!(statuses, [(2, StepStatus::Passed), (3, StepStatus::Failed)]);
    }

    #[test]
    fn code_lenses_run_each_scenario() {
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "Özellik: x\n  Senaryo: İlk\n    O zaman görürüm\n  Senaryo: İkinci\n    O zaman görürüm\n".to_owned(),
        };
        let lenses: Vec<CodeLens> = Main::default().code_lenses(&doc).into_iter().filter(|lens| lens.command == "run-scenario").collect();
        assert_eq!(lenses.len(), 2);
        assert_eq!(lenses[0].range.start.line, 1);
        assert_eq!(lenses[1].title, "▶ Run");
    }

    #[test]
    fn a_run_feature_lens_sits_on_the_feature_line() {
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "# language: tr\nÖzellik: Sipariş\n  Senaryo: İlk\n    O zaman görürüm\n".to_owned(),
        };
        let lenses = Main::default().code_lenses(&doc);
        let feature: Vec<&CodeLens> = lenses.iter().filter(|lens| lens.command == "run-feature").collect();
        assert_eq!(feature.len(), 1);
        assert_eq!(feature[0].range.start.line, 1);
        assert_eq!(feature[0].title, "▶ Run Feature");
        let argument: Value = serde_json::from_str(feature[0].argument.as_deref().unwrap()).unwrap();
        assert_eq!(argument["feature"], "Sipariş");
        assert_eq!(argument["path"], "/p/features/a.feature");
        assert_eq!(lenses.iter().filter(|lens| lens.command == "run-scenario").count(), 1);
    }

    #[test]
    fn a_file_without_a_feature_line_has_no_run_feature_lens() {
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "  Senaryo: x\n    O zaman görürüm\n".to_owned(),
        };
        assert!(Main::default().code_lenses(&doc).iter().all(|lens| lens.command != "run-feature"));
    }

    #[test]
    fn a_feature_run_greps_the_spec_file_and_the_feature_name() {
        assert_eq!(
            Target::Feature("Shop API (DummyJSON)".to_owned()).grep("/p/examples/api/features/orders/siparis.feature"),
            "(^| |/)siparis\\.feature\\S* Shop API \\(DummyJSON\\) "
        );
        assert_eq!(Target::Scenario("Token (x)".to_owned()).grep("/p/a.feature"), "Token \\(x\\)");
    }

    #[test]
    fn a_feature_without_a_name_is_not_run() {
        let reason = Main::default().start_run("/p/a.feature", &Target::Feature("  ".to_owned())).unwrap_err();
        assert!(reason.contains("feature"));
    }

    #[test]
    fn a_finished_feature_run_paints_every_scenario() {
        let host = install().with_capabilities(&["project.read", "process:sh"]);
        host.add_project("/project");
        host.add_file("/project/examples/api/playwright.config.ts", "export default {};");
        let feature = "/project/examples/api/features/orders/siparis.feature";
        let text = "Feature: Shop API (DummyJSON)\n  Scenario: Gets profile\n    Given first\n    Then ok\n  Scenario: Wrong token\n    When second\n    Then denied\n";
        host.add_file(feature, text);
        register_configs(&host, "/project");
        let mut main = Main::default();
        main.start_run(feature, &Target::Feature("Shop API (DummyJSON)".to_owned())).unwrap();
        let run = main.runs[0].clone();
        assert_eq!(run.label, "Shop API (DummyJSON)");
        host::fs::write_file(
            &run.report,
            r#"{"suites":[{"title":"siparis.feature","suites":[{"title":"Shop API (DummyJSON)","specs":[
              {"title":"Gets profile","tests":[{"results":[{"status":"passed","steps":[{"title":"Given first","steps":[]},{"title":"Then ok","steps":[]}]}]}]},
              {"title":"Wrong token","tests":[{"results":[{"status":"failed","steps":[{"title":"When second","status":"passed","steps":[]},{"title":"Then denied","status":"failed","steps":[]}]}]}]}
            ]}]}]}"#,
        )
        .unwrap();
        main.run_exited(&run.id, Some(1));
        assert_eq!(main.last.len(), 2);
        assert_eq!(main.last[1].status, StepStatus::Failed);
        assert_eq!(
            step_statuses(text, &main.last),
            [(2, StepStatus::Passed), (3, StepStatus::Passed), (5, StepStatus::Passed), (6, StepStatus::Failed)]
        );
    }

    #[test]
    fn a_scenario_outline_paints_its_steps_from_every_example() {
        let feature = "Feature: x\n  Scenario Outline: Unknown address <path> returns <status>\n    When I send a GET request to \"<path>\"\n    Then the response status is <status>\n";
        let report = r#"{"suites":[{"specs":[
          {"title":"Unknown address /missing returns 404","tests":[{"results":[{"status":"passed","steps":[{"title":"When I send a GET request to \"/missing\""},{"title":"Then the response status is 404"}]}]}]},
          {"title":"Unknown address /carts/1 returns 404","tests":[{"results":[{"status":"failed","steps":[{"title":"When I send a GET request to \"/carts/1\"","status":"passed"},{"title":"Then the response status is 404","status":"failed"}]}]}]}
        ]}]}"#;
        let tests = results::parse(report);
        assert_eq!(step_statuses(feature, &tests), [(2, StepStatus::Passed), (3, StepStatus::Failed)]);
    }

    #[test]
    fn formatting_rewrites_the_whole_document() {
        let _host = install();
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "Feature: X\nScenario: Y\nGiven a\n".to_owned(),
        };
        let edits = Main::default().format(&doc, None, FormatOptions { tab_size: 2, insert_spaces: true }).unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].range.start, Position::new(0, 0));
        assert_eq!(edits[0].range.end, Position::new(3, 0));
        assert_eq!(edits[0].text, "Feature: X\n  Scenario: Y\n    Given a\n");
    }

    #[test]
    fn formatting_is_empty_when_format_on_save_is_off() {
        let host = install();
        host.set_setting(SETTING_FORMAT_ON_SAVE, "false");
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "Feature: X\nScenario: Y\nGiven a\n".to_owned(),
        };
        assert!(Main::default().format(&doc, None, FormatOptions { tab_size: 2, insert_spaces: true }).unwrap().is_empty());
    }

    #[test]
    fn formatting_is_on_when_the_setting_is_missing_and_empty_when_nothing_changes() {
        let _host = install();
        let doc = Document {
            path: "/p/features/a.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "Feature: X\n  Scenario: Y\n    Given a\n".to_owned(),
        };
        assert!(Main::default().format(&doc, None, FormatOptions { tab_size: 2, insert_spaces: true }).unwrap().is_empty());
        let messy = Document { text: "Feature: X\nScenario: Y\nGiven a\n".to_owned(), ..doc };
        assert_eq!(Main::default().format(&messy, None, FormatOptions { tab_size: 2, insert_spaces: true }).unwrap().len(), 1);
    }

    #[test]
    fn line_markers_follow_matched_steps() {
        let host = install();
        host.add_project("/p");
        host.add_file("/p/steps/login.ts", "Given('user is on the login page', () => {});\n");
        let doc = Document {
            path: "/p/features/login.feature".to_owned(),
            language: "gherkin".to_owned(),
            version: 1,
            text: "  Given user is on the login page\n  Given nothing matches this\n".to_owned(),
        };
        let markers = Main::default().line_markers(&doc);
        assert_eq!(markers.len(), 1);
        assert_eq!(markers[0].line, 0);
        assert_eq!(markers[0].target.as_ref().unwrap().path, "/p/steps/login.ts");
    }
}
