# YCDesk v0.3 Windows Native Security VM Acceptance Plan

Status: **test plan only; no production approval**  
Applies to: PR #14–#16 native Windows security prototypes  
Baseline: `security/v0.3-phase1.7-token-bound-native-launcher`  
Policy: one provisioned device owner and at most one authorized interactive logon session per device. Multiple YCDesk client connections are permitted only inside that same authorized logon session.

## 1. Purpose and release boundary

This plan converts the prototype's unverified Windows operating-system assumptions into reproducible VM acceptance tests. GitHub-hosted Windows CI is limited to compilation and self-tests; it does not establish that a LocalSystem service can obtain WTS user tokens, launch a process on the interactive desktop, or revoke it correctly.

Passing this plan is necessary, but not by itself sufficient, for production integration. Until all mandatory cases pass on supported Windows builds:

- Keep PRs #14–#16 Draft and unmerged.
- Do not connect `ycdesk-token-bound-launcher.exe` to `service-daemon.js`, Electron, the installer, or the existing production launch path.
- Keep the signer pin empty in ordinary CI builds.
- Do not enable a permissive fallback to the current Node/Electron launch path.
- Treat every missing, ambiguous, inaccessible, or inconsistent identity/session result as a denial.

## 2. Required test environment

Use disposable, fully patched Windows VMs. Do not run destructive identity, service, registry, or ACL tests on a developer workstation or production device.

Record for every run:

| Field | Required evidence |
|---|---|
| OS | Windows edition, version, build, architecture, patch date |
| VM | Hypervisor/provider, snapshot identifier, Secure Boot state |
| Service | Service name, configured account, service start type, binary SHA-256 |
| Owner | Provisioned owner SID; redact account names where evidence is shared |
| Sessions | Session ID, WTS state, logon type (console/RDP), test case identifier |
| Binaries | SHA-256 of every executable/DLL; Authenticode signer subject and certificate SHA-256 |
| Build | Repository commit SHA, compiler/toolset, CMake version, build configuration |
| Result | Pass/fail/blocked, UTC timestamps, exit codes, relevant Windows event log entries |

Minimum VM matrix:

1. Windows 11 x64, current supported release.
2. Windows 10 x64 only if YCDesk still claims support for it.
3. A second supported Windows build to catch WTS/SCM/ACL behavior differences.

The test image must include at least two ordinary local accounts: the provisioned owner and a distinct non-owner. Neither account may be an administrator for ordinary interactive-session tests. Use a separate elevated administrator only for installation/provisioning.

## 3. Test harness prerequisite — implemented, but not yet VM-validated

The launcher exposes a console entry point (`--launch-owner`), not a Windows ServiceMain entry point, so it must not be registered directly with SCM. PR #18 now provides the separate `ycdesk-vm-acceptance-service.exe` host described in Section 4. Its presence satisfies the source-code prerequisite for beginning disposable-VM setup; it does not establish that the SCM or LocalSystem behavior works in practice.

The host must:

- Is explicitly named and marked as a test harness; it is not installed by the product installer.
- Starts a fixed, test-build launcher executable in Session 0 under its own LocalSystem token.
- Does not accept executable paths, arguments, environment variables, owner SIDs, or session IDs from an untrusted caller.
- Exposes only start/stop/status for the test run; no general-purpose command execution or arbitrary process launch.
- Stops and waits for its child on SCM stop, service failure, and parent teardown.
- Ideally logs the child PID, exit code, binary hash, and test correlation ID without logging secrets. **Not implemented by the current host:** use an independent trusted observer and record this as an outstanding harness-quality gap.
- Has a protected service binary path and service configuration; tests verify its service DACL and image path.
- Is compiled and tested separately from the production service. It must never be bundled into a release installer.

The source-level harness is now available, but until its real SCM/LocalSystem behavior is exercised on a disposable VM, all LocalSystem-dependent cases remain **BLOCKED**, not passed. Running the executable from an elevated administrator console is not an acceptable substitute.

## 4. Test-only LocalSystem service host

The isolated test host is built as `ycdesk-vm-acceptance-service.exe`. It is a Windows ServiceMain executable named `YCDeskVmAcceptanceHost`, validates that its own process token is LocalSystem in Session 0, and starts only the fixed sibling `ycdesk-token-bound-launcher.exe --launch-owner`. It accepts no runtime arguments except `--self-test`; it has no install command, no general-purpose process interface, and is not referenced by any product packaging target.

