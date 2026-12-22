//! Gherkin formatter for the `formatting` language feature (Format Document, and
//! format on save when the IDE asks for it): indentation by section, aligned data
//! tables, at most one blank line in a row, doc strings kept verbatim. English and
//! Turkish keywords are both read, as the step keywords are in `gherkin.rs`.
//! Ported from the Cucumber Java plugin's formatter.

use crate::gherkin;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FormatSettings {
    pub tab_size: u32,
    pub insert_spaces: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Header {
    Feature,
    Rule,
    Scenario,
    Examples,
}

/// Section keywords, followed by `:`. Longer keywords come first where one
/// starts with another.
const HEADERS: &[(&str, Header)] = &[
    ("Scenario Outline", Header::Scenario),
    ("Scenario Template", Header::Scenario),
    ("Scenario", Header::Scenario),
    ("Scenarios", Header::Examples),
    ("Background", Header::Scenario),
    ("Example", Header::Scenario),
    ("Examples", Header::Examples),
    ("Feature", Header::Feature),
    ("Rule", Header::Rule),
    ("Senaryo taslağı", Header::Scenario),
    ("Senaryo Taslağı", Header::Scenario),
    ("Senaryo şablonu", Header::Scenario),
    ("Senaryo", Header::Scenario),
    ("Arka plan", Header::Scenario),
    ("Arka Plan", Header::Scenario),
    ("Geçmiş", Header::Scenario),
    ("Örnekler", Header::Examples),
    ("Örnek", Header::Scenario),
    ("Değerler", Header::Examples),
    ("Özellik", Header::Feature),
    ("Yetenek", Header::Feature),
    ("Kural", Header::Rule),
];

fn header_kind(trimmed: &str) -> Option<Header> {
    HEADERS.iter().find_map(|&(keyword, kind)| {
        let head = trimmed.get(..keyword.len())?;
        let rest = &trimmed[keyword.len()..];
        (head.eq_ignore_ascii_case(keyword) && rest.trim_start().starts_with(':')).then_some(kind)
    })
}

/// The cells of one data-table row, trimmed. An escaped pipe (`\|`) stays
/// inside its cell.
fn table_cells(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    let inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'|') => {
                cell.push('\\');
                cell.push('|');
                chars.next();
            }
            '|' => {
                cells.push(cell.trim().to_owned());
                cell.clear();
            }
            _ => cell.push(c),
        }
    }
    // Text after the closing pipe is not a cell.
    if !cell.trim().is_empty() {
        cells.push(cell.trim().to_owned());
    }
    cells
}

fn indent(unit: &str, level: u32) -> String {
    unit.repeat(level as usize)
}

/// Writes the pending blank line, unless the output is empty or the line is
/// already written.
fn flush_blank(out: &mut Vec<String>, want_blank: &mut bool) {
    if *want_blank && !out.is_empty() {
        out.push(String::new());
    }
    *want_blank = false;
}

/// Writes the tags collected above an element, one per line, at its level.
fn flush_tags(out: &mut Vec<String>, tags: &mut Vec<String>, level: u32, unit: &str, want_blank: &mut bool) {
    if tags.is_empty() {
        return;
    }
    flush_blank(out, want_blank);
    for tag in tags.drain(..) {
        let parts: Vec<&str> = tag.split_whitespace().collect();
        out.push(format!("{}{}", indent(unit, level), parts.join(" ")));
    }
}

