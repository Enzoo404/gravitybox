//! Pure, platform-independent security policy evaluators for Windows Named Pipe peer identity,
//! process integrity levels, and elevated `TokenOwner` file-ownership boundaries.
//!
//! Kept free of Win32 FFI imports so negative security boundary unit tests can execute on any
//! host OS (including macOS/Linux CI) as well as native Windows `cargo test`.

#[cfg(test)]
pub(crate) const SECURITY_MANDATORY_UNTRUSTED_RID: u32 = 0x0000;
#[cfg(test)]
pub(crate) const SECURITY_MANDATORY_LOW_RID: u32 = 0x1000;
pub(crate) const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
#[cfg(test)]
pub(crate) const SECURITY_MANDATORY_MEDIUM_PLUS_RID: u32 = 0x2100;
pub(crate) const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;
#[cfg(test)]
pub(crate) const SECURITY_MANDATORY_SYSTEM_RID: u32 = 0x4000;

/// Strict same-user SID check for Named Pipe peers (client <-> server).
///
/// Always fails closed on `None` or empty SID bytes, and NEVER accepts `TokenOwner` /
/// `BUILTIN\Administrators` group fallback across different Windows users.
pub(crate) fn is_same_user_sid_bytes(expected_sid: Option<&[u8]>, actual_sid: Option<&[u8]>) -> bool {
    match (expected_sid, actual_sid) {
        (Some(expected), Some(actual)) if !expected.is_empty() && !actual.is_empty() => expected == actual,
        _ => false,
    }
}

/// Integrity level compatibility check for Named Pipe servers (`server_rid >= self_rid` and
/// unconditionally rejecting Untrusted / Low-IL / AppContainer servers below Medium-IL).
///
/// Fails closed if either integrity level RID cannot be queried.
pub(crate) fn is_compatible_integrity_level(server_rid: Option<u32>, self_rid: Option<u32>) -> bool {
    let (Some(server), Some(current)) = (server_rid, self_rid) else {
        return false;
    };
    server >= SECURITY_MANDATORY_MEDIUM_RID && server >= current
}

/// File-ownership SID policy supporting elevated UAC sessions without weakening non-elevated
/// boundaries or allowing cross-user ownership.
///
/// - Always accepts when `file_owner_sid == self_user_sid`.
/// - Under an elevated Windows session (`self_integrity_rid >= SECURITY_MANDATORY_HIGH_RID`),
///   newly created files are stamped with the token's default `TokenOwner` (commonly
///   `BUILTIN\Administrators`), so `file_owner_sid == self_token_owner_sid` is accepted ONLY when
///   the current process is genuinely elevated (`>= High-IL`).
/// - Rejects missing/empty SIDs, foreign user SIDs, and non-elevated `TokenOwner` mismatches.
pub(crate) fn is_allowed_file_owner_sid(
    file_owner_sid: Option<&[u8]>,
    self_user_sid: Option<&[u8]>,
    self_token_owner_sid: Option<&[u8]>,
    self_integrity_rid: Option<u32>,
) -> bool {
    let (Some(file_owner), Some(self_user)) = (file_owner_sid, self_user_sid) else {
        return false;
    };
    if file_owner.is_empty() || self_user.is_empty() {
        return false;
    }
    if file_owner == self_user {
        return true;
    }
    let is_elevated = self_integrity_rid.is_some_and(|rid| rid >= SECURITY_MANDATORY_HIGH_RID);
    if !is_elevated {
        return false;
    }
    match self_token_owner_sid {
        Some(token_owner) if !token_owner.is_empty() => file_owner == token_owner,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PipeIdentityFailure {
    Sid,
    Integrity,
    Pid,
    Exe,
}

impl PipeIdentityFailure {
    pub(crate) fn reason_code(self) -> &'static str {
        match self {
            Self::Sid => "sid_mismatch",
            Self::Integrity => "integrity_mismatch",
            Self::Pid => "pid_mismatch",
            Self::Exe => "exe_mismatch",
        }
    }
}

pub(crate) struct PipePeerIdentityInput<'a> {
    pub self_user_sid: Option<&'a [u8]>,
    pub server_user_sid: Option<&'a [u8]>,
    pub self_integrity_rid: Option<u32>,
    pub server_integrity_rid: Option<u32>,
    pub server_pid: u32,
    pub expected_pid: Option<u32>,
    pub exe_matches: bool,
}

