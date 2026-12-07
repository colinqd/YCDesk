# Windows Native Security Helper Integration Design

Status: **design only; no production helper integration is implemented by this document.**

This document turns the Phase 1.5 prototypes into a concrete integration proposal. It does not authorize replacing the current Node.js named-pipe server or pathname-based ProgramData access until the release gates below are met.

## 1. Current execution model and unresolved boundaries

The current Windows service daemon is a Node.js process hosted as `YCDeskService` under LocalSystem in Session 0. It currently:

- Creates `YCDeskServiceControl` with Node.js `net.createServer()`; the API does not provide a creation-time Windows pipe DACL.
- Authenticates clients after connection with HMAC-SHA256, but this does not prevent an unauthorized local process from opening the pipe and consuming connection resources.
- Reads and writes managed files below `%ProgramData%\\YCDesk` through Node.js pathname operations. The existing `lstat`-then-open sequences remain vulnerable to path replacement between validation and use.
- Uses a Node session monitor to detect logon/logoff transitions. Its current `handleUserLogon()` calls `child_process.exec()` from the LocalSystem service process; a child launched this way inherits the service's Session 0 context and is not a valid mechanism for starting the Electron UI in the user's interactive session. This launch path must be replaced or independently proven before claiming interactive-session launch works.

The LocalSystem identity check and HMAC/pending-client limits are useful controls, but they do not close either OS-level boundary.

## 2. Target process topology

Keep the Node.js service daemon as the application orchestrator. Add one signed, machine-installed native helper process launched by the LocalSystem daemon:

```text
Windows SCM
  └─ YCDeskService (Node.js, LocalSystem, Session 0)
       ├─ signaling client / session monitor / application logic
       └─ YCDeskNativeBroker.exe (native helper, LocalSystem)
            ├─ owns all YCDesk service-control named-pipe instances
            ├─ validates client token, logon SID and session ID
            ├─ performs the pipe HMAC/framing boundary
            └─ owns handle-based ProgramData operations
```

The helper must be installed beneath the already-validated machine-wide service application directory, not a user-writable directory, temporary directory, current working directory, or PATH-resolved location. The installer must verify the helper's Authenticode signature and expected publisher before the service starts it. The helper path must be canonicalized and checked against the trusted installation root.

The helper is a child of the existing LocalSystem service, not a second independently registered Windows service in the first integration iteration. This avoids adding another SCM lifecycle and recovery policy before the IPC contract is proven. The helper must inherit only the explicitly intended standard handles. Confirm the actual Node/libuv Windows handle-inheritance behavior with a dedicated test; if it cannot provide the required handle allowlist, introduce a minimal native launcher rather than broadening handle inheritance.

## 3. Native helper startup and stdio contract

Use a private parent/child byte stream for helper control. No renderer, ordinary user process, or arbitrary local process may open this channel.

Startup sequence:

1. Node resolves the helper under the trusted installation root and verifies the expected file/signature.
2. Node launches the helper with stdin/stdout pipes only; stderr is captured as a bounded diagnostic stream. No secrets are placed in command-line arguments or environment variables.
3. The helper validates its own executable location, confirms its token is LocalSystem, initializes the ProgramData directory handle, loads the pipe key, and creates the required pipe endpoint(s).
4. The helper sends a bounded `READY` frame containing protocol version, helper build version, supported capabilities, and a fresh process-instance identifier.
5. Node validates the exact schema/version and only then marks the native boundary available.
6. Any startup failure, invalid frame, timeout, helper exit, or version mismatch leaves the OS boundary unavailable. Node must not start the legacy Node-created pipe as a fallback.

Use a versioned binary envelope:

| Field | Size | Rule |
|---|---:|---|
| Frame length | 4 bytes | Unsigned little-endian; maximum 64 KiB |
| Protocol version | 2 bytes | Exact supported version |
| Message type | 2 bytes | Fixed enum; unknown values rejected |
| Request ID | 4 bytes | Correlation ID; zero reserved for unsolicited events |
| Payload | Remaining | Strict UTF-8 JSON or a documented bounded binary schema |

Reject short frames, oversized frames, trailing bytes, duplicate JSON keys, unknown fields where the schema is closed, invalid UTF-8, invalid message types, and out-of-range values before dispatch. Use bounded queues and explicit backpressure in both directions. A full queue is a protocol error or a controlled retry condition, never an unbounded allocation.