/// Formats a `.feature` document. The result keeps whether the document ends
/// with a newline, and a leading byte order mark.
pub fn format_feature(text: &str, settings: FormatSettings) -> String {
    let (bom, body) = match text.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", text),
    };
    if body.trim().is_empty() {
        return String::new();
    }
    let unit = if settings.insert_spaces { " ".repeat(settings.tab_size.max(1) as usize) } else { "\t".to_owned() };
    let raw_lines: Vec<&str> = body.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();

    let mut out: Vec<String> = Vec::new();
    let mut pending_tags: Vec<String> = Vec::new();
    let mut want_blank = false;
    let mut in_feature = false;
    let mut in_rule = false;
    let mut scenario_indent: u32 = 1;
    let mut step_indent: u32 = 2;
    let mut examples_indent: u32 = 2;
    let mut in_examples = false;
    let mut docstring_fence: Option<&'static str> = None;
    let mut docstring_indent: u32 = 2;
    let mut context_indent: u32 = 0;
    let mut i = 0usize;

    while i < raw_lines.len() {
        let line = raw_lines[i].trim_end();
        let trimmed = line.trim_start();

        // Inside a doc string the content stays as written; only the fence moves.
        if let Some(fence) = docstring_fence {
            if trimmed.starts_with(fence) {
                out.push(format!("{}{}", indent(&unit, docstring_indent), fence));
                docstring_fence = None;
            } else {
                out.push(line.to_owned());
            }
            i += 1;
            continue;
        }

        if trimmed.is_empty() {
            want_blank = true;
            i += 1;
            continue;
        }

        if trimmed.starts_with('#') {
            flush_blank(&mut out, &mut want_blank);
            let level = if in_feature { context_indent } else { 0 };
            out.push(format!("{}{}", indent(&unit, level), trimmed));
            i += 1;
            continue;
        }

        // Consecutive tag lines are placed above their element.
        if trimmed.starts_with('@') {
            pending_tags.push(trimmed.to_owned());
            i += 1;
            continue;
        }

        // Consecutive table rows are aligned together.
        if trimmed.starts_with('|') {
            let table_indent = if in_examples { examples_indent + 1 } else { step_indent + 1 };
            let mut rows: Vec<Vec<String>> = Vec::new();
            while i < raw_lines.len() {
                let row = raw_lines[i].trim_end();
                if !row.trim_start().starts_with('|') {
                    break;
                }
                rows.push(table_cells(row));
                i += 1;
            }
            let mut widths: Vec<usize> = Vec::new();
            for row in &rows {
                for (c, cell) in row.iter().enumerate() {
                    let width = cell.chars().count();
                    if widths.len() <= c {
                        widths.push(width);
                    } else {
                        widths[c] = widths[c].max(width);
                    }
                }
            }
            flush_tags(&mut out, &mut pending_tags, table_indent, &unit, &mut want_blank);
            flush_blank(&mut out, &mut want_blank);
            for row in rows {
                let mut line = indent(&unit, table_indent);
                line.push('|');
                for (c, cell) in row.iter().enumerate() {
                    let width = widths.get(c).copied().unwrap_or(0);
                    let pad = width.saturating_sub(cell.chars().count());
                    line.push(' ');
                    line.push_str(cell);
                    line.push_str(&" ".repeat(pad));
                    line.push_str(" |");
                }
                out.push(line);
            }
            continue;
        }

        // The opening fence keeps its content type (`"""json`).
        if trimmed.starts_with("\"\"\"") || trimmed.starts_with("```") {
            let fence = if trimmed.starts_with("\"\"\"") { "\"\"\"" } else { "```" };
            docstring_indent = step_indent + 1;
            flush_blank(&mut out, &mut want_blank);
            out.push(format!("{}{}", indent(&unit, docstring_indent), trimmed));
            docstring_fence = Some(fence);
            i += 1;
            continue;
        }

        if let Some(kind) = header_kind(trimmed) {
            match kind {
                Header::Feature => {
                    in_feature = true;
                    in_rule = false;
                    in_examples = false;
                    scenario_indent = 1;
                    step_indent = 2;
                    examples_indent = 2;
                    context_indent = 1;
                    flush_tags(&mut out, &mut pending_tags, 0, &unit, &mut want_blank);
                    flush_blank(&mut out, &mut want_blank);
                    out.push(trimmed.to_owned());
                }
                Header::Rule => {
                    in_rule = true;
                    in_examples = false;
                    let level = if in_feature { 1 } else { 0 };
                    context_indent = level + 1;
                    flush_tags(&mut out, &mut pending_tags, level, &unit, &mut want_blank);
                    flush_blank(&mut out, &mut want_blank);
                    out.push(format!("{}{}", indent(&unit, level), trimmed));
                }
                Header::Scenario => {
                    let level = if in_rule {
                        2
                    } else if in_feature {
                        1
                    } else {
                        0
                    };
                    scenario_indent = level;
                    step_indent = level + 1;
                    examples_indent = level + 1;
                    in_examples = false;
                    context_indent = level + 1;
                    flush_tags(&mut out, &mut pending_tags, level, &unit, &mut want_blank);
                    flush_blank(&mut out, &mut want_blank);
                    out.push(format!("{}{}", indent(&unit, level), trimmed));
                }
                Header::Examples => {
                    let level = scenario_indent + 1;
                    examples_indent = level;
                    in_examples = true;
                    context_indent = level + 1;
                    flush_tags(&mut out, &mut pending_tags, level, &unit, &mut want_blank);
                    flush_blank(&mut out, &mut want_blank);
                    out.push(format!("{}{}", indent(&unit, level), trimmed));
                }
            }
            i += 1;
            continue;
        }

        if let Some(step) = gherkin::step_at(trimmed, 0) {
            in_examples = false;
            flush_tags(&mut out, &mut pending_tags, step_indent, &unit, &mut want_blank);
            flush_blank(&mut out, &mut want_blank);
            let normalized = if step.text.is_empty() { step.keyword.clone() } else { format!("{} {}", step.keyword, step.text) };
            out.push(format!("{}{}", indent(&unit, step_indent), normalized));
            i += 1;
            continue;
        }

        // Free-form description lines.
        flush_tags(&mut out, &mut pending_tags, context_indent, &unit, &mut want_blank);
        flush_blank(&mut out, &mut want_blank);
        out.push(format!("{}{}", indent(&unit, context_indent), trimmed));
        i += 1;
    }

    let mut result = out.join("\n");
    if body.ends_with('\n') {
        result.push('\n');
    }
    format!("{bom}{result}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SETTINGS: FormatSettings = FormatSettings { tab_size: 2, insert_spaces: true };

    #[test]
    fn formats_indentation_tables_and_blank_lines() {
        let input = "@smoke\nFeature: Login\nDescription here\n\n\n  Background:\n  Given the app runs\n\n  @ui @slow\n  Scenario Outline: Run <n>\n  Given step <n>\n    | a | longcell |\n    | bb | x |\n\n  Examples:\n  | n |\n  | 1 |\n";
        let out = format_feature(input, SETTINGS);
        let expected = "@smoke\nFeature: Login\n  Description here\n\n  Background:\n    Given the app runs\n\n  @ui @slow\n  Scenario Outline: Run <n>\n    Given step <n>\n      | a  | longcell |\n      | bb | x        |\n\n    Examples:\n      | n |\n      | 1 |\n";
        assert_eq!(out, expected);
    }

    #[test]
    fn keeps_doc_strings_verbatim_and_closes_them_at_step_indent() {
        let input = "Feature: X\nScenario: Y\n    Given a\n    \"\"\"\n    line with trailing   \n      indented\n    \"\"\"\n    Then b";
        let out = format_feature(input, SETTINGS);
        let expected = "Feature: X\n  Scenario: Y\n    Given a\n      \"\"\"\n    line with trailing\n      indented\n      \"\"\"\n    Then b";
        assert_eq!(out, expected);
    }

    #[test]
    fn a_doc_string_keeps_its_content_type() {
        let input = "Feature: X\n  Scenario: Y\n    Given a\n      \"\"\"json\n      {}\n      \"\"\"\n";
        assert!(format_feature(input, SETTINGS).contains("      \"\"\"json\n"));
    }

    #[test]
    fn formats_rules_and_turkish_keywords() {
        let input = "# language: tr\nÖzellik: Giriş\nKural: giriş kuralı\nSenaryo: başarılı\nDiyelim ki kullanıcı giriş yapar\nO zaman panel görünür\n";
        let out = format_feature(input, SETTINGS);
        let expected = "# language: tr\nÖzellik: Giriş\n  Kural: giriş kuralı\n    Senaryo: başarılı\n      Diyelim ki kullanıcı giriş yapar\n      O zaman panel görünür\n";
        assert_eq!(out, expected);
    }

    #[test]
    fn an_escaped_pipe_stays_inside_its_cell() {
        let input = "Feature: X\n  Scenario: Y\n    Given a\n      | text |\n      | a\\|b |\n";
        assert!(format_feature(input, SETTINGS).contains("| a\\|b |"));
    }

    #[test]
    fn formatting_a_formatted_file_changes_nothing() {
        let inputs = [
            "@smoke\nFeature: Login\nDescription here\n\n\n  Background:\n  Given the app runs\n\n  @ui\n  Scenario Outline: Run <n>\n  Given step <n>\n    | a | longcell |\n    | bb | x |\n\n  Examples:\n  | n |\n  | 1 |\n",
            "Feature: X\nScenario: Y\n    Given a\n    \"\"\"\n    line with trailing   \n    \"\"\"\n    Then b",
            "# language: tr\nÖzellik: Giriş\nKural: giriş kuralı\nSenaryo: başarılı\nDiyelim ki kullanıcı giriş yapar\n",
            "\u{feff}Feature: Bom\n  Scenario: x\n    Given a\n",
        ];
        for input in inputs {
            let once = format_feature(input, SETTINGS);
            assert_eq!(format_feature(&once, SETTINGS), once, "not idempotent for {input:?}");
        }
    }

    #[test]
    fn a_blank_document_formats_to_nothing() {
        assert_eq!(format_feature("  \n\n", SETTINGS), "");
    }
}
