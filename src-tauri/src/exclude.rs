//! 排除（忽略）规则。
//!
//! 规则是大小写不敏感的 glob 列表，作用于已配置根内的**相对路径**（例如
//! `sub\a.tmp`）与**条目名**（例如 `~$report.docx`）。支持的语法被刻意限制在
//! 可预测的子集：
//!
//! - `*` 匹配任意个非分隔符字符；
//! - `?` 匹配一个非分隔符字符；
//! - `**` 匹配任意个字符（含分隔符）；
//! - `[abc]` / `[a-z]` / `[!abc]` 字符类；
//! - 其余字符按字面量匹配，`\` 与 `/` 等价。
//!
//! 不含任何分隔符的模式只匹配**条目名**（Windows 上更符合“忽略所有 .tmp”的直觉）；
//! 含分隔符的模式匹配**相对路径**，并以“任意层级”语义看待模式开头。
//!
//! 该模块不接触文件系统，只做纯字符串匹配，便于单测与在 Reconciler 内热路径调用。

use std::fmt;

/// 单条编译后的 glob。
#[derive(Clone, Debug)]
pub struct GlobPattern {
    source: String,
    /// 是否匹配“任意层级”：模式不含分隔符，或含 `**` 时按整条相对路径匹配。
    name_only: bool,
    tokens: Vec<Token>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Literal(char),
    AnyChar,
    AnyRun,
    AnyPath,
    Class {
        ranges: Vec<(char, char)>,
        negated: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobError(pub String);

impl fmt::Display for GlobError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.0)
    }
}

impl std::error::Error for GlobError {}

/// 单条规则的原始上限，避免超长模式拖慢热路径。
pub const MAX_PATTERN_LEN: usize = 200;
/// 规则条数上限。
pub const MAX_PATTERNS: usize = 64;

impl GlobPattern {
    /// 编译一条 glob。空模式、空白模式与超过长度上限的模式都视为非法。
    pub fn new(raw: &str) -> Result<Self, GlobError> {
        let source = raw.trim().replace('/', "\\");
        if source.is_empty() {
            return Err(GlobError("排除规则不能为空".to_string()));
        }
        if source.chars().count() > MAX_PATTERN_LEN {
            return Err(GlobError(format!(
                "排除规则过长（上限 {MAX_PATTERN_LEN} 个字符）：{raw}"
            )));
        }
        let name_only = !source.contains('\\');
        let tokens = compile(&source).map_err(|message| GlobError(format!("{message}：{raw}")))?;
        Ok(Self {
            source,
            name_only,
            tokens,
        })
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    /// 相对路径（`\` 分隔、无前导分隔符）是否命中。
    pub fn matches(&self, relative_path: &str) -> bool {
        let folded = relative_path.replace('/', "\\").to_lowercase();
        if folded.is_empty() {
            return false;
        }
        if self.name_only {
            let name = folded.rsplit('\\').next().unwrap_or(&folded);
            return match_tokens(&self.tokens, name);
        }
        // 含分隔符：整条相对路径匹配；若模式不以 `**` 开头，允许从任意层级开始
        // （`docs\*.tmp` 同时忽略 `a\docs\x.tmp`）。
        if match_tokens(&self.tokens, &folded) {
            return true;
        }
        if !starts_with_any_path(&self.tokens) {
            let mut rest = folded.as_str();
            while let Some(index) = rest.find('\\') {
                rest = &rest[index + 1..];
                if match_tokens(&self.tokens, rest) {
                    return true;
                }
            }
        }
        false
    }
}

fn starts_with_any_path(tokens: &[Token]) -> bool {
    matches!(tokens.first(), Some(Token::AnyPath))
}

/// 一组排除规则。
#[derive(Clone, Debug, Default)]
pub struct ExcludeRules {
    patterns: Vec<GlobPattern>,
}

impl ExcludeRules {
    pub fn empty() -> Self {
        Self::default()
    }

