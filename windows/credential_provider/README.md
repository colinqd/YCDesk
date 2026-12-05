# YCDesk Credential Provider

YCDesk Windows Credential Provider enables remote unlock through a one-shot, DPAPI-protected credential handoff.

## Security model

- Electron writes a UTF-16LE username/password payload only after encrypting it with Windows DPAPI `DataProtectionScope.LocalMachine`.
- The encrypted blob is written to `C:\\ProgramData\\YCDesk\\unlock_creds.dat`.
- The directory DACL is explicitly restricted to the current interactive user, SYSTEM, and local Administrators. ACL or SID setup failure aborts the handoff.
- LogonUI's Credential Provider reads the one-shot blob and calls `CryptUnprotectData`, validates the payload structure, copies the credentials into COM-owned buffers, and clears temporary plaintext buffers.
- The handoff file is deleted immediately after reading, including invalid/decryption-failure paths.
- Legacy named-pipe credential listeners and the Credential Provider's named-pipe client are retired. There is no fallback to plaintext credential files.
- Missing files, DPAPI failures, malformed payloads, and ACL failures fail closed and require manual sign-in.

Machine-scope DPAPI is used because the Credential Provider may execute in a different Windows logon context from the interactive process that created the handoff. DPAPI is not a substitute for the restrictive directory DACL.

## Build

Build the native DLL from this repository's source. Do not copy a DLL from RemoteDesk or reuse a prebuilt binary from another revision; the encryption and decryption formats must match.

From the repository root on Windows:

```powershell
npm ci
npm run build:portable --workspace=windows
```

The Windows workspace `prebuild` compiles `windows/credential_provider` with CMake and stages the resulting DLL under `windows/bin` before electron-builder packages it.

To compile only the native project:

```powershell
cmake -S windows/credential_provider -B windows/credential_provider/build -A x64
cmake --build windows/credential_provider/build --config Release --parallel
```

The Windows pull-request CI also compiles this C++ project. A missing compiler or native build failure must fail the build; packaging must not silently fall back to an older DLL.

## Installation and testing

See [INSTALLATION_GUIDE.md](INSTALLATION_GUIDE.md) for prerequisites, build, installation, and real-machine validation steps.

A successful CI compile does not prove the installed Credential Provider works under LogonUI/SYSTEM. Production use remains blocked until the actual Windows installation, ACL, DPAPI decryption, invalid-payload, and manual-login fallback tests pass.
