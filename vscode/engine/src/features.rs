//! Editor logic of the plugin's `src/lib.rs`, without the OpenIDEA host: where a step's
//! definitions are, the panel tree, the Run lenses, the Run arguments and the step colours
//! after a run. Each function names the `src/lib.rs` item it mirrors. The unit tests at the
//! bottom check the same behaviour as the plugin's own tests.

use crate::format::{FormatSettings, format_feature};
use crate::gherkin;
use crate::package_paths::prefer_own;
use crate::pattern::Pattern;
use crate::results::{self, StepStatus, TestResult};
use crate::ts_steps;
use regex::Regex;
use serde_json::{Value, json};

/// Mirrors `MAX_FEATURES` in `src/lib.rs`: the panel lists at most this many features.
pub const MAX_FEATURES: usize = 200;

/// Mirrors `STEP_REPORTER_SOURCE` in `src/lib.rs`. The unit test below checks that both copies
/// are identical, so the step lines are the same in the plugin and in VS Code.
pub const STEP_REPORTER_SOURCE: &str = r#"'use strict';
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

/// A step definition found in a TypeScript file. `line` and `column` are 0-based.
#[derive(Debug, Clone)]
pub struct Def {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub pattern: Pattern,
    /// Found in an installed package; used only when no project definition matches.
    pub fallback: bool,
}

/// What a run selects in a feature file (`Target` in `src/lib.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Scenario(String),
    Feature(String),
}

impl Target {
    /// The name as written in the feature, without surrounding spaces.
    pub fn name(&self) -> &str {
        match self {
            Target::Scenario(name) | Target::Feature(name) => name.trim(),
        }
    }

    /// The `--grep` pattern (`Target::grep` in `src/lib.rs`).
    pub fn grep(&self, path: &str) -> String {
        match self {
            Target::Scenario(_) => regex_escape(self.name()),
            Target::Feature(_) => {
                let file = path.rsplit('/').next().unwrap_or(path);
                format!("(^| |/){}\\S* {} ", regex_escape(file), regex_escape(self.name()))
            }
        }
    }
}

/// The step definitions of the open project and the results of the last run.
#[derive(Default)]
pub struct State {
    pub defs: Vec<Def>,
    pub last: Vec<TestResult>,
}

impl State {
    /// Forgets the step definitions (`Index::default()` in `src/lib.rs`).
    pub fn reset(&mut self) {
        self.defs.clear();
    }

    /// Adds the definitions of one file (`read_definitions` in `src/lib.rs`). Returns how many
    /// were found in this file.
    pub fn scan(&mut self, path: &str, text: &str, fallback: bool) -> usize {
        let found = ts_steps::step_definitions(text);
        let count = found.len();
        for def in found {
            self.defs.push(Def { path: path.to_owned(), line: def.line, column: def.column, pattern: def.pattern, fallback });
        }
        count
    }

    /// The first definition of every step, as `LineMarker` targets (`line_markers` in `src/lib.rs`).
    pub fn markers(&self, feature_text: &str) -> Vec<Value> {
        gherkin::steps(feature_text)
            .into_iter()
            .filter_map(|step| {
                let first = self.matching(&step.text).into_iter().next()?;
                Some(json!({ "line": step.line, "path": first.path, "targetLine": first.line, "column": first.column }))
            })
            .collect()
    }

    /// Every definition of the step on `line` (`definition` in `src/lib.rs`).
    pub fn definitions(&self, feature_text: &str, line: u32) -> Vec<Value> {
        let Some(step) = gherkin::steps(feature_text).into_iter().find(|step| step.line == line) else {
            return Vec::new();
        };
        self.matching(&step.text)
            .iter()
            .map(|def| json!({ "path": def.path, "line": def.line, "column": def.column }))
            .collect()
    }

    /// The definitions whose pattern matches a step text (`matching` in `src/lib.rs`): the
    /// project's own ones, or those of installed packages when it has none for this step.
    fn matching(&self, text: &str) -> Vec<&Def> {
        prefer_own(self.defs.iter().filter(|def| def.pattern.matches(text)), |def| def.fallback)
    }