    /// 从原始字符串编译；返回规则集与逐条错误（错误不阻止应用其余合法规则）。
    pub fn compile(raw: &[String]) -> (Self, Vec<String>) {
        let mut patterns = Vec::new();
        let mut errors = Vec::new();
        for (index, item) in raw.iter().enumerate() {
            if index >= MAX_PATTERNS {
                errors.push(format!("排除规则最多 {MAX_PATTERNS} 条，已忽略其余规则"));
                break;
            }
            match GlobPattern::new(item) {
                Ok(pattern) => patterns.push(pattern),
                Err(error) => errors.push(error.to_string()),
            }
        }
        (Self { patterns }, errors)
    }

    pub fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }

    pub fn len(&self) -> usize {
        self.patterns.len()
    }

    pub fn patterns(&self) -> &[GlobPattern] {
        &self.patterns
    }

    /// 相对路径是否应被忽略。
    pub fn is_excluded(&self, relative_path: &str) -> bool {
        if self.patterns.is_empty() {
            return false;
        }
        let normalized = relative_path.replace('/', "\\");
        let normalized = normalized.trim_start_matches('\\');
        if normalized.is_empty() {
            return false;
        }
        self.patterns
            .iter()
            .any(|pattern| pattern.matches(normalized))
    }
}

fn compile(source: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = source.to_lowercase().chars().collect();
    let mut tokens = Vec::with_capacity(chars.len());
    let mut index = 0usize;
    while index < chars.len() {
        let current = chars[index];
        match current {
            '*' => {
                // `**` -> 任意层级；`***` 及以上按 `**` + `*` 处理。
                if chars.get(index + 1) == Some(&'*') {
                    tokens.push(Token::AnyPath);
                    index += 2;
                    while chars.get(index) == Some(&'*') {
                        index += 1;
                    }
                } else {
                    tokens.push(Token::AnyRun);
                    index += 1;
                }
            }
            '?' => {
                tokens.push(Token::AnyChar);
                index += 1;
            }
            '[' => {
                let (token, next) = parse_class(&chars, index)?;
                tokens.push(token);
                index = next;
            }
            _ => {
                tokens.push(Token::Literal(current));
                index += 1;
            }
        }
    }
    Ok(tokens)
}

fn parse_class(chars: &[char], start: usize) -> Result<(Token, usize), String> {
    let mut index = start + 1;
    let mut negated = false;
    if chars.get(index) == Some(&'!') || chars.get(index) == Some(&'^') {
        negated = true;
        index += 1;
    }
    let mut ranges: Vec<(char, char)> = Vec::new();
    let mut first = true;
    while index < chars.len() {
        let current = chars[index];
        if current == ']' && !first {
            return Ok((Token::Class { ranges, negated }, index + 1));
        }
        first = false;
        // `a-z` 视为范围；`-` 在开头或结尾按字面量处理。
        if chars.get(index + 1) == Some(&'-')
            && chars.get(index + 2).is_some_and(|next| *next != ']')
        {
            let end = chars[index + 2];
            if end < current {
                return Err("字符类范围顺序颠倒".to_string());
            }
            ranges.push((current, end));
            index += 3;
        } else {
            ranges.push((current, current));
            index += 1;
        }
    }
    Err("字符类缺少 `]`".to_string())
}

