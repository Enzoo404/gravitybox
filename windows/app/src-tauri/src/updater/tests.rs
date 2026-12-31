use super::*;

fn temp_test_dir(tag: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = strip_verbatim_prefix(&std::env::temp_dir()).join(format!(
        "gb-updater-test-{}-{}-{}",
        tag,
        std::process::id(),
        stamp
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn build_minimal_pe_with_version_and_identity(
    major: u16,
    minor: u16,
    patch: u16,
    include_version_info: bool,
    include_identity: bool,
) -> Vec<u8> {
    let mut data = vec![0u8; 2048];
    // DOS header
    data[0] = b'M';
    data[1] = b'Z';
    let pe_off: u32 = 0x80;
    data[60..64].copy_from_slice(&pe_off.to_le_bytes());
    // PE header
    let p = pe_off as usize;
    data[p..p + 4].copy_from_slice(b"PE\0\0");
    // NumberOfSections = 1
    data[p + 6..p + 8].copy_from_slice(&1u16.to_le_bytes());
    // SizeOfOptionalHeader = 0
    data[p + 20..p + 22].copy_from_slice(&0u16.to_le_bytes());
    // Section header `.rsrc` at p + 24
    let s = p + 24;
    data[s..s + 5].copy_from_slice(b".rsrc");
    let rsrc_ptr: u32 = 512;
    let rsrc_size: u32 = 512;
    data[s + 16..s + 20].copy_from_slice(&rsrc_size.to_le_bytes());
    data[s + 20..s + 24].copy_from_slice(&rsrc_ptr.to_le_bytes());
    if include_version_info {
        let v = (rsrc_ptr as usize) + 64;
        data[v..v + 4].copy_from_slice(&0xFEEF_04BDu32.to_le_bytes());
        data[v + 4..v + 8].copy_from_slice(&0x0001_0000u32.to_le_bytes());
        let ms: u32 = ((major as u32) << 16) | (minor as u32);
        let ls: u32 = (patch as u32) << 16;
        data[v + 8..v + 12].copy_from_slice(&ms.to_le_bytes());
        data[v + 12..v + 16].copy_from_slice(&ls.to_le_bytes());
    }
    if include_identity {
        let id_bytes = [
            encode_utf16le_bytes("ProductName"),
            encode_utf16le_bytes("GravityBox"),
        ]
        .concat();
        let dst = (rsrc_ptr as usize) + 200;
        data[dst..dst + id_bytes.len()].copy_from_slice(&id_bytes);
    }
    data
}

fn build_minimal_pe_with_version(major: u16, minor: u16, patch: u16) -> Vec<u8> {
    build_minimal_pe_with_version_and_identity(major, minor, patch, true, true)
}

#[test]
fn raw_args_preserve_spaces_without_quoting_d_flag_and_reject_unsafe_paths() {
    let ok = build_nsis_silent_upgrade_raw_args(4321, r"C:\Apps Dir\GravityBox Preview\")
        .expect("path with spaces must succeed");
    assert_eq!(ok, r"/S /WAITPID=4321 /LAUNCH /D=C:\Apps Dir\GravityBox Preview");
    assert!(build_nsis_silent_upgrade_raw_args(0, r"C:\GravityBox").is_err());
    assert!(build_nsis_silent_upgrade_raw_args(123, r"C:\").is_err());
    assert!(build_nsis_silent_upgrade_raw_args(123, r"\\server\share\GravityBox").is_err());
    assert!(build_nsis_silent_upgrade_raw_args(123, r#"C:\App" /evil"#).is_err());
    assert!(build_nsis_silent_upgrade_raw_args(123, r"C:\App\..\Other").is_err());
}

#[test]
fn install_mode_detection_distinguishes_nsis_scoop_and_portable() {
    let root = temp_test_dir("modes");
    let core_main = |d: &Path| {
        fs::create_dir_all(d.join("resources").join("core").join("dist")).unwrap();
        fs::write(
            d.join("resources").join("core").join("dist").join("main.js"),
            b"//",
        )
        .unwrap();
    };

    // 1. NSIS
    let nsis_dir = root.join("nsis-app");
    core_main(&nsis_dir);
    fs::write(nsis_dir.join("Uninstall.exe"), b"uninst").unwrap();
    fs::write(
        nsis_dir.join(".gb-install-manifest.txt"),
        "product=GravityBox\nversion=1.4.0\n",
    )
    .unwrap();
    let env_nsis = detect_install_environment_in(&nsis_dir, false, Some(&nsis_dir));
    assert_eq!(env_nsis.install_mode, "nsis");
    assert!(env_nsis.install_dir.is_some());

    // Isolated instance must never report nsis
    let env_iso = detect_install_environment_in(&nsis_dir, true, Some(&nsis_dir));
    assert_eq!(env_iso.install_mode, "portable");

    // 2. Scoop (by metadata files)
    let scoop_dir = root.join("scoop-app");
    core_main(&scoop_dir);
    fs::write(scoop_dir.join("manifest.json"), b"{}").unwrap();
    fs::write(scoop_dir.join("install.json"), b"{}").unwrap();
    let env_scoop = detect_install_environment_in(&scoop_dir, false, None);
    assert_eq!(env_scoop.install_mode, "scoop");

    // 3. Portable ZIP (no Uninstall.exe)
    let zip_dir = root.join("zip-app");
    core_main(&zip_dir);
    let env_zip = detect_install_environment_in(&zip_dir, false, None);
    assert_eq!(env_zip.install_mode, "portable");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn verify_cached_installer_checks_semver_sha256_and_pe_version() {
    let dir = temp_test_dir("verify");
    let ver = "1.5.0";
    let exe_name = installer_file_name(ver);
    let exe_path = dir.join(&exe_name);
    let sha_path = dir.join(format!("{}.sha256", exe_name));

    let pe_bytes = build_minimal_pe_with_version(1, 5, 0);
    fs::write(&exe_path, &pe_bytes).unwrap();
    let (digest, _) = compute_file_sha256(&exe_path).unwrap();
    fs::write(&sha_path, format!("{}  {}\n", digest, exe_name)).unwrap();

    let verified = verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, None)
        .expect("valid installer must pass");
    assert!(
        verified.starts_with(dir.join("transactions")),
        "must verify and return private transaction copy"
    );
    assert_ne!(verified, exe_path);

    // Downgrade / same version rejected
    assert!(verify_cached_installer_with_expected(&dir, ver, "1.5.0", 512, true, None).is_err());

    // Mismatched authoritative expected_sha256 rejected (even if sidecar matches file)
    assert!(
        verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&"f".repeat(64))).is_err()
    );
    assert!(verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&digest)).is_ok());

    // Tampered hash rejected
    fs::write(&sha_path, format!("{}  {}\n", "0".repeat(64), exe_name)).unwrap();
    assert!(verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, None).is_err());

    // B05-02: Missing VS_FIXEDFILEINFO must fail when require_pe = true
    let no_ver_pe = build_minimal_pe_with_version_and_identity(1, 5, 0, false, true);
    fs::write(&exe_path, &no_ver_pe).unwrap();
    let (no_ver_digest, _) = compute_file_sha256(&exe_path).unwrap();
    fs::write(&sha_path, format!("{}  {}\n", no_ver_digest, exe_name)).unwrap();
    assert!(
        verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&no_ver_digest)).is_err()
    );

    // B05-02: Missing GravityBox ProductName identity must fail when require_pe = true
    let no_id_pe = build_minimal_pe_with_version_and_identity(1, 5, 0, true, false);
    fs::write(&exe_path, &no_id_pe).unwrap();
    let (no_id_digest, _) = compute_file_sha256(&exe_path).unwrap();
    fs::write(&sha_path, format!("{}  {}\n", no_id_digest, exe_name)).unwrap();
    assert!(
        verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, Some(&no_id_digest)).is_err()
    );

    // Mismatched PE version rejected
    let wrong_pe = build_minimal_pe_with_version(1, 4, 9);
    fs::write(&exe_path, &wrong_pe).unwrap();
    let (wrong_digest, _) = compute_file_sha256(&exe_path).unwrap();
    fs::write(&sha_path, format!("{}  {}\n", wrong_digest, exe_name)).unwrap();
    assert!(verify_cached_installer_with_expected(&dir, ver, "1.4.0", 512, true, None).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn reconcile_post_update_reports_success_and_rollback_and_cleans_obsolete_cache() {
    let root = temp_test_dir("reconcile");
    let state = root.join("state");
    let cache = root.join("cache");
    let install_dir = root.join("app");
    let backup_dir = install_dir.join(".gb-upgrade-backup");
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&cache).unwrap();
    fs::create_dir_all(install_dir.join("resources").join("core").join("dist")).unwrap();
    fs::create_dir_all(&backup_dir).unwrap();
    fs::write(install_dir.join("GravityBox.exe"), b"exe").unwrap();
    fs::write(
        install_dir
            .join("resources")
            .join("core")
            .join("dist")
            .join("main.js"),
        b"//",
    )
    .unwrap();
    fs::write(backup_dir.join("GravityBox.exe"), b"old-exe").unwrap();

    // Obsolete 1.4.0 cached installer should be cleaned; future 1.5.0 preserved
    let old_exe = cache.join(installer_file_name("1.4.0"));
    let new_exe = cache.join(installer_file_name("1.5.0"));
    fs::write(&old_exe, b"old").unwrap();
    fs::write(&new_exe, b"new").unwrap();

    // B05-06: staged_relaunch keeps backup & pending receipts until backend handshake commits
    write_pending_receipt(&state, "1.4.0", "1.5.0", &install_dir.to_string_lossy()).unwrap();
    fs::write(
        state.join("update-last-result.json"),
        r#"{"status":"staged_relaunch","targetVersion":"1.5.0"}"#,
    )
    .unwrap();
    assert!(reconcile_post_update(&state, &cache, "1.5.0").is_none());
    assert!(
        backup_dir.exists(),
        "backup must stay intact before backend handshake"
    );
    let committed = commit_post_update_after_backend_ready(&state, &cache, "1.5.0")
        .expect("commit after backend ready should return succeeded notice");
    assert_eq!(committed.status, "succeeded");
    assert!(
        !backup_dir.exists(),
        "backup should be removed after backend ready commit"
    );
    assert!(
        !new_exe.exists(),
        "installed 1.5.0 cache should be cleaned after commit"
    );

    // Rolled back result notice
    fs::write(&new_exe, b"new").unwrap();
    fs::write(
        state.join("update-last-result.json"),
        r#"{"status":"rolled_back","targetVersion":"1.5.0"}"#,
    )
    .unwrap();
    let notice = reconcile_post_update(&state, &cache, "1.4.0").expect("should report rollback");
    assert_eq!(notice.status, "rolled_back");
    assert_eq!(notice.version, "1.5.0");
    assert!(!old_exe.exists(), "obsolete <= current installer must be removed");
    assert!(new_exe.exists(), "newer installer must remain cached for retry");

    // Audit-#11: Missing or truncated update-last-result.json MUST NOT delete backup or claim success
    fs::create_dir_all(&backup_dir).unwrap();
    fs::write(backup_dir.join("GravityBox.exe"), b"old-exe").unwrap();
    write_pending_receipt(&state, "1.4.0", "1.5.0", &install_dir.to_string_lossy()).unwrap();
    assert!(
        reconcile_post_update(&state, &cache, "1.5.0").is_none(),
        "missing result file must not declare success before handshake"
    );
    assert!(
        backup_dir.exists(),
        "missing result file must preserve .gb-upgrade-backup"
    );
    assert!(
        state.join("update-pending.json").exists(),
        "missing result file must keep pending receipt for recovery"
    );
    assert!(
        commit_post_update_after_backend_ready(&state, &cache, "1.5.0").is_none(),
        "commit without explicit result file must stay in recovery protection"
    );
    assert!(backup_dir.exists());

    // Truncated / malformed result JSON must also preserve backup and receipts
    fs::write(state.join("update-last-result.json"), b"{\"status\":\"staged").unwrap();
    assert!(reconcile_post_update(&state, &cache, "1.5.0").is_none());
    assert!(commit_post_update_after_backend_ready(&state, &cache, "1.5.0").is_none());
    assert!(backup_dir.exists());
    mark_post_update_backend_failed(&state, "1.5.0");
    assert!(
        backup_dir.join("recovery-required.txt").is_file(),
        "backend failure with corrupt result must write recovery-required marker"
    );

    // Explicit ok result commits cleanly only after backend handshake with matching targetVersion
    fs::write(
        state.join("update-last-result.json"),
        r#"{"status":"ok","targetVersion":"1.5.0"}"#,
    )
    .unwrap();
    assert!(
        reconcile_post_update(&state, &cache, "1.5.0").is_none(),
        "reconcile_post_update must defer backup cleanup until backend handshake"
    );
    assert!(backup_dir.exists());
    let ok_notice = commit_post_update_after_backend_ready(&state, &cache, "1.5.0")
        .expect("commit with explicit ok result should report success");
    assert_eq!(ok_notice.status, "succeeded");
    assert_eq!(ok_notice.version, "1.5.0");
    assert!(!backup_dir.exists());
    assert!(
        !new_exe.exists(),
        "installed 1.5.0 cache should be cleaned after upgrade"
    );

    let _ = fs::remove_dir_all(&root);
}
