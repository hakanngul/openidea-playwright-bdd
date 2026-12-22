//! Gherkin: steps with their 0-based lines, and features grouped into
//! scenarios. Turkish and English keywords are recognised; docstrings,
//! tables, tags and comments are skipped.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    /// 0-based line in the feature file.
    pub line: u32,
    /// The keyword as written (`Diyelim ki`, `Given`, …).
    pub keyword: String,
    /// The step text without the keyword.
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Scenario {
    pub name: String,
    pub line: u32,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Feature {
    pub name: String,
    /// 0-based line of the `Feature:` header; `None` when the file has none.
    pub line: Option<u32>,
    pub scenarios: Vec<Scenario>,
}

/// Longest first, so `Diyelim ki` wins over a shorter prefix.
const KEYWORDS: &[&str] =
    &["Diyelim ki", "Eğer ki", "O zaman", "Given", "When", "Then", "And", "But", "Fakat", "Ama", "Ve", "*"];

const FEATURE_PREFIXES: &[&str] = &["Feature:", "Özellik:"];
const SCENARIO_PREFIXES: &[&str] = &[
    "Scenario Outline:",
    "Scenario:",
    "Senaryo taslağı:",
    "Senaryo:",
    "Background:",
    "Arka plan:",
];

/// Lines outside docstrings, with their 0-based line numbers.
fn content_lines(text: &str) -> Vec<(u32, &str)> {
    let mut out = Vec::new();
    let mut doc: Option<&str> = None;
    for (index, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if let Some(marker) = doc {
            if line.starts_with(marker) {
                doc = None;
            }
            continue;
        }
        if line.starts_with("\"\"\"") {
            doc = Some("\"\"\"");
            continue;
        }
        if line.starts_with("```") {
            doc = Some("```");
            continue;
        }
        out.push((index as u32, line));
    }
    out
}

/// The step on one trimmed line, if it is one.
pub fn step_at(line: &str, number: u32) -> Option<Step> {
    for keyword in KEYWORDS {
        let Some(prefix) = line.get(..keyword.len()) else { continue };
        if !prefix.eq_ignore_ascii_case(keyword) {
            continue;
        }
        let rest = &line[keyword.len()..];
        if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
            continue;
        }
        return Some(Step { line: number, keyword: prefix.to_owned(), text: rest.trim().to_owned() });
    }
    None
}

fn after_prefix<'a>(line: &'a str, prefixes: &[&'a str]) -> Option<(&'a str, &'a str)> {
    prefixes.iter().find_map(|prefix| {
        let head = line.get(..prefix.len())?;
        head.eq_ignore_ascii_case(prefix).then(|| (*prefix, line[prefix.len()..].trim()))
    })
}

pub fn steps(text: &str) -> Vec<Step> {
    content_lines(text).into_iter().filter_map(|(number, line)| step_at(line, number)).collect()
}

pub fn feature(text: &str) -> Feature {
    let mut feature = Feature::default();
    let mut current: Option<Scenario> = None;
    for (number, line) in content_lines(text) {
        if line.is_empty() || line.starts_with(['#', '@', '|']) {
            continue;
        }
        if let Some((_, name)) = after_prefix(line, FEATURE_PREFIXES) {
            feature.name = name.to_owned();
            feature.line = Some(number);
            continue;
        }
        if let Some((label, name)) = after_prefix(line, SCENARIO_PREFIXES) {
            if let Some(scenario) = current.take() {
                feature.scenarios.push(scenario);
            }
            let name = if name.is_empty() { label.trim_end_matches(':').to_owned() } else { name.to_owned() };
            current = Some(Scenario { name, line: number, steps: Vec::new() });
            continue;
        }
        if let Some(step) = step_at(line, number) {
            current.get_or_insert_with(|| Scenario { line: number, ..Scenario::default() }).steps.push(step);
        }
    }
    if let Some(scenario) = current {
        feature.scenarios.push(scenario);
    }
    feature
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_turkish_and_english_steps_with_lines() {
        let text = "Özellik: Giriş\n\n  Senaryo: Kullanıcı giriş yapar\n    Diyelim ki \"/\" sayfasını açarım\n    Eğer ki \"demo-pass\" parolasıyla giriş yaparsam\n    O zaman \"Panel\" metnini görürüm\n";
        let steps = steps(text);
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].line, 3);
        assert_eq!(steps[0].keyword, "Diyelim ki");
        assert_eq!(steps[0].text, "\"/\" sayfasını açarım");
        assert_eq!(steps[1].keyword, "Eğer ki");
        assert_eq!(steps[2].keyword, "O zaman");
    }

    #[test]
    fn skips_docstrings_tables_tags_and_comments() {
        let text = "# language: tr\n@tag\nSenaryo: x\n  Given a table\n    | a | b |\n  When a docstring\n    \"\"\"\n    Then not a step\n    \"\"\"\n  Then the end\n";
        let steps = steps(text);
        assert_eq!(steps.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), ["a table", "a docstring", "the end"]);
    }

    #[test]
    fn a_keyword_needs_a_word_boundary() {
        let steps = steps("  Vendor: something\n  Given a step\n");
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].text, "a step");
    }

    #[test]
    fn groups_steps_under_features_and_scenarios() {
        let text = "Özellik: Giriş\n  Arka plan:\n    Diyelim ki ortam hazır\n  Senaryo: İlk\n    O zaman görürüm\n    Ve devam ederim\n  Senaryo: İkinci\n    Eğer ki tıklarım\n";
        let feature = feature(text);
        assert_eq!(feature.name, "Giriş");
        assert_eq!(feature.scenarios.len(), 3);
        assert_eq!(feature.scenarios[0].name, "Arka plan");
        assert_eq!(feature.scenarios[0].steps.len(), 1);
        assert_eq!(feature.scenarios[1].name, "İlk");
        assert_eq!(feature.scenarios[1].steps.len(), 2);
        assert_eq!(feature.scenarios[2].steps[0].line, 7);
    }

    #[test]
    fn the_feature_header_line_is_recorded() {
        assert_eq!(feature("# language: tr\n\nÖzellik: Giriş\n  Senaryo: x\n").line, Some(2));
        assert_eq!(feature("  Senaryo: x\n").line, None);
    }
}
