use std::fmt;
use std::io::{self, IsTerminal};

use console::style;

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
        Self {
            mode: UiMode::detect(),
        }
    }

    pub fn is_rich(&self) -> bool {
        self.mode == UiMode::RichTty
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