The helper must not expose a generic command runner, arbitrary filesystem path, arbitrary registry path, or unrestricted process-launch operation.

## 4. Named Pipe ownership and session identity

### 4.0 Existing session-monitor limitation

The Node `session-monitor.js` polls `query session` every five seconds for application lifecycle coordination. The Phase 1.5 follow-up now emits logoff when an active session disappears from the query result, treats an active Session ID whose username changes as an old-identity logoff followed by a new-identity logon, handles disconnected-to-active transitions, and retains the previous snapshot when the query command fails. Its parser uses the reported column positions instead of assuming a fixed number of whitespace separators. Regression tests cover those transitions.

This remains a best-effort lifecycle monitor: `query session` text output is not a security token, does not provide an Authentication LUID, and can be transient or localized. Its callbacks may coordinate application state, but the current service callback's `child_process.exec()` does not switch the child into the target interactive session; Session 0 isolation means it must not be treated as a working interactive UI launcher. A separate, token-bound launch path (for example, a narrowly scoped WTS session-token flow with explicit desktop/environment handling) needs its own design and tests. The native helper must not use these callbacks as its source of truth for security authorization. It must enumerate Windows sessions and derive identity from session tokens itself, including User SID, Logon SID, Session ID, and Authentication LUID. The Node monitor is not an authorization authority and must never directly grant or revoke a pipe DACL.

### 4.1 Pipe ACL

Only the helper creates the named pipe. Every instance is created with an explicit protected DACL at creation time and `PIPE_REJECT_REMOTE_CLIENTS`. Do not create a permissive pipe and tighten its DACL afterward.

Minimum principals:

- LocalSystem: required service management access.
- The explicitly authorized interactive logon SID: only the client access required by the protocol.

Do not grant `Everyone`, `Authenticated Users`, `INTERACTIVE`, or `ANONYMOUS LOGON`. Add Administrators only if a separately documented operational need is demonstrated. Inspect the resulting DACL and fail startup if any unexpected ACE, ACE inheritance flag, or broad principal is present.

### 4.2 Session discovery

The service runs in Session 0 and must never use its own SYSTEM token as the expected interactive identity.

The helper should use the Windows Terminal Services APIs to enumerate eligible sessions and obtain the corresponding user token through the LocalSystem-only session-token path. The token-query path requires the documented LocalSystem/`SeTcbPrivilege` conditions: enable `SE_TCB_NAME` only for the narrow token-query operation, verify the privilege is actually present, and restore the prior privilege state immediately afterward. If the privilege or token query is unavailable, fail closed rather than substituting the service token. For each eligible session, extract and retain:

- Token user SID.
- The unique logon SID from token groups marked `SE_GROUP_LOGON_ID`.
- Token session ID.
- Authentication LUID from `TokenStatistics`.

Reject a missing or ambiguous logon SID, SYSTEM as the interactive user, a token/session mismatch, a disconnected session outside the explicit policy, or any API failure. Revalidate the session token when the session lifecycle changes; do not retain a stale authorization after logoff or user switch.

### 4.2.1 Device-owner SID provisioning and lifecycle

The device-owner identity is an authorization anchor, not a secret. It must be provisioned once through a trusted, explicit setup flow and stored as a Windows SID (not as a username, display name, email address, or environment variable).

#### Authoritative source and storage