    /// The feature tree with every step's matches (`Main::tree` in `src/lib.rs`).
    pub fn tree(&self, files: &[(String, String)], running: Option<&str>) -> Value {
        let mut features = Vec::new();
        let mut steps = 0;
        let mut matched = 0;
        for (path, text) in files.iter().take(MAX_FEATURES) {
            let feature = gherkin::feature(text);
            let scenarios: Vec<Value> = feature
                .scenarios
                .iter()
                .map(|scenario| {
                    let rows: Vec<Value> = scenario
                        .steps
                        .iter()
                        .map(|step| {
                            steps += 1;
                            let hits = self.matching(&step.text);
                            if !hits.is_empty() {
                                matched += 1;
                            }
                            let hits: Vec<Value> =
                                hits.iter().take(3).map(|def| json!({ "path": def.path, "line": def.line + 1 })).collect();
                            let status = scenario_step_status(&self.last, &scenario.name, &step.text);
                            json!({
                                "keyword": step.keyword,
                                "text": step.text,
                                "line": step.line + 1,
                                "definitions": hits,
                                "status": status.map(|s| s.as_str()),
                            })
                        })
                        .collect();
                    json!({ "name": scenario.name, "line": scenario.line + 1, "steps": rows })
                })
                .collect();
            features.push(json!({ "path": path, "name": feature.name, "scenarios": scenarios }));
        }
        json!({
            "type": "tree",
            "payload": {
                "features": features,
                "defs": self.defs.len(),
                "steps": steps,
                "matched": matched,
                "run": running.map(|scenario| json!({ "running": true, "scenario": scenario })),
                "message": if files.is_empty() { "No .feature files in this project." } else { "" },
            }
        })
    }

    /// Reads a finished run's JSON report and keeps it for the panel and the step colours
    /// (the summary part of `run_exited` in `src/lib.rs`).
    pub fn set_results(&mut self, report: &str) -> Value {
        let tests = results::parse(report);
        let error = results::first_error(report);
        let passed = tests.iter().filter(|test| test.status == StepStatus::Passed).count();
        let failed = tests.iter().filter(|test| test.status == StepStatus::Failed).count();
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
        json!({ "passed": passed, "failed": failed, "error": error, "tests": summary })
    }

    /// The colour of each feature step line from the last run (`step_statuses` in `src/lib.rs`).
    pub fn statuses(&self, feature_text: &str) -> Vec<Value> {
        let mut out = Vec::new();
        for scenario in gherkin::feature(feature_text).scenarios {
            if scenario.name.is_empty() {
                continue;
            }
            for step in scenario.steps {
                if let Some(status) = scenario_step_status(&self.last, &scenario.name, &step.text) {
                    out.push(json!({ "line": step.line, "status": status.as_str() }));
                }
            }
        }
        out
    }
}

/// The Run lenses of a feature: `▶ Run Feature` on the `Feature:` line and `▶ Run` on each
/// scenario (`code_lenses` in `src/lib.rs`).
pub fn lenses(feature_text: &str) -> Vec<Value> {
    let feature = gherkin::feature(feature_text);
    let mut out = Vec::new();
    if let Some(line) = feature.line {
        out.push(json!({ "line": line, "kind": "feature", "name": feature.name }));
    }
    for scenario in &feature.scenarios {
        out.push(json!({ "line": scenario.line, "kind": "scenario", "name": scenario.name }));
    }
    out
}

/// The Run plan of a scenario or feature (`start_run` in `src/lib.rs`, without the host calls).
/// Input: `kind` (`scenario` or `feature`), `name`, `path` (the feature file), `configPath` (the
/// nearest playwright config), `root` (the project root), `reporter` (the step reporter's path,
/// or null). Output: the configuration `id`, the `grep` and the two commands' arguments.
pub fn plan(req: &Value) -> Result<Value, String> {
    let text = |key: &str| req.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    let target = match req.get("kind").and_then(Value::as_str) {
        Some("feature") => Target::Feature(text("name")),
        _ => Target::Scenario(text("name")),
    };
    if target.name().is_empty() {
        return Err(match target {
            Target::Scenario(_) => "This scenario has no name to filter by.".to_owned(),
            Target::Feature(_) => "This feature has no name to filter by.".to_owned(),
        });
    }
    let path = text("path");
    let root = text("root");
    let config_dir = dir_of(&text("configPath")).to_owned();
    let id = config_id(&relative_to(&root, &config_dir));
    let grep = target.grep(&path);
    let reporter = req.get("reporter").and_then(Value::as_str).filter(|r| !r.is_empty());
    let reporter_arg = match reporter {
        Some(file) => format!("--reporter=list,json,{file}"),
        None => "--reporter=list,json".to_owned(),
    };
    Ok(json!({
        "id": id,
        "label": target.name(),
        "grep": grep.clone(),
        "bddgenArgs": ["bddgen"],
        "playwrightArgs": ["playwright", "test", reporter_arg, "--grep", grep],
    }))
}

