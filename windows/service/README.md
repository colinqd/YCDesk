# YCDesk Windows Service security and provisioning

## Shared data location

The desktop application and the Windows service now use the same machine-wide data directory:

`%ProgramData%\\YCDesk`

The directory and managed files are restricted to:
- The interactive YCDesk user SID
- `NT AUTHORITY\\SYSTEM` (SID `S-1-5-18`)
- Local Administrators (SID `S-1-5-32-544`)

The ACL setup resets existing explicit and inherited ACEs before granting this allowlist. The service process must run as LocalSystem; the service daemon checks its SID at startup and refuses to run under another account.
Service installation is intentionally disabled for portable builds and development directories. The service app tree must resolve beneath the machine's registry-defined Program Files directory, and its required files must be regular non-reparse files. The installer also requires a system-wide Node.js runtime under Program Files; it does not trust `PATH`, per-user Node installations, or `YCDESK_NODE_EXE`.

The UAC handoff starts the trusted Node executable and protected service CLI directly with PowerShell `Start-Process`. It no longer creates a batch file in `%LOCALAPPDATA%` and later executes that user-writable file as Administrator.

The following state is shared across the user/service profile boundary:
- `device-id`
- `auto-connect.json`
- `service-auth.dat` (DPAPI-protected signaling token)
- `service-pipe-auth.dat` (independent DPAPI-protected 256-bit local pipe key)
- `service-daemon.log`

On first application startup, the desktop app migrates the previous per-user device ID and auto-connect configuration into ProgramData. The old files are not deleted automatically.
After upgrading, launch the desktop app once to perform this migration, then restart `YCDeskService`. The service reads the shared configuration at startup; after that first migration, it can load the same configuration before the next interactive logon.

## Provision the service authentication token

The service token is not read from `YC_DESK_AUTH_TOKEN`, a command-line argument, or a plain-text configuration file.

Run Windows PowerShell 5.1 as the same interactive Windows user that will use YCDesk:

```powershell
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File ".\\Provision-AuthToken.ps1"
```

The script prompts for the token using `Read-Host -AsSecureString`, validates 32–4096 UTF-8 bytes, protects it with Windows DPAPI `DataProtectionScope.LocalMachine`, generates a separate random 256-bit pipe-authentication key, and writes only encrypted blobs to:

`%ProgramData%\\YCDesk\\service-auth.dat` and `%ProgramData%\\YCDesk\\service-pipe-auth.dat`

Both encrypted files receive restrictive DACLs for the interactive user, SYSTEM, and local Administrators. The script does not print the token or place it in process arguments/environment variables. The pipe key is independent of the signaling token and is never returned to the renderer.

After provisioning or rotating the token, restart both YCDesk and `YCDeskService`. Both processes load the token from the DPAPI store at startup.

## Service identity

The installer provisions the shared ProgramData directory and verifies `sc.exe qc YCDeskService` reports `SERVICE_START_NAME : LocalSystem` before starting the service. The service daemon independently checks its current SID is `S-1-5-18`.

Do not change the service logon account without redesigning the ProgramData ACL and validating access to the Windows session/desktop APIs.

## Service control pipe

The `YCDeskServiceControl` named pipe now uses an HMAC-SHA256 challenge-response handshake based on the independent DPAPI-protected pipe key. The signaling token exposed to the renderer is not used as the pipe key. No status or notification messages are processed or sent to unauthenticated clients. The authentication handshake has a two-second timeout. The server caps pending unauthenticated connections at two separately from the eight authenticated-client limit; this reduces unauthenticated resource occupancy but does not replace an OS-level pipe DACL.

The pipe still uses Node's named-pipe server and does not yet have an explicit Windows pipe DACL. HMAC authentication protects protocol data from clients that cannot read the protected token; a local denial-of-service risk from opening connections remains a deployment review item.

## Validation checklist

- [ ] Run `Provision-AuthToken.ps1` as the interactive user.
- [ ] Confirm only the encrypted `service-auth.dat` is present; no token is stored in environment variables or plain-text files.
- [ ] Confirm `sc.exe qc YCDeskService` reports LocalSystem.
- [ ] Restart the service and verify it reads the shared device ID and auto-connect configuration.
- [ ] Verify DPAPI decryption from both the interactive app and LocalSystem service context.
- [ ] Verify the service pipe rejects clients with no token or an invalid HMAC proof.
- [ ] Verify a valid app client can query signaling status after the handshake.
- [ ] Verify service auto-connect survives reboot and runs before user logon.

GitHub CI can validate code, tests, and build behavior, but it cannot replace installation testing on a real Windows machine under the actual LocalSystem/LogonUI contexts.
