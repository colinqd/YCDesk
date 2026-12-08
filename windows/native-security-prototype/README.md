# Native Named Pipe ACL Prototype

This is an isolated Windows-only proof of concept. It is not linked into YCDesk, is not installed, and does not replace the Node.js service pipe.

## Build and run

Requires Visual Studio 2022 C++ build tools and CMake 3.20+:

    cmake -S windows/native-security-prototype -B build/native-security-prototype -A x64
    cmake --build build/native-security-prototype --config Release
    .\build\native-security-prototype\Release\ycdesk-pipe-prototype.exe --self-test

The self-test first starts a local server and client under the same logon. It then creates a temporary unprivileged local account, obtains a fresh interactive logon token with LogonUserW, and launches a denial probe with CreateProcessWithTokenW. The probe asserts that both the User SID and Logon SID differ from the server identity before attempting to open the pipe; it passes only when CreateFileW is rejected with ERROR_ACCESS_DENIED. The temporary account is deleted after the test. The server derives its current logon SID from its process token, creates the pipe with a protected DACL at creation time (SYSTEM full control and that logon SID read/write only), sets PIPE_REJECT_REMOTE_CLIENTS and FILE_FLAG_FIRST_PIPE_INSTANCE, inspects the resulting DACL and requires a present, protected, non-defaulted DACL with exactly the two expected allow ACEs and zero ACE flags, obtains the connected PID and binds it to a process handle, impersonates the pipe client only long enough to compare User SID, unique Logon SID, Session ID, and Authentication LUID with the server's expected identity, verifies that the impersonation token matches the connected process token, explicitly checks RevertToSelf before continuing protocol processing, and retains a fail-stop RAII fallback: if reverting fails on an early-return path, the standalone helper exits rather than continuing under the client identity. It accepts only a fixed four-byte PING request and returns PONG.

The client requests SECURITY_IDENTIFICATION, not delegation. This is deliberately a tiny protocol test, not the production HMAC/framing implementation.

## Important production gap

The Windows CI self-test now additionally creates a temporary local account and verifies that a process launched from a distinct interactive logon (different User SID and different Logon SID) receives ERROR_ACCESS_DENIED when opening the pipe. This is a CI-hosted cross-account/cross-logon DACL check, not a substitute for validation across multiple interactive sessions, a LocalSystem service deployment, remote SMB behavior, or every supported Windows release.

A production LocalSystem broker must not derive the intended interactive SID from its own SYSTEM token. The service must resolve the active/authorized logon SID from a trusted session-management path (for example, a validated WTS session token), bind that SID to the service's authenticated session lifecycle, and pass it to the helper over an inherited, explicitly controlled handle with strict startup framing. That integration is intentionally not implemented here.

No HMAC challenge-response, bounded stdio bridge, ProgramData file broker, installer integration, code signing, or fallback transition is included. Do not integrate this executable into production based solely on this prototype.


## ProgramData handle-access prototype

The second isolated executable, `ycdesk-programdata-prototype.exe`, exercises a separate file-access boundary:

- Creates a temporary test directory with a protected DACL for SYSTEM, Administrators, and the current test user.
- Opens and validates the directory handle with `FILE_FLAG_OPEN_REPARSE_POINT`, checking directory type, owner, DACL-present/protected/not-defaulted control bits, exact ACE set, exact access masks, and zero ACE inheritance flags.
- Verifies that the DACL is present, protected, and not defaulted; requires exactly the expected SYSTEM, Administrators, and test-user ACEs with exact access masks and zero ACE inheritance flags. A negative fixture confirms that an otherwise matching DACL with `OI`/`CI` inheritance flags is rejected.
- Opens child files relative to the already-validated directory handle through `NtCreateFile`, using a restricted single-component filename and `FILE_OPEN_REPARSE_POINT`.
- Validates file attributes, owner, DACL, reparse status, and hard-link count on the opened handle.
- Writes and flushes through the same handle, then atomically replaces a destination through `ntdll!NtSetInformationFile(FileRenameInformation)`, using the trusted directory handle as the rename root.
- Attempts to create a symbolic-link reparse point and verifies that the relative open returns the reparse point itself rather than following it. If the runner policy does not permit symbolic-link creation, the test prints an explicit `SKIP` marker.
- Creates a directory junction (the mount-point reparse tag) to an external temporary directory, opens it relative to the trusted directory handle with `FILE_OPEN_REPARSE_POINT`, and verifies that the junction itself is returned rather than its target.
- Exercises deterministic replacement-after-open interleavings in both directions (symlink replaced by a regular file, and a regular file replaced by a symlink). Validation and writes remain bound to the already-opened file handle, and an external target sentinel must remain unchanged.
- Renames the trusted directory while keeping its handle open, creates a decoy at the old pathname, and verifies that a child created relative to the original handle appears in the renamed directory, not in the decoy.
- Launches child processes that write and flush replacement content, then exit abruptly immediately before or immediately after the atomic rename. The parent verifies that the old complete value survives the pre-rename exit and the new complete value survives the post-rename exit.

