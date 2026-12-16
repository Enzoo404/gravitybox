use super::*;
use std::path::PathBuf;

fn temp_state_dir(suffix: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "gb-config-test-{}-{}-{}",
        std::process::id(),
        stamp,
        suffix
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn default_ui_config_sets_privacy_mask_accounts_false() {
    let cfg = UiConfig::default();
    assert!(!cfg.privacy_mask_accounts);
    assert!(!cfg.auto_dictionary_sync_enabled);
}

#[test]
fn ui_config_patch_updates_auto_dictionary_sync_enabled() {
    let dir = temp_state_dir("dict-sync");
    let saved = save_config_patch(&dir, serde_json::json!({ "autoDictionarySyncEnabled": true }))
        .expect("save autoDictionarySyncEnabled patch");
    assert!(saved.auto_dictionary_sync_enabled);

    let loaded = load_config(&dir);
    assert!(loaded.auto_dictionary_sync_enabled);

    let serialized = serde_json::to_value(&loaded).expect("serialize UiConfig");
    assert_eq!(
        serialized.get("autoDictionarySyncEnabled"),
        Some(&Value::Bool(true))
    );
    assert!(serialized.get("auto_dictionary_sync_enabled").is_none());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn privacy_mask_accounts_serializes_as_camel_case() {
    let mut cfg = UiConfig::default();
    let default_json = serde_json::to_value(&cfg).unwrap();
    assert_eq!(default_json.get("privacyMaskAccounts"), Some(&Value::Bool(false)));
    assert!(default_json.get("privacy_mask_accounts").is_none());

    cfg.privacy_mask_accounts = true;
    let enabled_json = serde_json::to_value(&cfg).unwrap();
    assert_eq!(enabled_json.get("privacyMaskAccounts"), Some(&Value::Bool(true)));
}

#[test]
fn load_config_backward_compatible_when_privacy_mask_accounts_omitted() {
    let dir = temp_state_dir("compat");
    let legacy_json = serde_json::json!({
        "schema": 2,
        "lastPage": 1,
        "hudEnabled": false,
        "externalCustomKey": "preserved"
    });
    fs::write(
        dir.join("config.json"),
        serde_json::to_string_pretty(&legacy_json).unwrap(),
    )
    .unwrap();

    let mut loaded = load_config(&dir);
    assert!(!loaded.privacy_mask_accounts);
    assert_eq!(loaded.last_page, 1);
    assert!(!loaded.hud_enabled);

    loaded.privacy_mask_accounts = true;
    save_config(&dir, &loaded).unwrap();

    let reloaded = load_config(&dir);
    assert!(reloaded.privacy_mask_accounts);

    let raw: Value = serde_json::from_str(&fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
    assert_eq!(raw.get("privacyMaskAccounts"), Some(&Value::Bool(true)));
    assert_eq!(
        raw.get("externalCustomKey"),
        Some(&Value::String("preserved".to_string()))
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn save_config_patch_merges_partial_fields_concurrently_without_lost_updates() {
    let dir = temp_state_dir("partial-merge");
    fs::write(
        dir.join("config.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "schema": 2,
            "lastPage": 2,
            "appLanguage": "en",
            "externalCustomKey": "keep-me"
        }))
        .unwrap(),
    )
    .unwrap();

    let dir1 = dir.clone();
    let dir2 = dir.clone();
    let t1 = std::thread::spawn(move || {
        save_config_patch(&dir1, serde_json::json!({ "themeMode": "dark" })).unwrap()
    });
    let t2 = std::thread::spawn(move || {
        save_config_patch(&dir2, serde_json::json!({ "privacyMaskAccounts": true })).unwrap()
    });
    t1.join().unwrap();
    t2.join().unwrap();

    let reloaded = load_config(&dir);
    assert_eq!(reloaded.theme_mode, "dark");
    assert!(reloaded.privacy_mask_accounts);
    assert_eq!(reloaded.last_page, 2);
    assert_eq!(reloaded.app_language.as_deref(), Some("en"));

    // Explicit null clears optional appLanguage while preserving other fields
    let cleared = save_config_patch(&dir, serde_json::json!({ "appLanguage": null })).unwrap();
    assert!(cleared.app_language.is_none());
    assert_eq!(cleared.theme_mode, "dark");

    let raw: Value = serde_json::from_str(&fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
    assert_eq!(
        raw.get("externalCustomKey"),
        Some(&Value::String("keep-me".to_string()))
    );
    assert!(raw.get("appLanguage").is_none());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn migrates_legacy_five_page_navigation_to_six_pages_once() {
    let dir = temp_state_dir("nav-migrate");

    // 1.3.2 first upgrade: 2(Usage)->2, 3(Settings)->4, 4(About)->5
    for (old_idx, expected_idx, expected_key) in [
        (2u32, 2u32, "usage"),
        (3u32, 4u32, "settings"),
        (4u32, 5u32, "about"),
    ] {
        fs::write(
            dir.join("config.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "schema": 2,
                "lastPage": old_idx
            }))
            .unwrap(),
        )
        .unwrap();
        let loaded = load_config(&dir);
        assert_eq!(loaded.navigation_version, Some(6));
        assert_eq!(loaded.last_page, expected_idx);
        assert_eq!(loaded.last_page_key.as_deref(), Some(expected_key));
    }

    // Second launch after migration: lastPage=3 with navigationVersion=6 stays on Insights
    let saved = save_config_patch(
        &dir,
        serde_json::json!({
            "lastPage": 3,
            "lastPageKey": "insights",
            "navigationVersion": 6
        }),
    )
    .unwrap();
    assert_eq!(saved.last_page, 3);
    assert_eq!(saved.last_page_key.as_deref(), Some("insights"));
    let reloaded = load_config(&dir);
    assert_eq!(reloaded.navigation_version, Some(6));
    assert_eq!(reloaded.last_page, 3);
    assert_eq!(reloaded.last_page_key.as_deref(), Some("insights"));

    // 1.4.0 preview config without navigationVersion but lastPage=5 stays on About
    fs::write(
        dir.join("config.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "schema": 2,
            "lastPage": 5
        }))
        .unwrap(),
    )
    .unwrap();
    let preview = load_config(&dir);
    assert_eq!(preview.navigation_version, Some(6));
    assert_eq!(preview.last_page, 5);
    assert_eq!(preview.last_page_key.as_deref(), Some("about"));

    let _ = fs::remove_dir_all(&dir);
}