- The authoritative value is the owner SID obtained from a Windows access token associated with the interactive account explicitly selected and confirmed during trusted setup.
- Do not derive the owner from the LocalSystem service token, Session 0, `whoami` executed by the service, an Electron renderer field, a command-line SID, an environment variable, or a username string supplied by an untrusted caller.
- The setup UI must show the resolved account identity and SID to the operator and require an explicit confirmation before provisioning. Resolve account names to SIDs using Windows account APIs; after resolution, all authorization comparisons use binary SID equality.
- If setup is elevated through UAC, preserve the initiating interactive identity through an authenticated, narrowly scoped bootstrap channel. The elevated component must independently validate the bootstrap caller's process token and session identity. If the UAC credential prompt switches to a different administrator account and the original interactive identity cannot be independently authenticated, stop and require an explicit administrator-led owner selection; never silently substitute the elevated administrator.
- Persist the owner SID and schema version under a machine-wide location such as `HKLM\\SOFTWARE\\YCDesk\\Security`. Create the key with a protected DACL granting write access only to LocalSystem and local Administrators; the owner account receives no write permission. The service reads the value but does not accept runtime mutation from Node, Electron, or renderer IPC.
- Validate the registry value type, SID syntax, canonical binary SID, key owner, DACL control flags, and exact allowed ACE set on every load. Missing, malformed, inherited, defaulted, or unexpectedly permissive state is a hard startup failure for the native authorization boundary.
- The SID is not confidential. Its integrity is protected by the machine ACL and the trusted-administrator boundary. Do not encrypt it merely to imply stronger security; DPAPI remains appropriate for actual secrets such as the pipe key.

#### Initial provisioning transaction

1. The trusted installer/setup flow discovers the intended interactive account from its authenticated bootstrap context, resolves its token User SID, and verifies that it is not LocalSystem, a service SID, or an unresolved/ambiguous identity.
2. Setup enumerates interactive sessions and confirms that the selected account is the intended device owner. If multiple sessions or identities make the selection ambiguous, setup stops for explicit resolution; it must not pick the first row returned by `query session`.
3. The operator confirms the account/SID. Setup creates the protected registry key and writes the schema version plus owner SID. The write is performed by the trusted elevated component, not by the renderer or ordinary user process.
4. Setup reads the value back, reopens the key, and verifies the exact DACL and SID. It records a non-secret provisioning audit event (result, timestamp, selected SID, installer version); do not log credentials, pipe keys, or authentication tokens.
5. Only after provisioning verification may service installation continue. If provisioning fails, abort service installation/startup and do not fall back to authorizing whichever account happens to log on first.

#### Owner change, recovery, and uninstall

- Owner replacement is an explicit administrative maintenance operation, not an automatic response to a different user logging on.
- Before replacement, stop the service and native helper, revoke all active session authorizations, close all client connections, and rotate the independent pipe-authentication key. Re-run the full owner-selection and token/session validation flow; do not edit the registry value through a normal application setting.
- Require an explicit confirmation identifying both the old and new SIDs. Record a security audit event without secrets. If the old owner cannot be read or validated, use a documented recovery procedure requiring local administrator control and do not silently overwrite corrupted state.
- Uninstall must not silently transfer ownership. The product must define whether uninstall removes the owner record; until a separately reviewed reinstall/ownership-transfer workflow exists, retain the record or remove it only as part of a complete service/key cleanup under an explicit administrator action.
- A service restart must re-read and validate the owner record. A changed or invalid owner SID invalidates all previously cached session authorization.

#### Required negative tests

- Reject a missing owner record, malformed SID, non-SID value type, SYSTEM SID, service SID, and mismatched registry schema.
- Reject a registry key with inherited/defaulted DACL, extra ACEs, broad principals, or write access for the owner/Users/Authenticated Users.
- Reject renderer-supplied owner values, environment-variable overrides, command-line overrides, and a caller whose token does not match the authenticated setup bootstrap identity.
- Reject silent substitution of the UAC-elevated administrator when it differs from the intended interactive owner.
- Reject a second concurrent Windows user session even when it is an administrator.
- Verify that owner replacement revokes the previous logon session, closes its connections, rotates the pipe key, and requires fresh token validation.
- Verify that service restart after owner-record tampering fails closed and emits a non-secret diagnostic/audit event.

### 4.2.2 Owner SID provisioner prototype status

An isolated Windows-only prototype now exists at `windows/native-security-prototype/owner_sid_provisioner.cpp`, built as `ycdesk-owner-sid-provisioner.exe`. It provides two narrowly scoped operations:

- `--self-test`: creates a unique temporary HKLM key, applies a protected DACL with exactly LocalSystem and Builtin Administrators allow ACEs, verifies the key owner and exact ACL, writes a schema-versioned binary SID, reads it back, and confirms rejection of an extra Authenticated Users ACE, a `REG_SZ` substitution, and a malformed binary SID length/sub-authority count.
- `--provision-current-session-owner --confirm-sid S-1-...`: derives the current process token SID and session ID, requires a non-Session-0 active WTS session, resolves the WTS account name to a SID and requires equality with the process token, requires an interactive typed confirmation, and refuses to overwrite an existing key/record.

