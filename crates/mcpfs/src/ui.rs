use std::fmt;
use std::io::{self, IsTerminal};
use std::sync::Once;

use cliclack::{StringCursor, Theme, ThemeState};
use console::{Term, style};

const LEFT_MARGIN: &str = "  ";
const MAX_LINE_COLS: usize = 92;

static INSTALL_THEME: Once = Once::new();

struct DefaultClackTheme;
impl Theme for DefaultClackTheme {}

struct McpfsTheme;

fn indent_block(rendered: String) -> String {
    let trailing_newline = rendered.ends_with('\n');
    let mut out = String::with_capacity(rendered.len() + 32);
    for (idx, line) in rendered.lines().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if !line.is_empty() {
            out.push_str(LEFT_MARGIN);
            out.push_str(line);
        }
    }
    if trailing_newline {
        out.push('\n');
    }
    out
}

fn effective_content_width() -> usize {
    let term_cols = usize::from(Term::stderr().size().1);
    let available = if term_cols > 20 {
        term_cols.saturating_sub(LEFT_MARGIN.len() + 5)
    } else {
        MAX_LINE_COLS
    };
    available.min(MAX_LINE_COLS)
}

/// Wraps prose lines cleanly to `<= 92` columns while preserving explicit
/// newlines and never breaking single long tokens (such as clickable URLs).
pub fn wrap_for_rail(text: &str) -> String {
    let max_cols = effective_content_width();
    let mut wrapped_lines = Vec::new();
    for raw_line in text.lines() {
        if raw_line.chars().count() <= max_cols {
            wrapped_lines.push(raw_line.to_string());
            continue;
        }
        let mut current = String::new();
        for word in raw_line.split_whitespace() {
            let word_len = word.chars().count();
            if current.is_empty() {
                current.push_str(word);
            } else if current.chars().count() + 1 + word_len <= max_cols {
                current.push(' ');
                current.push_str(word);
            } else {
                wrapped_lines.push(current);
                current = word.to_string();
            }
        }
        if !current.is_empty() {
            wrapped_lines.push(current);
        }
    }
    wrapped_lines.join("\n")
}

impl Theme for McpfsTheme {
    fn format_intro(&self, title: &str) -> String {
        format!("\n{}", indent_block(DefaultClackTheme.format_intro(title)))
    }

    fn format_outro(&self, message: &str) -> String {
        let wrapped = wrap_for_rail(message);
        format!("{}\n", indent_block(DefaultClackTheme.format_outro(&wrapped)))
    }

    fn format_outro_cancel(&self, message: &str) -> String {
        let wrapped = wrap_for_rail(message);
        format!(
            "{}\n",
            indent_block(DefaultClackTheme.format_outro_cancel(&wrapped))
        )
    }

    fn format_header(&self, state: &ThemeState, prompt: &str) -> String {
        let wrapped = wrap_for_rail(prompt);
        indent_block(DefaultClackTheme.format_header(state, &wrapped))
    }

    fn format_footer_with_message(&self, state: &ThemeState, message: &str) -> String {
        indent_block(DefaultClackTheme.format_footer_with_message(state, message))
    }

    fn format_input(&self, state: &ThemeState, cursor: &StringCursor) -> String {
        indent_block(DefaultClackTheme.format_input(state, cursor))
    }

    fn format_placeholder(&self, state: &ThemeState, cursor: &StringCursor) -> String {
        indent_block(DefaultClackTheme.format_placeholder(state, cursor))
    }

    fn format_select_item(
        &self,
        state: &ThemeState,
        selected: bool,
        label: &str,
        hint: &str,
    ) -> String {
        indent_block(DefaultClackTheme.format_select_item(state, selected, label, hint))
    }

    fn format_multiselect_item(
        &self,
        state: &ThemeState,
        selected: bool,
        active: bool,
        label: &str,
        hint: &str,
    ) -> String {
        indent_block(DefaultClackTheme.format_multiselect_item(
            state, selected, active, label, hint,
        ))
    }

    fn format_confirm(&self, state: &ThemeState, confirm: bool) -> String {
        indent_block(DefaultClackTheme.format_confirm(state, confirm))
    }

    fn format_progress_with_state(
        &self,
        msg: &str,
        grouped: bool,
        last: bool,
        state: &ThemeState,
    ) -> String {
        let wrapped = wrap_for_rail(msg);
        indent_block(DefaultClackTheme.format_progress_with_state(
            &wrapped, grouped, last, state,
        ))
    }