/// Evaluate all Named Pipe server identity invariants in strict fail-closed order:
/// 1. Same Windows `TokenUser` SID (never falls back to `TokenOwner` / Administrators group)
/// 2. Compatible integrity level (`server_rid >= self_rid` and `>= Medium-IL`, rejecting Low-IL)
/// 3. Expected server PID (when supplied)
/// 4. Expected server executable image filter
pub(crate) fn evaluate_pipe_server_identity(
    input: &PipePeerIdentityInput<'_>,
) -> Result<(), PipeIdentityFailure> {
    if !is_same_user_sid_bytes(input.self_user_sid, input.server_user_sid) {
        return Err(PipeIdentityFailure::Sid);
    }
    if !is_compatible_integrity_level(input.server_integrity_rid, input.self_integrity_rid) {
        return Err(PipeIdentityFailure::Integrity);
    }
    if let Some(exp_pid) = input.expected_pid {
        if input.server_pid == 0 || input.server_pid != exp_pid {
            return Err(PipeIdentityFailure::Pid);
        }
    }
    if !input.exe_matches {
        return Err(PipeIdentityFailure::Exe);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER_A_SID: &[u8] = b"S-1-5-21-1000-2000-3000-1001";
    const USER_B_SID: &[u8] = b"S-1-5-21-1000-2000-3000-1002";
    const BUILTIN_ADMINS_SID: &[u8] = b"S-1-5-32-544";
    const FOREIGN_GROUP_SID: &[u8] = b"S-1-5-32-545";

    #[test]
    fn rejects_cross_user_and_missing_sids_for_named_pipe() {
        assert!(is_same_user_sid_bytes(Some(USER_A_SID), Some(USER_A_SID)));
        assert!(!is_same_user_sid_bytes(Some(USER_A_SID), Some(USER_B_SID)));
        assert!(!is_same_user_sid_bytes(
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID)
        ));
        assert!(!is_same_user_sid_bytes(Some(USER_A_SID), None));
        assert!(!is_same_user_sid_bytes(None, Some(USER_A_SID)));
        assert!(!is_same_user_sid_bytes(Some(b""), Some(b"")));

        // Full pipe identity verdict rejects cross-user server even if PID, IL, and exe match.
        let cross_user = evaluate_pipe_server_identity(&PipePeerIdentityInput {
            self_user_sid: Some(USER_A_SID),
            server_user_sid: Some(USER_B_SID),
            self_integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            server_integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            server_pid: 4242,
            expected_pid: Some(4242),
            exe_matches: true,
        });
        assert_eq!(cross_user, Err(PipeIdentityFailure::Sid));
        assert_eq!(cross_user.unwrap_err().reason_code(), "sid_mismatch");

        // Named pipe identity MUST reject BUILTIN\Administrators TokenOwner substituting for TokenUser.
        let admin_group_spoof = evaluate_pipe_server_identity(&PipePeerIdentityInput {
            self_user_sid: Some(USER_A_SID),
            server_user_sid: Some(BUILTIN_ADMINS_SID),
            self_integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            server_integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            server_pid: 4242,
            expected_pid: Some(4242),
            exe_matches: true,
        });
        assert_eq!(admin_group_spoof, Err(PipeIdentityFailure::Sid));
    }

    #[test]
    fn rejects_low_il_untrusted_downgraded_and_unknown_integrity_levels() {
        // Low-IL / Untrusted pipe squatters MUST be rejected against Medium, High, and even Low self.
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_LOW_RID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_UNTRUSTED_RID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_LOW_RID),
            Some(SECURITY_MANDATORY_LOW_RID)
        ));
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_LOW_RID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));

        // Medium server MUST be rejected when client is elevated High-IL (`server_rid < self_rid`).
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_MEDIUM_RID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_MEDIUM_PLUS_RID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));

        // Missing integrity levels fail closed.
        assert!(!is_compatible_integrity_level(
            None,
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(!is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_MEDIUM_RID),
            None
        ));
        assert!(!is_compatible_integrity_level(None, None));

        // Equal or higher integrity levels (>= Medium) pass.
        assert!(is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_MEDIUM_RID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_MEDIUM_PLUS_RID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_HIGH_RID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_HIGH_RID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(is_compatible_integrity_level(
            Some(SECURITY_MANDATORY_SYSTEM_RID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));

        // Full pipe identity verdict reports IntegrityMismatch for Low-IL same-user squatter.
        let low_il = evaluate_pipe_server_identity(&PipePeerIdentityInput {
            self_user_sid: Some(USER_A_SID),
            server_user_sid: Some(USER_A_SID),
            self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
            server_integrity_rid: Some(SECURITY_MANDATORY_LOW_RID),
            server_pid: 4242,
            expected_pid: Some(4242),
            exe_matches: true,
        });
        assert_eq!(low_il, Err(PipeIdentityFailure::Integrity));
        assert_eq!(low_il.unwrap_err().reason_code(), "integrity_mismatch");
    }

    #[test]
    fn enforces_elevated_token_owner_sid_boundaries_and_rejects_misuse() {
        // Standard user owning their own file passes at Medium-IL.
        assert!(is_allowed_file_owner_sid(
            Some(USER_A_SID),
            Some(USER_A_SID),
            Some(USER_A_SID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));

        // Elevated UAC admin (High-IL / System-IL) accepts files stamped with TokenOwner (BUILTIN\Administrators).
        assert!(is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_SYSTEM_RID)
        ));

        // Negative boundary 1: Non-elevated Medium-IL (or Low-IL / unknown IL) MUST NOT accept a
        // TokenOwner distinct from TokenUser (e.g. BUILTIN\Administrators).
        assert!(!is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_MEDIUM_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_LOW_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            None
        ));

        // Negative boundary 2: Even when elevated, a file owned by another user or unrelated group MUST be rejected.
        assert!(!is_allowed_file_owner_sid(
            Some(USER_B_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(FOREIGN_GROUP_SID),
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));

        // Negative boundary 3: Missing or empty SIDs always fail closed.
        assert!(!is_allowed_file_owner_sid(
            None,
            Some(USER_A_SID),
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            None,
            Some(BUILTIN_ADMINS_SID),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(BUILTIN_ADMINS_SID),
            Some(USER_A_SID),
            None,
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
        assert!(!is_allowed_file_owner_sid(
            Some(b""),
            Some(b""),
            Some(b""),
            Some(SECURITY_MANDATORY_HIGH_RID)
        ));
    }

    #[test]
    fn evaluates_pid_and_exe_verdicts_in_strict_order() {
        assert_eq!(
            evaluate_pipe_server_identity(&PipePeerIdentityInput {
                self_user_sid: Some(USER_A_SID),
                server_user_sid: Some(USER_A_SID),
                self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_pid: 100,
                expected_pid: Some(100),
                exe_matches: true,
            }),
            Ok(())
        );
        assert_eq!(
            evaluate_pipe_server_identity(&PipePeerIdentityInput {
                self_user_sid: Some(USER_A_SID),
                server_user_sid: Some(USER_A_SID),
                self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_pid: 101,
                expected_pid: Some(100),
                exe_matches: true,
            }),
            Err(PipeIdentityFailure::Pid)
        );
        assert_eq!(
            evaluate_pipe_server_identity(&PipePeerIdentityInput {
                self_user_sid: Some(USER_A_SID),
                server_user_sid: Some(USER_A_SID),
                self_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
                server_pid: 100,
                expected_pid: Some(100),
                exe_matches: false,
            }),
            Err(PipeIdentityFailure::Exe)
        );
    }
}
