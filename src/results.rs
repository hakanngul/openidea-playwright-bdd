//! Playwright JSON results: per test, the Gherkin steps it ran and whether
//! each passed or failed.

use regex::Regex;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepStatus {
    Passed,
    Failed,
    Skipped,
}

impl StepStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            StepStatus::Passed => "passed",
            StepStatus::Failed => "failed",
            StepStatus::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestResult {
    /// The scenario title as Playwright reports it.
    pub title: String,
    pub status: StepStatus,
    /// Step titles in order, with their status.
    pub steps: Vec<(String, StepStatus)>,
}

/// Every spec in a Playwright JSON report, with its nested steps flattened.
pub fn parse(report: &str) -> Vec<TestResult> {
    let Ok(value) = serde_json::from_str::<Value>(report) else { return Vec::new() };
    let mut out = Vec::new();
    walk(&value, &mut out);
    out
}

fn walk(node: &Value, out: &mut Vec<TestResult>) {
    if let Some(specs) = node.get("specs").and_then(Value::as_array) {
        for spec in specs {
            let title = spec.get("title").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            if title.is_empty() {
                continue;
            }
            let mut steps = Vec::new();
            let mut status = StepStatus::Skipped;
            for test in spec.get("tests").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                for result in test.get("results").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                    for step in result.get("steps").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                        collect(step, &mut steps);
                    }
                    status = match result.get("status").and_then(Value::as_str) {
                        Some("passed") => StepStatus::Passed,
                        Some("failed" | "timedOut" | "interrupted") => StepStatus::Failed,
                        _ => status,
                    };
                }
            }
            out.push(TestResult { title, status, steps });
        }
    }
    for suite in node.get("suites").and_then(Value::as_array).unwrap_or(&Vec::new()) {
        walk(suite, out);
    }
}

fn collect(step: &Value, out: &mut Vec<(String, StepStatus)>) {
    let title = step.get("title").and_then(Value::as_str).unwrap_or("").trim();
    // Playwright omits `status` for steps that just passed; only failures and
    // skips are written, so a listed step without status ran fine.
    let status = match step.get("status").and_then(Value::as_str) {
        Some("failed") => StepStatus::Failed,
        Some("skipped") => StepStatus::Skipped,
        Some(_) => StepStatus::Passed,
        None if step.get("error").is_some() => StepStatus::Failed,
        None => StepStatus::Passed,
    };
    if !title.is_empty() {
        out.push((title.to_owned(), status));
    }
    for child in step.get("steps").and_then(Value::as_array).unwrap_or(&Vec::new()) {
        collect(child, out);
    }
}

/// The first Playwright-level error (a config or crash error, not a test failure).
pub fn first_error(report: &str) -> Option<String> {
    let value: Value = serde_json::from_str(report).ok()?;
    value
        .get("errors")?
        .as_array()?
        .first()?
        .get("message")?
        .as_str()
        .map(|message| message.lines().next().unwrap_or(message).trim().to_owned())
}

/// The status of `step_text` in one test: its own title, or the title that
/// contains it (playwright-bdd may prefix the keyword). In a Scenario Outline the
/// step text has `<placeholder>`s, which match the values of each example.
pub fn step_status(test: &TestResult, step_text: &str) -> Option<StepStatus> {
    let wanted = step_text.trim();
    if wanted.is_empty() {
        return None;
    }
    let template = placeholder_regex(wanted).and_then(|pattern| Regex::new(&pattern).ok());
    test.steps
        .iter()
        .find(|(title, _)| title == wanted || title.contains(wanted) || template.as_ref().is_some_and(|re| re.is_match(title)))
        .map(|(_, status)| *status)
}

/// A regular expression source for a Gherkin text with `<placeholder>`s, each
/// standing for any text; `None` when the text has no placeholder.
pub fn placeholder_regex(template: &str) -> Option<String> {
    static PLACEHOLDER: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"<[^<>\s]+>").expect("valid pattern"));
    if !PLACEHOLDER.is_match(template) {
        return None;
    }
    let mut pattern = String::new();
    let mut last = 0;
    for found in PLACEHOLDER.find_iter(template) {
        pattern.push_str(&regex::escape(&template[last..found.start()]));
        pattern.push_str(".*?");
        last = found.end();
    }
    pattern.push_str(&regex::escape(&template[last..]));
    Some(pattern)
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPORT: &str = r#"{
      "suites": [
        { "specs": [
          { "title": "Tokensız istek reddedilir",
            "tests": [ { "results": [
              { "status": "failed", "steps": [
                { "title": "Eğer ki \"/api/orders\" adresine GET isteği atarım", "status": "passed", "steps": [] },
                { "title": "O zaman yanıt kodu 401 olmalı", "status": "failed", "steps": [
                  { "title": "api.lastResponse", "status": "passed", "steps": [] }
                ] }
              ] }
            ] } ] }
        ] }
      ]
    }"#;

    #[test]
    fn reads_specs_and_nested_steps() {
        let results = parse(REPORT);
        assert_eq!(results.len(), 1);
        let test = &results[0];
        assert_eq!(test.title, "Tokensız istek reddedilir");
        assert_eq!(test.status, StepStatus::Failed);
        assert_eq!(test.steps.len(), 3);
        assert_eq!(test.steps[1].1, StepStatus::Failed);
    }

    #[test]
    fn matches_a_step_text_inside_the_title() {
        let test = &parse(REPORT)[0];
        assert_eq!(step_status(test, "\"/api/orders\" adresine GET isteği atarım"), Some(StepStatus::Passed));
        assert_eq!(step_status(test, "yanıt kodu 401 olmalı"), Some(StepStatus::Failed));
        assert_eq!(step_status(test, "not in the report"), None);
    }

    #[test]
    fn a_step_without_status_that_did_not_error_passed() {
        let report = r#"{"suites":[{"specs":[{"title":"S","tests":[{"results":[{"status":"passed","steps":[{"title":"Diyelim ki giriş yapıp token alırım","steps":[{"title":"POST /api/login"}]}]}]}]}]}]}"#;
        let test = &parse(report)[0];
        assert_eq!(test.steps[0].1, StepStatus::Passed);
        assert_eq!(test.steps[1].1, StepStatus::Passed);
    }

    #[test]
    fn a_broken_report_is_empty() {
        assert!(parse("not json").is_empty());
        assert!(parse("{}").is_empty());
    }
}