/// The status of one step of a scenario in the reported tests (`scenario_step_status` in `src/lib.rs`).
pub fn scenario_step_status(tests: &[TestResult], scenario: &str, step: &str) -> Option<StepStatus> {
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

/// The tests of one scenario (`tests_of` in `src/lib.rs`).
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

/// The Gherkin formatter with the plugin's settings (`format_feature`).
pub fn format(text: &str, tab_size: u32, insert_spaces: bool) -> String {
    format_feature(text, FormatSettings { tab_size, insert_spaces })
}

/// The configuration id of a Playwright folder, relative to the project root (`config_id`).
pub fn config_id(relative_dir: &str) -> String {
    let slug: String = relative_dir
        .trim_matches('/')
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    if slug.is_empty() { "playwright-root".to_owned() } else { format!("playwright-{slug}") }
}

/// `path` relative to `root` (`relative_to` in `src/lib.rs`).
pub fn relative_to(root: &str, path: &str) -> String {
    let root = root.trim_end_matches('/');
    let path = path.trim_end_matches('/');
    if path == root {
        return String::new();
    }
    path.strip_prefix(root).and_then(|rest| rest.strip_prefix('/')).unwrap_or(path).to_owned()
}

/// The folder holding `file` (`dir_of` in `src/lib.rs`).
pub fn dir_of(file: &str) -> &str {
    file.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("")
}

/// `--grep` takes a regular expression; the scenario name is literal text (`regex_escape`).
pub fn regex_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if "\\^$.|?*+()[]{}".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIB_RS: &str = include_str!("../../../src/lib.rs");

    #[test]
    fn the_reporter_source_is_the_plugins() {
        let start = LIB_RS.find("const STEP_REPORTER_SOURCE: &str = r#\"").expect("plugin constant") + "const STEP_REPORTER_SOURCE: &str = r#\"".len();
        let end = start + LIB_RS[start..].find("\"#;").expect("end of constant");
        assert_eq!(STEP_REPORTER_SOURCE, &LIB_RS[start..end]);
    }

    #[test]
    fn config_ids_and_folders_come_from_the_project_root() {
        assert_eq!(config_id(""), "playwright-root");
        assert_eq!(config_id("examples/api"), "playwright-examples-api");
        assert_eq!(relative_to("/p", "/p/examples/api"), "examples/api");
        assert_eq!(relative_to("/p/", "/p"), "");
        assert_eq!(dir_of("/p/playwright.config.ts"), "/p");
    }

    #[test]
    fn scenario_names_are_escaped_for_grep() {
        assert_eq!(Target::Scenario("a (b) [c]".into()).grep("/p/x.feature"), r"a \(b\) \[c\]");
    }

    #[test]
    fn a_feature_run_greps_the_spec_file_and_the_feature_name() {
        let grep = Target::Feature("Giriş".into()).grep("/p/features/login.feature");
        assert_eq!(grep, r"(^| |/)login\.feature\S* Giriş ");
    }

    #[test]
    fn plan_builds_the_bddgen_and_playwright_arguments() {
        let req = json!({ "kind": "scenario", "name": "Eating", "path": "/p/features/a.feature", "configPath": "/p/examples/api/playwright.config.ts", "root": "/p", "reporter": "/store/step-reporter.js" });
        let made = plan(&req).unwrap();
        assert_eq!(made["id"], "playwright-examples-api");
        assert_eq!(made["bddgenArgs"], json!(["bddgen"]));
        assert_eq!(made["playwrightArgs"], json!(["playwright", "test", "--reporter=list,json,/store/step-reporter.js", "--grep", "Eating"]));
        let no_reporter = json!({ "kind": "feature", "name": "Giriş", "path": "/p/a.feature", "configPath": "/p/playwright.config.ts", "root": "/p", "reporter": null });
        assert_eq!(plan(&no_reporter).unwrap()["playwrightArgs"][2], "--reporter=list,json");
        let empty = json!({ "kind": "scenario", "name": "  ", "path": "/p/a.feature", "configPath": "/p/playwright.config.ts", "root": "/p" });
        assert_eq!(plan(&empty).unwrap_err(), "This scenario has no name to filter by.");
    }

    #[test]
    fn lenses_run_the_feature_and_each_scenario() {
        let text = "@smoke\nFeature: Shop\n  Scenario: A\n    Given x\n  Scenario Outline: B\n    Given <y>\n";
        let found = lenses(text);
        assert_eq!(found[0], json!({ "line": 1, "kind": "feature", "name": "Shop" }));
        assert_eq!(found[1], json!({ "line": 2, "kind": "scenario", "name": "A" }));
        assert_eq!(found[2], json!({ "line": 4, "kind": "scenario", "name": "B" }));
        assert_eq!(lenses("  Scenario: no feature line\n")[0]["kind"], "scenario");
    }

    #[test]
    fn definitions_and_markers_match_the_typescript_steps() {
        let mut state = State::default();
        state.scan(
            "/p/steps/login.ts",
            "import { createBdd } from 'playwright-bdd';\nconst { When } = createBdd(test);\nWhen('{string} parolasıyla giriş yaparsam', async () => {});\n",
            false,
        );
        let feature = "Özellik: Giriş\n  Senaryo: x\n    Eğer ki \"demo-pass\" parolasıyla giriş yaparsam\n";
        let found = state.definitions(feature, 2);
        assert_eq!(found, vec![json!({ "path": "/p/steps/login.ts", "line": 2, "column": 0 })]);
        assert!(state.definitions(feature, 1).is_empty());
        assert_eq!(state.markers(feature)[0]["path"], "/p/steps/login.ts");
    }

    #[test]
    fn the_tree_counts_steps_and_matches() {
        let mut state = State::default();
        state.scan("/p/steps/a.ts", "Given('a', () => {});\n", false);
        let files = vec![("/p/features/a.feature".to_owned(), "Feature: F\n  Scenario: x\n    Given a\n    Then nothing\n".to_owned())];
        let tree = state.tree(&files, None);
        let payload = &tree["payload"];
        assert_eq!(payload["steps"], 2);
        assert_eq!(payload["matched"], 1);
        assert_eq!(payload["defs"], 1);
        assert_eq!(payload["features"][0]["scenarios"][0]["steps"][0]["definitions"][0]["line"], 1);
        assert_eq!(payload["message"], "");
        assert!(state.tree(&[], None)["payload"]["message"].as_str().unwrap().contains("No .feature"));
    }

    #[test]
    fn a_report_paints_the_feature_lines_it_ran() {
        let report = r#"{"suites":[{"title":"a.feature","file":"a.feature","specs":[{"title":"Eating","tests":[{"results":[{"status":"failed","steps":[{"title":"Given I have 3 apples"},{"title":"Then it fails","error":{"message":"boom"}}]}]}]}]}]}"#;
        let mut state = State::default();
        let summary = state.set_results(report);
        assert_eq!(summary["failed"], 1);
        let text = "Feature: Apples\n  Scenario: Eating\n    Given I have 3 apples\n    Then it fails\n";
        let lines = state.statuses(text);
        assert_eq!(lines, vec![json!({ "line": 2, "status": "passed" }), json!({ "line": 3, "status": "failed" })]);
    }

    #[test]
    fn a_failed_outline_example_fails_the_step() {
        let report = r#"{"suites":[{"specs":[{"title":"Buy 1","tests":[{"results":[{"status":"passed","steps":[{"title":"Given I buy 1"}]}]}]},{"title":"Buy 2","tests":[{"results":[{"status":"failed","steps":[{"title":"Given I buy 2","error":{"message":"x"}}]}]}]}]}]}"#;
        let mut state = State::default();
        state.set_results(report);
        // Outline examples are reported as "Buy 1", "Buy 2"; one failed example fails the step.
        assert_eq!(scenario_step_status(&state.last, "Buy <n>", "I buy <n>"), Some(StepStatus::Failed));
    }

    #[test]
    fn format_uses_the_plugin_formatter() {
        assert_eq!(format("Feature: x\n\n\n\n  Scenario: y\n    Given z\n", 2, true), "Feature: x\n\n  Scenario: y\n    Given z\n");
    }
}