/// 动态规划匹配：`dp[i][j]` 表示 `tokens[i..]` 能否匹配 `text[j..]`。
///
/// 用 DP 而不是回溯递归：模式最长 200、相对路径通常几百字符，表规模可控，
/// 且不会因为 `**` 组合出现指数级回溯或递归爆栈。
fn match_tokens(tokens: &[Token], input: &str) -> bool {
    let text: Vec<char> = input.chars().collect();
    let pattern_len = tokens.len();
    let text_len = text.len();
    let row = text_len + 1;
    // 追加一列 "end" 状态，`state(i, j)` 直接索引。
    let mut dp = vec![false; (pattern_len + 1) * row];

    let set = |dp: &mut Vec<bool>, i: usize, j: usize, value: bool| {
        dp[i * row + j] = value;
    };
    let get = |dp: &Vec<bool>, i: usize, j: usize| dp[i * row + j];

    // 空模式只匹配空文本。
    set(&mut dp, pattern_len, text_len, true);

    for i in (0..pattern_len).rev() {
        for j in (0..=text_len).rev() {
            let value = match &tokens[i] {
                Token::AnyPath => get(&dp, i + 1, j) || (j < text_len && get(&dp, i, j + 1)),
                Token::AnyRun => {
                    get(&dp, i + 1, j) || (j < text_len && text[j] != '\\' && get(&dp, i, j + 1))
                }
                Token::AnyChar => j < text_len && text[j] != '\\' && get(&dp, i + 1, j + 1),
                Token::Literal(expected) => {
                    j < text_len && text[j] == *expected && get(&dp, i + 1, j + 1)
                }
                Token::Class { ranges, negated } => {
                    let hit = j < text_len && {
                        let current = text[j];
                        let inside = ranges
                            .iter()
                            .any(|(low, high)| current >= *low && current <= *high);
                        current != '\\' && inside != *negated
                    };
                    hit && get(&dp, i + 1, j + 1)
                }
            };
            set(&mut dp, i, j, value);
        }
    }

    get(&dp, 0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(items: &[&str]) -> ExcludeRules {
        let raw: Vec<String> = items.iter().map(|item| (*item).to_string()).collect();
        let (rules, errors) = ExcludeRules::compile(&raw);
        assert!(errors.is_empty(), "unexpected errors: {errors:?}");
        rules
    }

    #[test]
    fn name_only_pattern_matches_any_directory() {
        let rules = rules(&["*.tmp"]);
        assert!(rules.is_excluded("a.tmp"));
        assert!(rules.is_excluded("sub\\deeper\\b.TMP"));
        assert!(!rules.is_excluded("a.txt"));
    }

    #[test]
    fn pattern_with_separator_matches_relative_path_at_any_depth() {
        let rules = rules(&["docs\\*.tmp"]);
        assert!(rules.is_excluded("docs\\a.tmp"));
        assert!(rules.is_excluded("root\\docs\\a.tmp"));
        assert!(!rules.is_excluded("docs\\sub\\a.tmp"));
    }

    #[test]
    fn double_star_crosses_separators() {
        let rules = rules(&["node_modules\\**"]);
        assert!(rules.is_excluded("node_modules\\a\\b.js"));
        assert!(rules.is_excluded("x\\node_modules\\a.js"));
        assert!(!rules.is_excluded("node_modules2\\a.js"));
    }

    #[test]
    fn question_mark_and_classes_work() {
        let rules = rules(&["~$?*.docx", "[abc]*.log", "[!x]*.bin"]);
        assert!(rules.is_excluded("~$report.docx"));
        assert!(rules.is_excluded("a1.log"));
        assert!(!rules.is_excluded("x1.log"));
        assert!(rules.is_excluded("y.bin"));
        assert!(!rules.is_excluded("x.bin"));
    }

    #[test]
    fn matching_is_case_insensitive_and_separator_normalized() {
        let rules = rules(&["Cache\\**"]);
        assert!(rules.is_excluded("cache\\a\\b"));
        assert!(rules.is_excluded("CACHE/a/b"));
    }

    #[test]
    fn invalid_patterns_are_reported_but_others_still_apply() {
        let raw = vec!["".to_string(), "[unclosed".to_string(), "*.tmp".to_string()];
        let (rules, errors) = ExcludeRules::compile(&raw);
        assert_eq!(errors.len(), 2);
        assert_eq!(rules.len(), 1);
        assert!(rules.is_excluded("a.tmp"));
    }

    #[test]
    fn empty_rules_never_exclude() {
        let rules = ExcludeRules::empty();
        assert!(!rules.is_excluded("a.tmp"));
        assert!(rules.is_empty());
    }

    #[test]
    fn pattern_count_is_capped() {
        let raw: Vec<String> = (0..MAX_PATTERNS + 5).map(|i| format!("f{i}.tmp")).collect();
        let (rules, errors) = ExcludeRules::compile(&raw);
        assert_eq!(rules.len(), MAX_PATTERNS);
        assert!(errors.iter().any(|error| error.contains("最多")));
    }
}