The prototype deliberately fails if the elevated process identity differs from the active interactive session identity, which is intended to reject alternate-credential UAC elevation. The registry key is `HKLM\\SOFTWARE\\YCDesk\\Security`; its protected DACL grants `KEY_ALL_ACCESS` only to LocalSystem and Builtin Administrators, and its owner is Builtin Administrators.

This is **not yet the production installer bootstrap or service authorization implementation**. WTS account-name-to-SID resolution is a consistency check, not a replacement for authenticated installer bootstrap provenance. Owner-change/recovery, pipe-key rotation, service-start validation, signed installer integration, and end-to-end UAC/LocalSystem tests are not implemented. The prototype must remain isolated until those gates are completed. CI self-test success, when obtained, proves only the registry prototype behavior on the hosted runner.

### 4.2.3 Confirmed v0.3 product session policy

The v0.3 product policy is **one personal device owner and one authorized interactive logon session per device**. Multiple simultaneous Windows users are out of scope. This is a personal remote-access client, not a shared workstation or multi-user remote-desktop broker.

Implementation requirements:

- Provision an explicit device-owner User SID during trusted installation/setup. Only that owner account may become the authorized interactive identity; do not authorize an arbitrary local account merely because it has an interactive session.
- At any moment, authorize at most one logon session for that owner on the device. The endpoint is bound to that session's User SID, unique Logon SID, Session ID, and Authentication LUID.
- Multiple YCDesk client processes/connections may connect from the same authorized logon session, subject to the configured connection limit. They share the same session authorization and must not weaken per-connection authentication, framing, or resource limits.
- On owner logoff, session termination, or a change of the authorized logon identity/session, revoke the old authorization, close all clients bound to it, and destroy/recreate the session endpoint before accepting a new session.
- A second simultaneous user session is never authorized. If the owner already has an authorized session, other users' sessions are denied; do not create per-user parallel endpoints.
- Session ID reuse must not preserve authorization: the new token's User SID, Logon SID, and Authentication LUID must be freshly queried and compared.
- If the owner identity cannot be established or the session transition cannot be verified, fail closed and leave the remote-control endpoint unavailable.

This policy intentionally avoids multi-user session multiplexing in v0.3. Any future multi-user support requires a separate product decision and a new security design; it must not be enabled by broadening the pipe DACL.

### 4.3 Client verification

After connection, the helper must:

1. Obtain the client PID using `GetNamedPipeClientProcessId`.
2. Obtain the pipe client's session ID and compare it with the endpoint's expected session.
3. Impersonate the pipe client only for the minimum token inspection.
4. Compare the token user SID, logon SID, and session ID against the endpoint's expected identity.
5. Revert impersonation immediately and check the `RevertToSelf` result explicitly.
6. If revert fails, terminate the helper; it must never continue processing under the client identity.
7. Bind the verified connection to the process handle and reject a process/session identity change.

PID or executable path alone is not authorization. Do not request token delegation. The existing independent 256-bit pipe key remains a second authentication layer; it must never be derived from or replaced by the signaling token. Use fresh nonces, constant-time HMAC comparison, replay protection, bounded authentication time, and bounded pending/authenticated client counts.

### 4.4 Token-bound interactive Electron launcher

The current service callback in `windows/service/service-daemon.js` calls `child_process.exec()` after the best-effort Node session monitor reports logon. Because the caller is the LocalSystem service in Session 0, this does not create an interactive desktop process. The callback must not be treated as a working UI launch path.

The replacement is a narrowly scoped native launcher owned by the LocalSystem service. It is not a general-purpose process broker and must not accept an arbitrary executable path, command line, working directory, environment block, or caller-selected token.

#### Authorization and token acquisition

