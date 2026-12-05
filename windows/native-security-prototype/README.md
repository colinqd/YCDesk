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
