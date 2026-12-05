# Native Named Pipe ACL Prototype

This is an isolated Windows-only proof of concept. It is not linked into YCDesk, is not installed, and does not replace the Node.js service pipe.

## Build and run

Requires Visual Studio 2022 C++ build tools and CMake 3.20+:

    cmake -S windows/native-security-prototype -B build/native-security-prototype -A x64
    cmake --build build/native-security-prototype --config Release
    .\build\native-security-prototype\Release\ycdesk-pipe-prototype.exe --self-test

The self-test starts a local server and client under the same logon. The server derives its current logon SID from its process token, creates the pipe with a protected DACL at creation time (SYSTEM full control and that logon SID read/write only), sets PIPE_REJECT_REMOTE_CLIENTS and FILE_FLAG_FIRST_PIPE_INSTANCE, inspects the resulting DACL and rejects any ACE beyond the two expected principals, obtains the connected PID, binds it to a process handle, impersonates the pipe client only long enough to compare its logon SID, and uses RAII to call RevertToSelf on every exit path. It accepts only a fixed four-byte PING request and returns PONG.

The client requests SECURITY_IDENTIFICATION, not delegation. This is deliberately a tiny protocol test, not the production HMAC/framing implementation.

## Important production gap

The CI self-test runs server and client under the same Windows runner logon. It does not prove rejection of a different local user's token, multi-session behavior, LocalSystem service deployment, or remote SMB behavior on every supported Windows release.

A production LocalSystem broker must not derive the intended interactive SID from its own SYSTEM token. The service must resolve the active/authorized logon SID from a trusted session-management path (for example, a validated WTS session token), bind that SID to the service's authenticated session lifecycle, and pass it to the helper over an inherited, explicitly controlled handle with strict startup framing. That integration is intentionally not implemented here.

No HMAC challenge-response, bounded stdio bridge, ProgramData file broker, installer integration, code signing, or fallback transition is included. Do not integrate this executable into production based solely on this prototype.


## ProgramData handle-access prototype

The second isolated executable, ycdesk-programdata-prototype.exe, exercises a separate file-access boundary:

- creates a temporary test directory with a protected DACL for SYSTEM, Administrators, and the current test user;
- opens and validates the directory handle with OPEN_REPARSE_POINT semantics, checking directory type, owner, and exact protected DACL;
- opens child files relative to that already-validated directory handle through NtCreateFile, with a restricted single-component filename and FILE_OPEN_REPARSE_POINT;
- validates file attributes, owner, DACL, and link count on the opened handle;
- writes and flushes through the same handle, then atomically replaces a destination through ntdll!NtSetInformationFile(FileRenameInformation), using the trusted directory handle as the rename root. The prototype uses this native API because the Win32 SetFileInformationByHandle(FileRenameInfo) path returned ERROR_INVALID_PARAMETER for the non-null RootDirectory form in the Windows CI environment; this behavior is recorded as a compatibility finding, not generalized to every Windows build.
- reads the replacement through that same open handle detects a hard-link count greater than one, rejects a symbolic-link reparse point when the runner permits symlink creation, and renames the trusted directory while keeping its handle open to prove that a replacement at the old pathname does not redirect a handle-relative child create.

The self-test also launches a child process that writes and flushes a replacement file, then exits abruptly immediately before or immediately after the handle-relative rename. The parent verifies that the destination remains the complete old content before the rename and becomes the complete new content after the rename. This is process-termination testing only; it is not a power-loss, storage-controller-cache, kernel-crash, or filesystem-journal durability test.

This remains a test harness using a temporary directory under the current Windows account. It does not yet exercise the actual %ProgramData%\YCDesk directory, service-account ownership, symlink/junction/mount-point races, concurrent directory replacement, crash injection, or all supported Windows builds. It is not integrated into the Node service and is not evidence that the existing Node pathname-based access is safe.


The ProgramData prototype currently calls the native NtSetInformationFile entry point dynamically (information class 10, FileRenameInformation) to preserve a handle-relative rename root. This is an undocumented native API boundary and is strictly prototype code; it requires additional compatibility review before any production use. Do not silently replace it with a path-based Win32 rename without re-evaluating the directory-entry race.
