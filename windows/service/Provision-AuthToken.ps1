# Provision YCDesk's Windows service authentication token.
# Run as the interactive YCDesk user in Windows PowerShell 5.1.
# The token is prompted as SecureString; it is never accepted as an argument or environment variable.

$ErrorActionPreference = 'Stop'

$systemRoot = $env:SystemRoot
if (-not $systemRoot) { throw 'SystemRoot is unavailable' }
$systemDriveRoot = [System.IO.Path]::GetPathRoot($systemRoot)
$programData = Join-Path $systemDriveRoot 'ProgramData'
$configuredProgramData = if ($env:ProgramData) { [System.IO.Path]::GetFullPath($env:ProgramData).TrimEnd([char[]]@(92, 47)) } else { $programData }
$expectedProgramData = [System.IO.Path]::GetFullPath($programData).TrimEnd([char[]]@(92, 47))
if ($configuredProgramData -ine $expectedProgramData) {
    throw 'ProgramData path does not match the system drive ProgramData directory'
}

$dataDirectory = Join-Path $programData 'YCDesk'
$targetPath = Join-Path $dataDirectory 'service-auth.dat'
$tempPath = Join-Path $dataDirectory ('service-auth.dat.tmp.' + [Guid]::NewGuid().ToString('N'))
$pipeTargetPath = Join-Path $dataDirectory 'service-pipe-auth.dat'
$pipeTempPath = Join-Path $dataDirectory ('service-pipe-auth.dat.tmp.' + [Guid]::NewGuid().ToString('N'))
$whoamiPath = Join-Path $systemRoot 'System32\whoami.exe'
$icaclsPath = Join-Path $systemRoot 'System32\icacls.exe'

$secureToken = $null
$bstr = [IntPtr]::Zero
$characters = $null
$plainBytes = $null
$cipherBytes = $null
$pipePlainBytes = $null
$pipeCipherBytes = $null
$randomGenerator = $null

function Invoke-Icacls {
    param([string]$Path, [string[]]$Arguments)
    & $icaclsPath $Path @Arguments | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to apply YCDesk data ACL' }
}

try {
    if (-not (Test-Path -LiteralPath $dataDirectory -PathType Container)) {
        New-Item -ItemType Directory -Path $dataDirectory -Force | Out-Null
    }

    $directoryItem = Get-Item -LiteralPath $dataDirectory -Force
    if (($directoryItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'YCDesk ProgramData directory must not be a reparse point'
    }

    $identity = & $whoamiPath /user /fo csv /nh
    if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve the current user SID' }
    $sidMatch = [regex]::Match(($identity -join ''), '"(S-1-5-[0-9-]+)"')
    if (-not $sidMatch.Success) { throw 'Unable to resolve the current user SID' }
    $userSid = $sidMatch.Groups[1].Value
    if ($userSid -eq 'S-1-5-18') { throw 'Run this provisioner as the interactive YCDesk user, not LocalSystem' }

    # Remove inherited and pre-existing explicit ACEs, then grant only the
    # interactive user, LocalSystem, and local Administrators.
    Invoke-Icacls -Path $dataDirectory -Arguments @('/reset')
    Invoke-Icacls -Path $dataDirectory -Arguments @('/inheritance:r')
    Invoke-Icacls -Path $dataDirectory -Arguments @('/grant:r', ('*' + $userSid + ':(OI)(CI)F'), '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F')
    Invoke-Icacls -Path $dataDirectory -Arguments @('/verify')

    $secureToken = Read-Host 'Enter YCDesk service authentication token (minimum 32 UTF-8 bytes)' -AsSecureString
    if (-not $secureToken -or $secureToken.Length -eq 0) { throw 'Token is required' }

    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
    $characters = New-Object char[] $secureToken.Length
    [Runtime.InteropServices.Marshal]::Copy($bstr, $characters, 0, $characters.Length)
    if ($characters -contains [char]0) { throw 'Token contains a null character' }

    $plainBytes = [System.Text.Encoding]::UTF8.GetBytes($characters)
    if ($plainBytes.Length -lt 32 -or $plainBytes.Length -gt 4096) {
        throw 'Token must contain between 32 and 4096 UTF-8 bytes'
    }

    Add-Type -AssemblyName System.Security
    $cipherBytes = [System.Security.Cryptography.ProtectedData]::Protect(
        $plainBytes,
        $null,
        [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )

    # Generate an independent 256-bit key for the local service-control pipe.
    $pipePlainBytes = New-Object byte[] 32
    $randomGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $randomGenerator.GetBytes($pipePlainBytes)
    $pipeCipherBytes = [System.Security.Cryptography.ProtectedData]::Protect(
        $pipePlainBytes,
        $null,
        [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )

    [System.IO.File]::WriteAllBytes($tempPath, $cipherBytes)
    [System.IO.File]::WriteAllBytes($pipeTempPath, $pipeCipherBytes)
    foreach ($protectedFile in @($tempPath, $pipeTempPath)) {
        Invoke-Icacls -Path $protectedFile -Arguments @('/reset')
        Invoke-Icacls -Path $protectedFile -Arguments @('/inheritance:r')
        Invoke-Icacls -Path $protectedFile -Arguments @('/grant:r', ('*' + $userSid + ':F'), '*S-1-5-18:F', '*S-1-5-32-544:F')
        Invoke-Icacls -Path $protectedFile -Arguments @('/verify')
    }

    # Fail closed during rotation: if either move fails, one required secret is absent.
    if (Test-Path -LiteralPath $targetPath) { [System.IO.File]::Delete($targetPath) }
    if (Test-Path -LiteralPath $pipeTargetPath) { [System.IO.File]::Delete($pipeTargetPath) }
    [System.IO.File]::Move($tempPath, $targetPath)
    [System.IO.File]::Move($pipeTempPath, $pipeTargetPath)

    Write-Host 'YCDesk service token and private pipe key stored with machine-scope DPAPI and restricted DACLs.'
    Write-Host 'Restart YCDeskService and YCDesk to load the provisioned token.'
}
finally {
    if ($bstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ($characters) { [Array]::Clear($characters, 0, $characters.Length) }
    if ($plainBytes) { [Array]::Clear($plainBytes, 0, $plainBytes.Length) }
    if ($cipherBytes) { [Array]::Clear($cipherBytes, 0, $cipherBytes.Length) }
    if ($pipePlainBytes) { [Array]::Clear($pipePlainBytes, 0, $pipePlainBytes.Length) }
    if ($pipeCipherBytes) { [Array]::Clear($pipeCipherBytes, 0, $pipeCipherBytes.Length) }
    if ($randomGenerator) { $randomGenerator.Dispose() }
    if ($secureToken) { $secureToken.Dispose() }
    if (Test-Path -LiteralPath $tempPath) { Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $pipeTempPath) { Remove-Item -LiteralPath $pipeTempPath -Force -ErrorAction SilentlyContinue }
}