Windows CI run `47498631611` completed the ProgramData self-test successfully. Its log confirms the inherited-ACE rejection, directory-junction non-following, both replacement-after-open interleavings, and abrupt child-process termination before/after atomic rename.

The process-termination test is not a power-loss, storage-controller-cache, kernel-crash, or filesystem-journal durability test.

This remains a test harness using a temporary directory under the current Windows account. It does not yet exercise the actual `%ProgramData%\\YCDesk` directory, LocalSystem service identity, other user/session tokens, actual volume mount-point attachment, multithreaded high-frequency adversarial replacement stress, or all supported Windows builds. The junction and replacement-after-open tests are deterministic handle-boundary checks, not a substitute for those runtime tests. It is not integrated into the Node service and is not evidence that the existing Node pathname-based access is safe.

The handle-relative rename uses the dynamically resolved native `NtSetInformationFile` entry point (information class 10, `FileRenameInformation`). This is an undocumented native API boundary and is strictly prototype code; it requires compatibility and threat-model review before any production use. Do not silently replace it with a path-based Win32 rename without re-evaluating the directory-entry race.


## Device-owner SID provisioner prototype

The third executable, `ycdesk-owner-sid-provisioner.exe`, is an isolated Windows prototype for the owner-record boundary. It is not wired into the installer, service, Electron application, or native pipe helper.

Build and run its elevated CI/self-test:

    .\build\native-security-prototype\Release\ycdesk-owner-sid-provisioner.exe --self-test

The self-test creates a uniquely named temporary HKLM key, applies a protected DACL, verifies that the key owner is Builtin Administrators and that the DACL contains exactly two non-inheritable `KEY_ALL_ACCESS` allow ACEs (LocalSystem and Builtin Administrators), writes a schema-versioned binary SID, reads it back, then verifies rejection of an extra Authenticated Users ACE, a `REG_SZ` SID substitution, and a malformed binary SID length/sub-authority count. The temporary key is deleted afterward. It requires an elevated Windows test process with permission to create and secure HKLM keys.

The read-only verification command checks the production registry key's exact owner, protected DACL, schema version, binary SID structure, and returns the validated owner SID:

    ycdesk-owner-sid-provisioner.exe --verify

It requires an identity permitted to read the protected key (LocalSystem or an elevated local administrator).

An explicit current-session provisioning probe is available:

    ycdesk-owner-sid-provisioner.exe --provision-current-session-owner --confirm-sid S-1-...

The command derives the process token's User SID and Session ID, requires a non-Session-0 WTSActive session, resolves that session's WTS username/domain back to a SID, and requires exact SID equality. This rejects the common over-the-shoulder UAC case where the elevated process runs as a different administrator from the interactive desktop user. It also requires the operator to type the exact `PROVISION <SID>` phrase interactively. The owner record is written only when the production key is newly created; an existing key or owner record is never repaired or overwritten by this prototype. It flushes and validates the record after writing.

The production registry key is `HKLM\SOFTWARE\YCDesk\Security`. Its protected DACL grants access only to LocalSystem and Builtin Administrators; the owner SID itself is data, not an ACL principal. The registry key owner is Builtin Administrators so the elevated setup operation can establish it without relying on `SeRestorePrivilege`. Ordinary users and the device owner receive no registry write ACE.

**Limitations / release gates:** this is not yet the final installer bootstrap. WTS account-name resolution is a consistency check, not a cryptographic substitute for an authenticated installer bootstrap; local account rename/domain edge cases and all supported Windows builds still need testing. The prototype does not implement a reviewed owner-change/recovery workflow, does not rotate the pipe key, and is not called by service startup. A production rollout must add signed installer integration, authenticated bootstrap provenance, exact registry ACL tests on supported Windows versions, and end-to-end tests under the real install/UAC flows. Failure must leave remote control unavailable; do not fall back to the current process username or the first enumerated session.


## WTS session-token identity audit prototype

The fourth executable, `ycdesk-wts-token-prototype.exe`, is a read-only identity probe; it does not launch processes or grant access.

Build and run the CI-safe token parser test:

    .\\build\\native-security-prototype\\Release\\ycdesk-wts-token-prototype.exe --self-test

The self-test reads the current process token and requires a valid User SID, exactly one `SE_GROUP_LOGON_ID` Logon SID, TokenSessionId, and AuthenticationId LUID.

The privileged audit mode is intentionally separate:

    ycdesk-wts-token-prototype.exe --audit-active-sessions

It refuses to run unless its process token is LocalSystem, enables `SeTcbPrivilege` only for WTS session enumeration/token acquisition, calls `WTSQueryUserToken` for active non-Session-0 sessions, and reports the four identity fields. The implementation restores the previous `SeTcbPrivilege` state on all return paths through scoped cleanup. It is not a production authorization decision and does not select a device owner, create a process, persist authorization, or implement session lifecycle. It must be exercised in a disposable VM under the actual LocalSystem service identity; hosted CI does not claim that coverage.

