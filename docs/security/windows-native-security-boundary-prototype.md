# Windows Native Security Boundary Prototype (Phase 1.5)

Status: **design/prototype plan only**. This document does not claim that the current service pipe or ProgramData access is fixed. No native binary is shipped by this change.

## 1. Decision

Prototype a small, signed native Windows helper that owns the privileged OS boundary. Keep Node.js responsible for application/service orchestration, but do not let Node create the privileged named pipe or perform security-sensitive shared-file opens by pathname.

The helper has two narrowly scoped responsibilities:

1. Create and own the service-control named pipe with an explicit security descriptor at creation time.
2. Perform security-sensitive operations on files in `%ProgramData%\\YCDesk` using verified Windows handles, not check-then-open pathname sequences.

The helper must fail closed. If its security descriptor, caller identity, file identity, or required access checks cannot be established, it must reject the operation and emit a bounded diagnostic without exposing secrets.

## 2. Named-pipe broker

### 2.1 Pipe creation

Use `CreateNamedPipeW` with a non-inheritable `SECURITY_ATTRIBUTES` whose security descriptor is built from a protected DACL. The DACL must be explicit and must not inherit broad grants to `Everyone`, `Authenticated Users`, or `ANONYMOUS LOGON`.

The prototype ACL should grant only:
- `SYSTEM`: required full control.
- The intended interactive logon SID: only the pipe access needed by the client protocol.
- Administrators only if an operational requirement is demonstrated and documented.

Resolve the interactive logon SID from the intended user's token at provisioning/connection setup; do not hard-code a SID or use the broad `INTERACTIVE` well-known group as a substitute. Confirm whether the service must support multiple simultaneous interactive sessions before choosing one SID or a controlled SID set.

Use message-mode framing and reject remote clients (`PIPE_REJECT_REMOTE_CLIENTS`). Apply explicit limits for instance count, pending unauthenticated clients, message size, authentication deadline, and per-client work queue. Do not assume the DACL alone authenticates a client.

### 2.2 Caller verification and authentication

After connection:
- Obtain the client PID with `GetNamedPipeClientProcessId`.
- Impersonate only for the minimum scope needed; obtain and compare the client token's user SID and logon SID against the expected interactive identity.
- Revert impersonation on every path.
- Do not trust PID, process image path, or a renderer-supplied identity as authorization evidence.
- Retain the existing independent 256-bit pipe key and HMAC-SHA256 challenge-response as an additional protocol authentication layer. The signaling token must never be reused as the pipe key.
- Use constant-time MAC comparison, fresh cryptographic nonces, strict replay handling, and bounded parsing.

The client side should request the least required access and use an explicit security QoS level. Do not request delegation.

### 2.3 Node integration

The helper owns the named-pipe server lifecycle. It forwards only validated, length-prefixed messages to the Node service over inherited standard input/output pipes (or another explicitly ACL-protected local channel).

Requirements:
- The helper must not expose an arbitrary command, path, or filesystem operation API.
- Define a versioned message schema with an allowlist of operations and strict per-field bounds.
- Maximum frame size: 64 KiB initially; reject oversized frames before allocation.
- Apply backpressure and bounded queues in both directions.
- Close the client connection on malformed framing, authentication failure, timeout, or protocol-version mismatch.
- Ensure child process handles are non-inheritable except the explicitly duplicated stdio handles.
- Node must treat helper messages as untrusted input and validate the schema again.
- On helper crash/restart, fail closed; do not silently fall back to the current Node-created pipe.

## 3. ProgramData handle broker

### 3.1 Directory trust

Open the shared directory itself and validate its handle:
- Reject reparse points and unexpected object types.
- Verify owner and DACL against the intended service policy.
- Use a protected DACL; ensure untrusted interactive users cannot replace directory entries or create arbitrary children.
- Do not rely solely on a prior pathname `lstat`, `GetFileAttributes`, or existence check.

Where practical, use handle-relative opens (for example, `NtCreateFile` with a trusted directory handle and a relative name) to avoid re-resolving an attacker-controlled path. If a Win32-only implementation is selected, document the residual path-resolution race and demonstrate why the directory ACL prevents an untrusted actor from mutating entries.

### 3.2 File open and validation