1. Load and validate the provisioned owner SID from `HKLM\\SOFTWARE\\YCDesk\\Security` using the exact registry owner/DACL/schema checks in section 4.2.1. Never accept an owner SID from Node, Electron, a command-line argument, or an environment variable.
2. Enumerate WTS sessions through the Terminal Services APIs. Consider only sessions in the explicitly supported interactive state. Do not use `query session` output as an authorization source.
3. Enforce the v0.3 single-session policy: exactly one eligible active interactive session may match the provisioned owner SID. If zero or more than one match exists, do not launch. A different user's active session is not a fallback.
4. Obtain the session primary token using `WTSQueryUserToken` from the LocalSystem service context. Enable `SeTcbPrivilege` only around the narrow WTS token-query operation, verify it is present/enabled, and restore the previous privilege state on every path. If token acquisition fails, stop.
5. Query the token's User SID, unique `SE_GROUP_LOGON_ID` Logon SID, TokenSessionId, and `TokenStatistics.AuthenticationId`. Require User SID equality with the provisioned owner SID and TokenSessionId equality with the enumerated WTS session ID. Reject missing/multiple Logon SID values, Session 0, SYSTEM, service identities, and inconsistent token/session state.
6. Re-query the session state and token identity immediately before launch. Bind the launched process record to User SID, Logon SID, Session ID, Authentication LUID, and process handle. A Session ID alone is never a stable authorization key.

The launcher must not impersonate the owner token in the LocalSystem service thread. It must pass the validated primary token directly to `CreateProcessAsUserW`.

#### Process creation

- Resolve the Electron executable only from the trusted machine installation root recorded by the installer. Canonicalize the path, reject reparse points and user-writable ancestors, and verify the expected Authenticode publisher before launch.
- Use a fixed executable and fixed, reviewed argument set. Do not accept renderer-provided arguments or shell fragments; never use `cmd.exe`, PowerShell, `ShellExecute`, or string concatenation to launch the UI.
- Create the environment with `CreateEnvironmentBlock` for the validated user token, pass `winsta0\\default` as the desktop, and use `CREATE_UNICODE_ENVIRONMENT`. Handle token privileges required by `CreateProcessAsUserW` narrowly and restore prior privilege state.
- Set the trusted installation directory as the working directory. Do not inherit service handles, credentials, pipe keys, or arbitrary inheritable handles into Electron. Use an explicit handle allowlist or a dedicated native launcher process if the service runtime cannot guarantee this.
- Close the environment block and all token/process/thread handles on every path. Retain only the process handle and immutable session identity needed for lifecycle monitoring.
- Treat already-running UI detection as advisory only. A process is reusable only if its process token and session tuple are freshly verified against the current authorization; executable name or PID alone is insufficient.

#### Lifecycle and failure behavior

- On WTS logoff, session termination, owner change, disconnect policy transition, or any mismatch in the identity tuple, revoke the session authorization, close the session pipe endpoint, and terminate only the YCDesk UI process bound to that exact process handle/session tuple.
- On fast-user-switching or RDP transitions, re-enumerate and revalidate. Do not launch a second owner session while another owner session remains authorized.
- If the UI exits, do not repeatedly relaunch in a tight loop. Use bounded backoff and require a fresh active-session/token validation before every retry.
- Any failure in owner-record validation, WTS enumeration, token query, SID extraction, privilege adjustment, executable verification, environment creation, or process creation leaves the UI unlaunched and the remote-control endpoint unavailable. There is no Session 0 or current-process-token fallback.

#### Prototype acceptance tests

The standalone prototype must be tested on Windows CI and on a real LocalSystem service VM. Tests must cover: no active session; one owner session; a different active user; two simultaneous owner sessions; Session ID reuse with a different Authentication LUID; missing/ambiguous Logon SID; unavailable `SeTcbPrivilege`; WTS token query failure; session switch between discovery and launch; untrusted/reparse executable path; invalid signer; environment creation failure; process creation failure; handle-inheritance audit; and logoff immediately before and after process creation. The hosted CI test must not claim LocalSystem/WTSQueryUserToken coverage unless the runner actually executes under that service identity.

#### Integration boundary

Do not wire the launcher into `handleUserLogon()` until the standalone prototype passes the token, path, handle-inheritance, and lifecycle tests. Once integrated, replace the current `exec()` path atomically; do not leave a fallback branch that launches Electron from Session 0. The Node session monitor may request a refresh, but only the native launcher may decide whether the token-bound launch is authorized.

### 4.4.1 Token-bound launcher prototype status

An isolated executable now exists at windows/native-security-prototype/token_bound_launcher.cpp, built as ycdesk-token-bound-launcher.exe. It is deliberately not wired into service-daemon.js or handleUserLogon().

