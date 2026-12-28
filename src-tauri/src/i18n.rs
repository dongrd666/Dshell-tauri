//! Tiny runtime internationalisation.
//!
//! Provides a `t()` function that returns Chinese or English strings based on
//! the current language flag. The Slint-specific translation selection is not
//! needed in the Tauri port (the frontend handles its own i18n via React).

use std::sync::atomic::{AtomicU8, Ordering};

const ZH: u8 = 0;
const EN: u8 = 1;

static LANG: AtomicU8 = AtomicU8::new(ZH);

pub fn is_en() -> bool {
    LANG.load(Ordering::Relaxed) == EN
}

/// Pick the variant for the current language: `zh` is Chinese, `en` is English.
pub fn t(zh: &'static str, en: &'static str) -> &'static str {
    if is_en() {
        en
    } else {
        zh
    }
}