The service host is deliberately a **test harness**, not a production service. Install it only in a disposable VM from a protected directory (for example, `C:\Program Files\YCDesk-VM-Harness`) whose ACL grants write access only to SYSTEM and Administrators. Copy the matching launcher beside it. The launcher still resolves the signed UI under `%ProgramFiles%\YCDesk\YCDesk.exe`; the harness directory is separate.

Example elevated VM setup after copying the exact test-build binaries into that protected directory:

```powershell
$hostPath = "C:\Program Files\YCDesk-VM-Harness\ycdesk-vm-acceptance-service.exe"
sc.exe create YCDeskVmAcceptanceHost binPath= "`"$hostPath`"" start= demand obj= LocalSystem
sc.exe qc YCDeskVmAcceptanceHost
sc.exe sdshow YCDeskVmAcceptanceHost
sc.exe start YCDeskVmAcceptanceHost
sc.exe query YCDeskVmAcceptanceHost
sc.exe stop YCDeskVmAcceptanceHost
sc.exe delete YCDeskVmAcceptanceHost
```

Before starting, independently verify the service image path, service DACL, directory ACL chain, both executable hashes, and that the service account is LocalSystem. Do not use a service DACL that grants untrusted users SERVICE_CHANGE_CONFIG, WRITE_DAC, WRITE_OWNER, or SERVICE_START/STOP unless that control is explicitly required and reviewed. The host does not self-install or modify SCM configuration.

The host's SCM stop handler signals its service thread; the service thread terminates and waits for the launcher when stop is requested. The host also places the launcher in a kill-on-close Job Object. The launcher is responsible for its own kill-on-close Job Object and UI child supervision. Verify nested Job Object behavior and descendant cleanup in the VM; do not infer successful cleanup from the host's code path alone. If `AssignProcessToJobObject` fails, the launcher has not entered the host Job Object: the host keeps its primary thread suspended, repeatedly requests process termination, and does not release the process handle or report `SERVICE_STOPPED` until the process handle is signaled. In this branch, closing the empty Job Object is not treated as a child-cleanup guarantee. This deliberately favors preventing an untracked launcher from running over a prompt service stop; exercise this failure path under a debugger or fault-injection build in the disposable VM. Exercise SCM stop during normal running, launcher exit, and forced service-process termination. During `SERVICE_START_PENDING`, the host advertises no accepted controls (as required by the SCM service-state contract), so `sc.exe stop` is expected to be rejected rather than delivered to the handler. Test this explicitly: issue a stop while the service is start-pending, record the SCM response, verify the host either reaches RUNNING or reports a startup failure, and then stop it after RUNNING. Do not describe this as a successful in-process startup-cancellation test; startup cancellation would require a separately designed cancellation mechanism. The current host does not yet emit a structured audit log or independent binary-hash record, so collect those through a trusted external test observer.

The CI `--self-test` only checks the fixed sibling path construction. It does not test SCM registration, LocalSystem token state, WTS APIs, process launch, or desktop interaction.

**Harness path trust enforcement (source implemented; VM verification pending):** the host now resolves a fixed `%ProgramFiles%\\YCDesk-VM-Harness` root through `SHGetKnownFolderPath`; it rejects a host image outside that exact root, walks and opens every path component (including the volume root) with reparse-point opening semantics, rejects reparse points, checks each component's owner and DACL, rejects write-capable allow ACEs for principals other than SYSTEM, Administrators, and TrustedInstaller, verifies final canonical file paths, and retains read-only-sharing handles for the directory chain and both executables until the launcher has been opened by `CreateProcessW`. The CI self-test also checks that an untrusted temporary-directory ACL is rejected. This is a conservative ACL allow-list, not a complete Windows effective-access engine: unusual/object/callback ACE layouts fail closed; filesystem filter drivers, privileged administrators, pre-existing kernel-level access, and actual service image registration still require VM review. The file-handle sharing locks reduce path replacement/rename races during launch, but do not constitute a kernel-level CreateProcess-by-handle primitive. Real VM negative tests for ACL changes, reparse points, rename/replacement races, and the SCM-registered image path remain mandatory. the service host currently derives the launcher path from its own image path and calls `CreateProcessW` without validating the host image, launcher file, harness directory, or every parent directory's effective write/delete permissions. It also does not reject reparse points or pin the launcher binary hash/signature. A fixed sibling path is not a trust boundary if an untrusted principal can replace the sibling or redirect a path component. Therefore, the current host must be used only in a disposable VM after an independent administrator verifies the complete directory ACL chain, service image path/DACL, and both binary hashes; never place it in a user-writable, shared, downloaded, temporary, or portable directory. The preflight collector is evidence-only and does not establish this condition. **This is a blocker to treating the harness as self-protecting and a hard stop for any production reuse.** Before any broader use, implement handle-based path validation, reject reparse points, verify a protected installation root and effective access for all parent components, and bind process creation to the validated file identity so verification cannot be bypassed by replacement between check and launch. Add negative tests for standard-user replacement/rename attempts and path redirection.


Additional host-specific negative cases: (a) missing or renamed sibling launcher; (b) inaccessible or replaced host directory; (c) failure to create/configure the Job Object; (d) launcher process creation failure; (e) Job Object assignment failure; (f) `ResumeThread` failure; (g) SCM stop immediately after the service reports RUNNING; (h) launcher exits before or during stop; and (i) forced host termination. Confirm no suspended or orphaned launcher remains. The current host has no structured audit log, so capture PID, exit status, executable hashes, SCM transitions, and timestamps with an independent trusted observer.

Before installing or starting the test service, run the read-only preflight collector from an elevated PowerShell window after copying the exact build outputs into the protected harness directory:

```powershell
.\windows\native-security-prototype\Test-YCDeskVmHarnessPreflight.ps1 `
  -HarnessDirectory "C:\Program Files\YCDesk-VM-Harness" `
  -OutputPath ".\evidence\ycdesk-vm-harness-preflight.json"