- --self-test checks independent changes to User SID, Logon SID, Session ID, and Authentication LUID, plus strict 64-hex signer-certificate SHA-256 thumbprint parsing.
- --launch-owner requires a LocalSystem process in Session 0, reads the protected owner SID record, selects exactly one active non-Session-0 owner session from WTS token identities, and keeps the selected primary token handle.
- The executable path is fixed to %ProgramFiles%\YCDesk\YCDesk.exe; there are no caller-supplied path, command line, working directory, token, or environment parameters.
- Authenticode verification requires a compile-time SHA-256 thumbprint pin for the signing certificate. The default CMake pin is empty, which makes the executable refuse to launch. Do not configure a production pin until the release signing certificate and rotation procedure are formally established.
- The process is created with CreateProcessAsUserW, a token-derived environment block, winsta0\default, a fixed install working directory, and handle inheritance disabled (bInheritHandles=FALSE). It is created suspended and assigned to a JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE job before later fallible steps. The launcher opens the created process token and verifies the same four-field identity tuple, revalidates the complete WTS owner-session set, and only then resumes the child. Launcher/service teardown closes the job and terminates the UI process tree.
- SeTcbPrivilege is re-enabled only for WTS token/session revalidation and restored after each check. SeAssignPrimaryTokenPrivilege and SeIncreaseQuotaPrivilege are restored immediately after process creation.
- The launcher retains the exact child process handle and periodically re-enumerates active owner sessions at approximately one-second intervals. If the four-field identity tuple or unique-owner-session condition changes, it terminates that exact child. This polling is prototype-only; production must use event-driven service session-change notifications to meet the immediate revocation policy.

This is a prototype, not an approved production launcher. The current path validation rejects a final-component reparse point and compares the opened file's final canonical path, but the complete Program Files/YCDesk directory owner and DACL policy still requires explicit validation. Hosted CI only compiles the launcher and runs pure self-tests; it does not execute the LocalSystem/WTS/CreateProcessAsUser path. The empty signer pin means CI cannot accidentally launch a test binary. Real LocalSystem VM tests must cover signer pinning, protected installation ACLs, token privileges, environment/desktop creation, logoff and session-reuse races, process termination, and supported Windows versions before production integration.

## 5. Helper-to-Node application protocol

Preserve the existing Electron-to-service wire protocol initially so that the client does not need a simultaneous migration. The helper owns the OS pipe and validates the existing HMAC handshake and binary frame structure before translating requests into the private stdio protocol.

Initial allowed operations only:

| Direction | Operation | Payload |
|---|---|---|
| Electron → Helper | `get-device-id` | No payload |
| Electron → Helper | `set-device-id` | Validated 6–16 character alphanumeric ID |
| Electron → Helper | `get-auto-connect-config` | No payload |
| Electron → Helper | `set-auto-connect-config` | Closed config schema; bounded to 64 KiB |
| Helper → Node | `get-signaling-status` | No caller-controlled fields |
| Helper → Node | `notify-webrtc-ready` | Fixed enum / bounded metadata only |
| Node → Helper | `read-config` / `write-config-atomic` | Fixed managed-name enum and bounded data |
| Node → Helper | `append-service-log` | Bounded log record; no path |
| Node → Helper | `read-signaling-token-blob` | Fixed encrypted blob only |
| Node → Helper | `publish-signaling-status` | Closed schema of connection state fields |
| Node → Helper | `notify-incoming-connection` | Validated device identifier |
| Node → Helper | `shutdown` | No payload |

The helper may serve the two Electron configuration commands directly from its ProgramData broker. The Node service uses the private stdio operations for its own configuration reads and service-log appends. The Electron main process must stop calling `serviceDataStore.readText()` / `writeTextAtomic()` for shared ProgramData files after cutover; `ipc-device.js` and `ipc-auto-connect.js` must use the authenticated service-control API instead. User-profile legacy migration may read its old per-user file, but the migrated value must be written through the fixed helper operation.

The service daemon currently reads `device-id` and `auto-connect.json`, and appends `service-daemon.log`. The Electron main process currently reads/writes `device-id` and `auto-connect.json`. The service's `auth-token-store.js` currently reads `service-auth.dat` and `service-pipe-auth.dat` by pathname before DPAPI decryption. All these shared ProgramData callers must be migrated; no parallel pathname-based reader/writer may remain after cutover.