    fn format_note_with_symbol(
        &self,
        is_outro: bool,
        symbol: &str,
        prompt: &str,
        message: &str,
    ) -> String {
        let wrapped = wrap_for_rail(message);
        indent_block(DefaultClackTheme.format_note_with_symbol(
            is_outro, symbol, prompt, &wrapped,
        ))
    }

    fn format_log_with_spacing(&self, text: &str, symbol: &str, spacing: bool) -> String {
        let wrapped = wrap_for_rail(text);
        indent_block(DefaultClackTheme.format_log_with_spacing(&wrapped, symbol, spacing))
    }
}

/// Presentation mode for CLI output: rich Clack guide-rail UI on interactive
/// color TTYs, or clean plain text when piped or `NO_COLOR` is set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiMode {
    RichTty,
    Plain,
}

impl UiMode {
    pub fn detect() -> Self {
        let is_tty = io::stdout().is_terminal() && io::stderr().is_terminal();
        let no_color = std::env::var_os("NO_COLOR").is_some();
        let dumb_term = std::env::var("TERM").ok().as_deref() == Some("dumb");
        if is_tty && !no_color && !dumb_term {
            Self::RichTty
        } else {
            Self::Plain
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct CliUi {
    mode: UiMode,
}

impl CliUi {
    pub fn detect() -> Self {
        let mode = UiMode::detect();
        if mode == UiMode::RichTty {
            INSTALL_THEME.call_once(|| cliclack::set_theme(McpfsTheme));
        }
        Self { mode }
    }

    pub fn is_rich(&self) -> bool {
        self.mode == UiMode::RichTty
    }

    pub fn rail_prompt_prefix(&self) -> String {
        if self.is_rich() {
            format!("{LEFT_MARGIN}{}  ", style("│").bright().black())
        } else {
            String::new()
        }
    }

    pub fn intro(&self, title: &str) {
        if self.is_rich() {
            let badge = style(format!(" {title} ")).on_cyan().black().bold();
            let _ = cliclack::intro(badge);
        }
    }

    pub fn outro(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::outro(message);
        }
    }

    pub fn outro_cancel(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::outro_cancel(message);
        }
    }

    pub fn success(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::log::success(message);
        } else {
            println!("✓ {message}");
        }
    }

    pub fn success_list(&self, heading: &str, items: &[String]) {
        if self.is_rich() {
            if items.len() <= 1 {
                let single = items
                    .first()
                    .map(|p| format!("{heading} ({p})"))
                    .unwrap_or_else(|| heading.to_string());
                let _ = cliclack::log::success(single);
            } else {
                let body = std::iter::once(heading.to_string())
                    .chain(items.iter().map(|p| style(p).dim().to_string()))
                    .collect::<Vec<_>>()
                    .join("\n");
                let _ = cliclack::log::success(body);
            }
        } else {
            println!("✓ {heading} ({})", items.join(", "));
        }
    }

    pub fn step(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::log::step(message);
        } else {
            println!("{message}");
        }
    }

    pub fn info(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::log::info(message);
        } else {
            println!("{message}");
        }
    }

    pub fn remark(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::log::remark(message);
        } else {
            println!("  {message}");
        }
    }

    pub fn warning(&self, message: &str) {
        if self.is_rich() {
            let _ = cliclack::log::warning(message);
        } else {
            eprintln!("{message}");
        }
    }

    pub fn spinner(&self, message: &str) -> UiSpinner {
        if self.is_rich() {
            let sp = cliclack::spinner();
            sp.start(message);
            UiSpinner { inner: Some(sp) }
        } else {
            UiSpinner { inner: None }
        }
    }
}

pub struct UiSpinner {
    inner: Option<cliclack::ProgressBar>,
}

impl fmt::Debug for UiSpinner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UiSpinner")
            .field("active", &self.inner.is_some())
            .finish()
    }
}

impl UiSpinner {
    pub fn stop_success(self, message: &str) {
        match self.inner {
            Some(sp) => sp.stop(message),
            None => println!("✓ {message}"),
        }
    }

    pub fn stop_error(self, message: &str) {
        if let Some(sp) = self.inner {
            sp.error(message);
        }
    }

    pub fn cancel(self, message: &str) {
        if let Some(sp) = self.inner {
            sp.cancel(message);
        }
    }

    pub fn clear(self) {
        if let Some(sp) = self.inner {
            sp.clear();
        }
    }
}