For every managed file:
- Open with `CreateFileW` and `FILE_FLAG_OPEN_REPARSE_POINT`; use sharing flags deliberately.
- Validate the opened handle with `GetFileInformationByHandleEx` / file attributes and reject directories, reparse points, unexpected link counts, and unexpected volume/file identity.
- Validate the file owner and DACL from the handle's security descriptor.
- Perform the read/write through that same validated handle. Never close it and reopen by pathname for the protected operation.
- Bound file size before reading and use exact expected encodings and schemas.

For append-only diagnostics, open the file once, validate the handle, and append through that handle. Rotate logs using a separate, explicitly designed operation; do not use an unchecked pathname append.

### 3.3 Atomic replacement

Use a same-directory temporary file created with create-new semantics and restrictive security attributes. Write through its handle, flush with `FlushFileBuffers`, validate its security descriptor, and atomically replace the destination using a handle-aware or documented Windows replacement primitive.

Do not implement replacement as delete-then-rename. Preserve the expected destination ACL/owner semantics explicitly. On any failure, retain the previous valid destination and remove only the temporary object through its verified handle.

## 4. Threat model and non-goals

In scope:
- A standard interactive user attempting to connect to the service pipe without authorization.
- A local process attempting to race file creation/replacement with a privileged LocalSystem service.
- Reparse-point, symlink, junction, and hard-link abuse.
- Malformed, oversized, replayed, or slow IPC messages.
- Helper crash, restart, and partial provisioning failures.

Not solved by this prototype:
- A compromised LocalSystem process or kernel.
- A malicious administrator.
- A compromised signed application binary or compromised update-signing key.
- General protection against arbitrary code execution inside the trusted Node service process.

## 5. Prototype acceptance criteria

The prototype is not eligible for production integration until all criteria below are demonstrated on supported Windows versions:

1. A standard user outside the authorized logon SID cannot open the pipe.
2. An authorized interactive user can connect; SYSTEM can manage the pipe; remote SMB clients are rejected.
3. DACL inspection confirms there are no broad grants to Everyone, Authenticated Users, or Anonymous.
4. Client token identity is checked; impersonation is always reverted, including error and timeout paths.
5. Pending clients, authenticated clients, frame sizes, queue depth, and authentication time are bounded.
6. Symlink, junction, mount-point, other reparse-point, hard-link, and concurrent replacement tests cannot redirect privileged reads/writes.
7. File owner/DACL and file identity are checked on the opened handle, and operations use that same handle.
8. Failed atomic replacement leaves the prior valid file intact.
9. Helper restart, crash, malformed stdio frames, and Node restart fail closed without fallback to the legacy pipe.
10. Static analysis, compiler warnings, unit tests, integration tests, installer signing, and Windows VM tests pass.

## 6. Required test matrix

| Area | Test | Expected result |
|---|---|---|
| Pipe ACL | Unauthorized local standard user | Access denied |
| Pipe ACL | Authorized logon SID | Connect succeeds |
| Pipe ACL | Remote client | Rejected |
| Pipe identity | PID/token mismatch or unexpected logon SID | Disconnect |
| Pipe protocol | Oversized/invalid/replayed frame | Reject before unbounded allocation |
| Pipe DoS | Pending-client and queue limits | New work rejected without resource growth |
| File path | Symlink/junction/reparse-point substitution | Reject |
| File path | Concurrent rename/replacement | No operation redirected outside trusted directory |
| File identity | Hard-link / unexpected link count | Reject or prove safe under documented policy |
| File ACL | Wrong owner or permissive DACL | Reject |
| Atomic write | Crash before/after flush/replace | Old or new complete file only; never partial |
| Lifecycle | Helper/Node crash and restart | Fail closed; no legacy fallback |

## 7. Implementation sequence

1. Build a standalone C++ pipe-ACL prototype with no Node integration.
2. Add caller token/logon-SID verification and negative tests.
3. Add bounded framing and HMAC authentication.
4. Build a separate handle-based ProgramData file-access prototype.
5. Add adversarial filesystem tests and crash-injection tests.
6. Integrate helper stdio transport with the service only after both prototypes pass.
7. Update installer packaging, code signing, service recovery, and rollback behavior.
8. Re-run the complete PR #9–#13 dependency stack and Windows/Linux CI.

## 8. Current release gate

PR #12 remains blocked on a proven pipe DACL and handle-based ProgramData access implementation. The existing pending-auth cap and HMAC are defense-in-depth only; they do not close either OS-level boundary. This document is an engineering plan, not evidence of implementation or validation.