The helper retains the pipe key in its own memory and never returns it to Node or renderer. It reads and decrypts `service-pipe-auth.dat` itself. Node may receive only the encrypted `service-auth.dat` bytes because the Node signaling client needs the signaling token for its outbound connection; DPAPI decryption remains a separate, narrowly scoped operation and the plaintext token must never be confused with the pipe key.

Responses must correlate to request IDs. Unknown commands, unexpected fields, duplicate IDs, invalid state transitions, or messages from an unavailable session are rejected. The helper must not let a pipe client select a Node method name or forward an arbitrary command string.

The Node service must validate helper messages again. The helper must validate Node messages too; a compromised or malformed parent message must not become an arbitrary client notification.

## 6. ProgramData broker contract

The helper opens `%ProgramData%\\YCDesk` once and validates the directory handle. It retains the trusted handle for its lifetime and performs managed operations relative to that handle. The helper must not accept caller-supplied absolute paths.

Initial operation allowlist:

| Operation | Allowed names / limits | Behavior |
|---|---|---|
| `read-config` | `device-id`, `auto-connect.json`; bounded to 64 KiB | Open relative, validate same handle, read exact bounded content |
| `write-config-atomic` | Same names; bounded payload | Create-new temp in same directory, restrictive DACL, write/flush/validate, handle-relative atomic replace |
| `append-service-log` | Fixed log name; max 8 KiB per record | Open/validate once, append through the validated handle; bounded total size/rotation policy |
| `read-auth-blob` | Fixed encrypted blob names only | Return encrypted bytes only where Node needs them; never accept a path |
| `shutdown` | No payload | Close handles and exit cleanly |

The final operation list must be reconciled with every current caller before implementation. The current `Provision-AuthToken.ps1` also writes `service-auth.dat` and `service-pipe-auth.dat` directly. Replace that path-based provisioning write with a signed native provisioning mode/CLI that accepts the token only through stdin, generates the independent pipe key internally, protects the blobs with DPAPI LocalMachine scope, and creates/replaces only those two fixed names through verified directory-relative handles. It must require an elevated administrator context, enforce the exact file ACL, and never print or place plaintext secrets in arguments, environment variables, or logs. The same native provisioning mode must create or validate `%ProgramData%\\YCDesk` from a trusted parent-directory handle and apply the exact directory DACL. The installer must stop using `serviceDataStore.ensureSharedDataDirectory()` / `icacls` as the production security boundary; Node's path-based `serviceDataStore` must be removed from the privileged runtime after migration. Do not add a generic `read-file`, `write-file`, `delete-file`, or path parameter.

For every opened file, validate on the opened handle: object type, reparse tag, owner, protected DACL, exact ACE set, hard-link count, file identity, and size bound. Perform the operation through that same handle. Reject symlink, junction, mount point, other reparse tags, unexpected hard links, and identity changes. For atomic replacement, preserve the previous valid file on any pre-commit failure and never use delete-then-rename.

### 6.1 Existing-code migration map

| Existing component | Current responsibility | Required target change |
|---|---|---|
| `windows/service/service-data-store.js` | Path-based shared-directory setup, read/write, and append | Replace production filesystem operations with a narrow helper client; no pathname fallback |
| `windows/service/auth-token-store.js` | Reads both DPAPI blobs by pathname and decrypts them | Obtain the signaling-token blob through the helper; helper alone loads/retains the pipe key |
| `windows/service/service-daemon.js` | Reads shared config and appends service logs | Start/handshake with helper; use private stdio operations for config/log access |
| `windows/service/pipe-server.js` | Node `net.createServer()` named pipe with post-connect HMAC | Remove from production startup; native helper owns pipe creation, DACL, client identity, HMAC, and framing |
| `windows/src/main/ipc/ipc-device.js` | Reads/writes shared `device-id` | Use fixed service-control commands; retain legacy per-user migration as read-only input |
| `windows/src/main/ipc/ipc-auto-connect.js` | Reads/writes shared `auto-connect.json` | Use fixed service-control commands; retain legacy per-user migration as read-only input |
| `windows/service/Provision-AuthToken.ps1` | Writes DPAPI blobs directly by path | Delegate to signed native provisioning mode over stdin |
| `windows/service/install.js` / `elevate-cli.js` | Creates/ACLs ProgramData and installs service | Invoke the native provisioning/setup mode and verify its result; do not use Node pathname operations as the trust boundary |

