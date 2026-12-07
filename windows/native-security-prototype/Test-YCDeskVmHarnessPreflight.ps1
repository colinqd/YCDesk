[CmdletBinding()]
param(
    [string]$HarnessDirectory = "$env:ProgramFiles\YCDesk-VM-Harness",
    [string]$ServiceName = "YCDeskVmAcceptanceHost",
    [string]$OutputPath = ".\ycdesk-vm-harness-preflight.json"
)

$ErrorActionPreference = "Stop"

# Keep the value safe for the WMI filter and sc.exe argument boundary.
if ($ServiceName -notmatch '^[A-Za-z0-9_.-]{1,80}$') {
    throw "ServiceName contains unsupported characters."
}

function Get-Sha256([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Get-AuthenticodeSummary([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return @{ status = "MISSING"; signer = $null; certificate_thumbprint = $null; status_message = "File missing" }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $thumbprint = $null
    $subject = $null
    if ($null -ne $signature.SignerCertificate) {
        $thumbprint = $signature.SignerCertificate.Thumbprint
        $subject = $signature.SignerCertificate.Subject
    }
    return @{
        status = [string]$signature.Status
        signer = $subject
        certificate_thumbprint = $thumbprint
        status_message = [string]$signature.StatusMessage
    }
}

$hostPath = Join-Path $HarnessDirectory "ycdesk-vm-acceptance-service.exe"
$launcherPath = Join-Path $HarnessDirectory "ycdesk-token-bound-launcher.exe"
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$os = Get-CimInstance Win32_OperatingSystem
$service = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
$serviceAcl = $null
$serviceConfig = $null
if ($null -ne $service) {
    $serviceConfig = (& sc.exe qc $ServiceName 2>&1 | Out-String).Trim()
    $serviceAcl = (& sc.exe sdshow $ServiceName 2>&1 | Out-String).Trim()
}

$directoryAcl = @()
if (Test-Path -LiteralPath $HarnessDirectory -PathType Container) {
    $currentDirectory = [System.IO.DirectoryInfo]::new(
        [System.IO.Path]::GetFullPath($HarnessDirectory)
    )
    while ($null -ne $currentDirectory) {
        $item = Get-Item -LiteralPath $currentDirectory.FullName -Force
        $acl = Get-Acl -LiteralPath $currentDirectory.FullName
        $directoryAcl += [ordered]@{
            path = $currentDirectory.FullName
            sddl = $acl.Sddl
            attributes = [string]$item.Attributes
            is_reparse_point = (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
        }
        $currentDirectory = $currentDirectory.Parent
    }
}

$result = [ordered]@{
    schema = "ycdesk-vm-harness-preflight-v1"
    collected_utc = [DateTime]::UtcNow.ToString("o")
    machine = $env:COMPUTERNAME
    operating_system = @{
        caption = $os.Caption
        version = $os.Version
        build_number = $os.BuildNumber
        architecture = $os.OSArchitecture
    }
    execution = @{
        elevated = $isElevated
        current_identity_sid = $identity.User.Value
    }
    harness_directory = $HarnessDirectory
    directory = @{
        exists = (Test-Path -LiteralPath $HarnessDirectory -PathType Container)
        sddl_chain = $directoryAcl
        review_status = "REVIEW_REQUIRED: inspect every parent ACL, reparse point, inherited ACE, and effective write/delete permission independently"
    }
    binaries = @{
        service_host = @{
            path = $hostPath
            exists = (Test-Path -LiteralPath $hostPath -PathType Leaf)
            sha256 = Get-Sha256 $hostPath
            authenticode = Get-AuthenticodeSummary $hostPath
        }
        token_bound_launcher = @{
            path = $launcherPath
            exists = (Test-Path -LiteralPath $launcherPath -PathType Leaf)
            sha256 = Get-Sha256 $launcherPath
            authenticode = Get-AuthenticodeSummary $launcherPath
        }
    }
    service = @{
        exists = ($null -ne $service)
        state = if ($null -ne $service) { $service.State } else { $null }
        start_name = if ($null -ne $service) { $service.StartName } else { $null }
        binary_path = if ($null -ne $service) { $service.PathName } else { $null }
        configuration = $serviceConfig
        security_descriptor = $serviceAcl
        review_status = "REVIEW_REQUIRED: confirm exact image path, LocalSystem identity, and restrictive service DACL"
    }
    limitations = @(
        "Read-only preflight; it does not create, start, stop, or delete a service.",
        "It does not prove LocalSystem token state, WTSQueryUserToken, SeTcbPrivilege, CreateProcessAsUserW, desktop launch, or Job Object cleanup.",
        "Authenticode status and certificate thumbprints are evidence only; compare them with the separately approved signer pin.",
        "The collected parent-directory SDDL chain and reparse-point flags are evidence only; calculate effective write/delete access and inspect inherited ACEs independently.",
        "Do not attach this report to public issues without reviewing and redacting machine-specific identifiers."
    )
}

$json = $result | ConvertTo-Json -Depth 8
$fullOutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$outputDirectory = [System.IO.Path]::GetDirectoryName($fullOutputPath)
if (-not [string]::IsNullOrWhiteSpace($outputDirectory) -and
    -not [System.IO.Directory]::Exists($outputDirectory)) {
    [void][System.IO.Directory]::CreateDirectory($outputDirectory)
}
[System.IO.File]::WriteAllText($fullOutputPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "PREFLIGHT_REPORT=$fullOutputPath"
Write-Output "HOST_SHA256=$($result.binaries.service_host.sha256)"
Write-Output "LAUNCHER_SHA256=$($result.binaries.token_bound_launcher.sha256)"
Write-Output "SERVICE_EXISTS=$($result.service.exists)"
Write-Output "ELEVATED=$isElevated"
Write-Output "NOTE=This report is evidence collection only, not an acceptance PASS."
