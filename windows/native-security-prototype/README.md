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