The migration must be atomic at the release level: the helper, Node client, Electron IPC callers, provisioning tool, and installer must agree on one protocol version. Do not ship a partial migration where the helper is present but any privileged runtime path still starts the legacy Node pipe or directly accesses managed ProgramData files.

The current prototype uses undocumented `NtCreateFile` / `NtSetInformationFile` entry points. Before production use, compare a documented Win32 implementation with the native handle-relative approach, record supported Windows versions, and obtain a security review of the native API structures and rename semantics. Do not treat prototype success as proof of power-loss durability.

## 7. Failure, restart, and rollback behavior

- Helper unavailable at service startup: service reports the local control boundary unavailable; no legacy Node pipe is started.
- Helper exits unexpectedly: Node closes its stdio endpoints, marks all helper-backed operations unavailable, and terminates stale client sessions. Restart may use bounded backoff.
- Helper restarts: create a new process-instance ID; reject frames from the previous instance and require clients to reconnect and reauthenticate.
- Node exits: helper closes all pipe instances and exits when its parent handle signals termination.
- Malformed stdio frame or protocol mismatch: close the channel and fail closed; do not attempt a permissive compatibility fallback.
- Session logoff/user switch: revoke that session's endpoint and close its clients before authorizing a new logon SID.
- Upgrade/rollback: ship Node and helper as one versioned unit. Rollback is allowed only to a package that contains a compatible helper; never roll back to a Node version that silently recreates the legacy pipe.

## 8. Required integration tests

Before replacing the current implementation, test on supported Windows VMs and a real target machine:

1. Helper starts only from the trusted installation path and expected signer.
2. Only intended stdio handles are inherited; unrelated inheritable handles are not exposed.
3. LocalSystem service launches helper and validates its READY protocol.
4. Authorized interactive session connects; a different local user/logon SID receives access denied.
5. User switch, logoff, fast-user-switching, RDP connect/disconnect, and session ID reuse revoke stale access.
6. Remote SMB clients are rejected.
7. Pipe DACL has no broad ACEs and no unexpected ACE flags.
8. Invalid HMAC, replay, oversized frame, malformed stdio message, slow client, and queue exhaustion fail closed.
9. Helper crash, Node crash, restart, and upgrade do not start the legacy pipe.
10. ProgramData symlink, junction, mount-point, hard-link, directory replacement, and concurrent rename races do not redirect operations.
11. Failed atomic replacement preserves the old valid file.
12. Credential provisioning, signaling authentication, logging, and Electron reconnect behavior work end-to-end under the actual LocalSystem and interactive user contexts.

CI unit tests are necessary but insufficient. Record the Windows build number, service account, session type, test user identities, helper signature, and test logs for each VM/runtime validation.

## 9. Implementation gates

Do not begin production integration until all of the following are closed:

- Enforce the confirmed v0.3 policy: one provisioned device-owner account and one authorized interactive logon session per device; multiple client connections are allowed only within that session.
- Implement and review the authenticated setup bootstrap and native owner-record provisioner: resolve the intended interactive token identity, persist and verify the owner SID under a protected machine registry DACL, and test UAC identity continuity plus owner-change revocation/key rotation.
- Confirm Node/libuv stdio handle inheritance is sufficiently constrained or add a native launcher.
- Complete junction, mount-point, and concurrent replacement adversarial tests in the ProgramData prototype.
- Validate the helper startup path, signature policy, and service recovery behavior.
- Review the existing ProgramData file callers and approve the exact broker operation allowlist.
- Complete real Windows LocalSystem/session tests.\n- Implement and validate the standalone token-bound interactive Electron launcher described in section 4.4; do not rely on `child_process.exec()` from Session 0.
- Approve a rollback plan that never re-enables the legacy pipe implicitly.

Until then, PR #12 remains blocked on the OS-level pipe DACL and ProgramData handle boundary. PR #14 remains a design/prototype PR and must stay Draft.