The WTS token prototype also supports a read-only owner-session selection audit:

    ycdesk-wts-token-prototype.exe --audit-owner-session

This mode is restricted to a LocalSystem process. It reads the provisioned owner SID only after validating the HKLM key owner, protected/non-defaulted DACL, exact SYSTEM + Builtin Administrators ACE set, schema version, and bounded binary SID. It then enumerates active non-Session-0 sessions, obtains each session token through WTSQueryUserToken, and extracts User SID, exactly one Logon SID, TokenSessionId, and AuthenticationId LUID. Any active-session token lookup or identity failure aborts the audit. It requires exactly one active session whose token User SID matches the provisioned owner SID; zero or multiple matches are denied.

Before reporting the candidate, it re-queries WTS state and obtains a fresh token, requiring the complete four-field identity tuple to remain unchanged. SeTcbPrivilege is restored to its exact previous state; if restoration cannot be confirmed, the prototype process terminates rather than continuing. This reduces stale-snapshot and Session-ID-reuse risk but cannot eliminate a logoff race after the final check. A production launcher must repeat the token/session validation immediately before process creation and bind the launched process to that exact tuple.

This remains a read-only prototype: it does not persist authorization, create processes, terminate stale clients, or integrate with the service/installer. The --self-test command runs on hosted Windows CI; --audit-owner-session must be tested separately in a disposable Windows VM as LocalSystem with a provisioned owner record. Hosted CI does not validate LocalSystem WTS token acquisition or real session lifecycle behavior.

## Token-bound interactive launcher prototype

The fifth executable, `ycdesk-token-bound-launcher.exe`, is an isolated LocalSystem Session 0-only prototype for launching the fixed YCDesk UI in the single provisioned owner session. It is not integrated into the service, Electron startup, installer, or Node session monitor.

Build and run the hosted-CI-safe checks:

    .\build\native-security-prototype\Release\ycdesk-token-bound-launcher.exe --self-test

The self-test checks all four identity tuple fields independently and validates strict 64-hex signer-certificate SHA-256 thumbprint parsing. The launcher reads the protected HKLM owner record, requires LocalSystem, selects exactly one active non-Session-0 owner session from WTS tokens, and uses the token's User SID, unique Logon SID, Session ID, and Authentication LUID. It revalidates the complete active owner-session set before process creation and periodically while the child is running.

The launch target is fixed to `%ProgramFiles%\YCDesk\YCDesk.exe`; callers cannot supply an executable path, arguments, working directory, token, or environment. The implementation obtains the Program Files directory through `SHGetKnownFolderPath`, rejects a final-component reparse point, checks the opened file's canonical final path, verifies Authenticode trust with revocation checking, and requires the signing certificate SHA-256 thumbprint to match a compile-time CMake trust anchor. The default pin is empty, which deliberately disables process creation. A deployment build must set `YC_DESK_EXPECTED_SIGNER_SHA256` to the exact 64-hex thumbprint of the product signing certificate; do not pass it at runtime or from renderer/user input. CMake rejects non-empty values that are not exactly 64 hexadecimal characters and generates the wide-string configuration header from that validated value.

The launcher uses `CreateEnvironmentBlock`, the `winsta0\default` desktop, a fixed working directory, `CreateProcessAsUserW`, and `bInheritHandles=FALSE`. It creates the process suspended, assigns it to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` job before later fallible steps, opens the created process token and verifies the same four-field identity tuple, then revalidates the WTS owner-session set before resuming. Launcher/service teardown closes the job and terminates the UI process tree. `SeTcbPrivilege` is enabled only for WTS token acquisition/revalidation and restored around those operations. `SeIncreaseQuotaPrivilege` and `SeAssignPrimaryTokenPrivilege` are restored immediately after process creation. The process handle is retained; if the owner-session identity tuple or active-session set changes, the exact child process is terminated.

**Limitations and required validation:** the default CI build intentionally cannot launch because no signer pin is configured. Hosted CI runs only the parser/identity self-tests; it does not exercise `WTSQueryUserToken` under LocalSystem, real `CreateProcessAsUserW`, UAC, desktop interaction, profile/environment behavior, signer pinning against the production certificate, or logoff races. The current NSIS configuration permits a custom installation directory and the product also has a portable target; this prototype intentionally supports only the default `%ProgramFiles%\\YCDesk` layout and will fail closed for other layouts. Production integration must provision and validate a protected machine-wide install path rather than relying on this prototype constant. The path/ACL model still needs a full protected installation-directory ACL review and real Windows VM adversarial tests. The prototype does not yet implement service IPC, restart/backoff policy, process re-use, event-driven session-change revocation, or integration with `handleUserLogon()`; its lifecycle monitor polls WTS state at approximately one-second intervals and is not the final immediate-revocation mechanism. Keep the current Session 0 `exec()` path out of any claim of interactive launch correctness; do not switch production over until the release gates in the integration design are met.
