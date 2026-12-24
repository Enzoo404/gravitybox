use std::fmt::Display;
use std::sync::atomic::{AtomicBool, Ordering};

static IS_ENGLISH: AtomicBool = AtomicBool::new(false);

pub fn set_english(is_en: bool) {
    IS_ENGLISH.store(is_en, Ordering::Relaxed);
}

#[inline]
pub fn is_english() -> bool {
    IS_ENGLISH.load(Ordering::Relaxed)
}

#[inline]
pub fn tr(zh: &'static str, en: &'static str) -> &'static str {
    if is_english() {
        en
    } else {
        zh
    }
}

#[inline]
pub fn tr_s(zh: &'static str, en: &'static str) -> String {
    tr(zh, en).to_string()
}

#[inline]
pub fn tr_err<E: Display>(zh: &'static str, en: &'static str, err: E) -> String {
    if is_english() {
        format!("{}: {}", en, err)
    } else {
        format!("{}：{}", zh, err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switches_between_zh_and_en() {
        set_english(false);
        assert!(!is_english());
        assert_eq!(tr("中文", "English"), "中文");
        assert_eq!(tr_err("失败", "Failed", "io"), "失败：io");

        set_english(true);
        assert!(is_english());
        assert_eq!(tr("中文", "English"), "English");
        assert_eq!(tr_s("中文", "English"), "English");
        assert_eq!(tr_err("失败", "Failed", "io"), "Failed: io");

        // Restore default locale for sibling unit tests in same process.
        set_english(false);
    }
}