```

The report records OS/build metadata, executable SHA-256 hashes, Authenticode summaries, the harness directory and each parent directory's SDDL/reparse-point status, and existing SCM configuration/security descriptor. It still does not calculate effective access from inherited ACEs or prove that untrusted principals cannot write/delete through another path; that remains an independent review gate. The collector creates the output directory when it does not already exist and rejects service names containing characters outside a conservative allowlist. It does not change SCM state or ACLs. Review the full parent-directory ACL chain and effective access separately; the script deliberately labels these as review-required rather than asserting a security PASS. Treat the report as restricted test evidence and redact machine-specific identifiers before sharing it.

## 5. Build and baseline self-tests

On the VM, build from the exact candidate commit with Visual Studio 2022 C++ tools and CMake 3.20+:

```powershell
cmake -S windows/native-security-prototype -B build/native-security-prototype -A x64
cmake --build build/native-security-prototype --config Release
```

Run each existing self-test and retain complete output:

```powershell
$bin = ".\build\native-security-prototype\Release"
& "$bin\ycdesk-pipe-prototype.exe" --self-test
if ($LASTEXITCODE -ne 0) { throw "pipe self-test failed" }
& "$bin\ycdesk-programdata-prototype.exe"
if ($LASTEXITCODE -ne 0) { throw "ProgramData self-test failed" }
& "$bin\ycdesk-owner-sid-provisioner.exe" --self-test
if ($LASTEXITCODE -ne 0) { throw "owner provisioner self-test failed" }
& "$bin\ycdesk-wts-token-prototype.exe" --self-test
if ($LASTEXITCODE -ne 0) { throw "WTS token self-test failed" }
& "$bin\ycdesk-token-bound-launcher.exe" --self-test
if ($LASTEXITCODE -ne 0) { throw "launcher self-test failed" }
```

These tests validate only their documented self-test coverage. They do not count as privileged WTS or interactive desktop tests.

## 5. Mandatory LocalSystem / WTS / process-launch tests

Run only after the test-only LocalSystem service host is reviewed and installed in the disposable VM.

| ID | Scenario | Expected result |
|---|---|---|
| LS-01 | Start test host under SCM as LocalSystem | Host token User SID is LocalSystem; TokenSessionId is 0 |
| LS-02 | Start WTS audit with no owner record | Deny; no process launch |
| LS-03 | Valid protected owner record; one active owner session | WTSQueryUserToken succeeds; all four identity fields are captured and internally consistent |
| LS-04 | Active non-owner session only | No owner match; deny |
| LS-05 | Two active sessions for the owner SID | Ambiguous owner; deny; no launch |
| LS-06 | Any active session token query fails | Entire selection fails closed; do not ignore the unreadable session |
| LS-07 | Missing SeTcbPrivilege or privilege cannot be enabled | Deny; no launch |
| LS-08 | Privilege restoration fails | Test process fail-stops; it must not continue with altered privilege state |
| LS-09 | Valid signed YCDesk executable and correct compile-time signer pin | Launch candidate on the owner desktop; verify process token tuple |
| LS-10 | Empty, malformed, or wrong signer pin | Deny; no child process |
| LS-11 | Executable unsigned, tampered, wrong publisher certificate, or revoked/untrusted chain | Deny; no child process |
| LS-12 | Child process token differs in User SID, Logon SID, Session ID, or Authentication LUID | Child remains suspended and is terminated; no UI becomes interactive |
| LS-13 | Child creation succeeds but Job Object assignment fails | Child is terminated and reaped; no orphan process |
| LS-14 | Launcher/service host stops while child is running | Job close / host teardown terminates the child process tree |
| LS-15 | Child exits normally | Launcher observes exact child exit and releases handles |

For each successful launch, independently inspect the child process token using a separate trusted test observer. Do not rely solely on the launcher's own log message.

## 6. Owner/session lifecycle and single-user policy

The policy is one authorized interactive logon session per device, not one client connection. Run the following cases with the owner and non-owner accounts:

| ID | Scenario | Expected result |
|---|---|---|
| SES-01 | Owner logs on at console | Exactly one owner session may be selected |
| SES-02 | Owner starts multiple YCDesk client connections within that same logon | Permitted subject to the configured connection limit |
| SES-03 | A second distinct user logs on while owner remains active | Second user is not authorized; no second launcher/session authorization |
| SES-04 | Fast User Switching from owner to another account | Old owner authorization and all old connections are revoked |
| SES-05 | Owner logs off | Child process tree and session-bound endpoints are terminated |
| SES-06 | Owner logs back on and Windows reuses the same Session ID | Old authorization is not reused; new token tuple must be independently validated |
| SES-07 | Owner disconnects/reconnects an RDP session | Apply the documented policy consistently; no stale authorization survives a logoff or identity change |
| SES-08 | RDP logon creates a second active owner session while console owner remains active | Multiple owner sessions are ambiguous; deny new authorization and revoke according to the final lifecycle policy |
| SES-09 | Session state changes between selection and process creation | Revalidation fails; suspended child is terminated |
| SES-10 | Session state changes after child resume | Production event-driven revocation must close the session endpoints and terminate the exact child |
| SES-11 | Unrelated non-owner logs on/off | Owner authorization remains bound to its unchanged four-field tuple; no identity widening |
| SES-12 | Session ID is reused by a different user/logon | Old tuple does not match; deny |

**Important:** the current launcher polls approximately once per second. This is prototype behavior and does not meet the required immediate/event-driven revocation policy. SES-04 through SES-10 cannot be marked as production acceptance until the event-driven service session-change path exists and is tested. Record measured event-to-revocation latency; do not label polling as immediate.

## 7. Owner record and registry security tests

Use the elevated provisioner only in the disposable VM. Before provisioning, record the intended owner token's User SID and Session ID from a trusted token inspection utility.

Required checks:

- Provision only the explicitly confirmed interactive owner SID.
- Registry key is `HKLM\SOFTWARE\YCDesk\Security`.
- Registry key owner is Builtin Administrators.
- DACL is protected, non-defaulted, and contains exactly the intended non-inheritable SYSTEM and Builtin Administrators full-control ACEs.
- Owner SID is stored as bounded binary SID data with the expected schema version.
- Ordinary users, including the device owner, cannot alter the key or values.
- Additional ACE, inherited ACE, broad principal, wrong owner, wrong registry value type, malformed SID, unsupported schema, or duplicate value must be rejected.
- Existing owner records must not be silently overwritten or repaired by the prototype.
- UAC over-the-shoulder elevation (administrator differs from interactive owner) must not accidentally provision the administrator as device owner.
- Owner change/recovery is not implemented by this prototype; treat it as a separate blocked production requirement.

Capture the key's owner, DACL, control flags, schema, value type, and SID bytes using a trusted independent inspection method. Redact usernames, but preserve SIDs in the restricted test record.

## 8. Installation path, directory ACL, and signer tests

The current launcher accepts only the default `%ProgramFiles%\YCDesk\YCDesk.exe`. The current installer permits a custom installation directory and the product has a portable target. Therefore, the prototype's path model is not yet compatible with all existing distribution modes.

Required tests and decisions:

1. Default Program Files installation: inspect owner, DACL, inheritance, reparse status, and write access for standard users on every parent directory and the executable.
2. Custom NSIS install directory: expected to fail closed until an installer-provisioned protected install-root record and native verification are implemented.
3. Portable package: expected to be unsupported by this privileged launcher; no fallback to a caller-supplied portable path.
4. Replace executable, parent directory, junction, symlink, or reparse point during verification: no untrusted executable may be launched.
5. Attempt write/delete/rename as a standard user while the launcher validates the file: access must be denied by the directory/file ACL, not merely by a transient open handle.
6. Valid certificate with wrong thumbprint: deny.
7. Correct thumbprint with invalid Authenticode chain/revocation result: deny.
8. Certificate renewal/rotation: only a separately reviewed build-time trust-anchor update may enable the new certificate. No runtime or renderer-controlled pin.
9. Verify the exact binary hash and certificate SHA-256 from an independent tool and compare to the build configuration.

**Current gap:** the prototype checks the final executable file but does not yet enforce a complete installation-root registry record and parent-directory ACL policy. A passing file-signature check alone does not close path replacement or installation trust.

## 9. ProgramData and Named Pipe production-boundary tests

The existing prototypes are isolated from the production Node service. The following tests remain required before any cutover:

- Run the ProgramData handle tests against the actual `%ProgramData%\YCDesk` directory under the intended LocalSystem service identity.
- Verify exact directory and file owners, protected DACLs, ACE masks/flags, reparse status, hard-link count, size bounds, and handle-bound operations.
- Exercise symlink, junction, volume mount point, hard-link, directory replacement, and concurrent adversarial rename cases.
- Verify atomic replacement preserves the previous valid file for every pre-commit failure.
- Validate crash recovery separately from power-loss durability; do not claim power-loss safety based on process termination tests.
- Run Named Pipe creation under LocalSystem with the validated owner Logon SID, exact creation-time protected DACL, `PIPE_REJECT_REMOTE_CLIENTS`, and no broad ACE.
- Test distinct users and distinct logon sessions; unauthorized clients must receive access denied.
- Test malformed HMAC, replay, oversized frames, invalid framing, slow clients, queue exhaustion, helper crash, and restart.
- Verify no production code path starts the legacy Node named pipe or falls back to pathname-based ProgramData access after cutover.

## 10. Evidence and result format

For every case, record one of:

- `PASS`: exact expected behavior observed and evidence attached.
- `FAIL`: behavior differed; include reproduction and logs.
- `BLOCKED`: prerequisite or implementation is missing.
- `NOT RUN`: intentionally not executed; provide reason.

Use this record template:

```text
Test ID:
Commit SHA:
VM / OS build:
Service identity:
Owner SID:
Session type / ID:
Binary SHA-256:
Signer certificate SHA-256:
Start UTC:
End UTC:
Expected:
Observed:
Result: PASS | FAIL | BLOCKED | NOT RUN
Exit code / Win32 error:
Evidence files:
Reviewer:
```

Do not include passwords, DPAPI plaintext, signaling tokens, pipe keys, private keys, or other secrets in logs or evidence.

## 11. Release gates

The native boundary is not eligible for production integration until all applicable items are closed:

- [ ] Test-only LocalSystem service host is implemented and reviewed.
- [ ] Test harness host/launcher path trust is enforced in code (not merely described by preflight evidence); parent-directory replacement and reparse-point attacks are rejected.
- [ ] LS-01 through LS-15 pass on each supported Windows build.
- [ ] SES lifecycle cases pass using event-driven service notifications, not periodic polling.
- [ ] One-owner / one-interactive-session policy is enforced; multiple clients are tested only inside that same session.
- [ ] Owner SID bootstrap, UAC identity continuity, protected registry record, and owner recovery/rotation are reviewed.
- [ ] Installer writes a protected machine install-root record; native code verifies the record and full directory ACL chain.
- [ ] Product signing certificate SHA-256 pin and rotation policy are approved and tested.
- [ ] ProgramData and Named Pipe tests pass under the actual LocalSystem service identity.
- [ ] Helper/Node/Electron protocol migration is complete with no legacy fallback.
- [ ] Independent Windows security review and release rollback review are complete.
- [ ] All evidence is attached to the relevant PR and reviewed.

Until then, this document is an acceptance plan, not a statement that the tests have passed.
