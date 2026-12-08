#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <aclapi.h>
#include <shlobj.h>
#include <sddl.h>
#include <winsvc.h>
#include <iostream>
#include <string>
#include <vector>
#include <cwchar>

#pragma comment(lib, "advapi32.lib")

namespace {
constexpr wchar_t kServiceName[] = L"YCDeskVmAcceptanceHost";
SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
SERVICE_STATUS g_status{};
HANDLE g_stopEvent = nullptr;
HANDLE g_childProcess = nullptr;
SRWLOCK g_stateLock = SRWLOCK_INIT;

bool IsLocalSystemSessionZero() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) {
        CloseHandle(token);
        return false;
    }
    std::vector<BYTE> buffer(size);
    const bool gotUser = GetTokenInformation(token, TokenUser, buffer.data(), size, &size) != FALSE;
    BYTE systemSid[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(systemSid);
    const bool isSystem = gotUser &&
        CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSid, &sidSize) &&
        EqualSid(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid, systemSid);
    DWORD sessionId = MAXDWORD;
    const bool gotSession = GetTokenInformation(token, TokenSessionId, &sessionId,
        sizeof(sessionId), &size) != FALSE;
    CloseHandle(token);
    return isSystem && gotSession && sessionId == 0;
}

void ReportStatusLocked(DWORD state, DWORD win32Exit = NO_ERROR, DWORD waitHint = 0) {
    if (!g_statusHandle) return;
    g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    g_status.dwCurrentState = state;
    g_status.dwWin32ExitCode = win32Exit;
    g_status.dwWaitHint = waitHint;
    g_status.dwControlsAccepted = state == SERVICE_RUNNING
        ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN : 0;
    g_status.dwCheckPoint = state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING ? 1 : 0;
    SetServiceStatus(g_statusHandle, &g_status);
}

void ReportStatus(DWORD state, DWORD win32Exit = NO_ERROR, DWORD waitHint = 0) {
    AcquireSRWLockExclusive(&g_stateLock);
    ReportStatusLocked(state, win32Exit, waitHint);
    ReleaseSRWLockExclusive(&g_stateLock);
}

DWORD WINAPI HandlerEx(DWORD control, DWORD, void*, void*) {
    AcquireSRWLockExclusive(&g_stateLock);
    if (control == SERVICE_CONTROL_INTERROGATE) {
        if (g_statusHandle) SetServiceStatus(g_statusHandle, &g_status);
        ReleaseSRWLockExclusive(&g_stateLock);
        return NO_ERROR;
    }
    if ((control == SERVICE_CONTROL_STOP || control == SERVICE_CONTROL_SHUTDOWN) && g_stopEvent) {
        SetEvent(g_stopEvent);
        ReportStatusLocked(SERVICE_STOP_PENDING, NO_ERROR, 10000);
        ReleaseSRWLockExclusive(&g_stateLock);
        return NO_ERROR;
    }
    ReleaseSRWLockExclusive(&g_stateLock);
    return ERROR_CALL_NOT_IMPLEMENTED;
}

// A process that has not entered the Job Object is not covered by
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. Keep its primary thread suspended and
// do not report service termination until the process handle is signaled.
void TerminateUnassignedProcessAndWait(HANDLE process, DWORD exitCode) {
    for (;;) {
        const DWORD state = WaitForSingleObject(process, 0);
        if (state == WAIT_OBJECT_0) return;
        if (state == WAIT_FAILED) {
            // The process handle was returned by CreateProcessW and remains
            // owned here. Do not release it or return while liveness is unknown.
            Sleep(100);
            continue;
        }

        if (TerminateProcess(process, exitCode)) {
            if (WaitForSingleObject(process, INFINITE) == WAIT_OBJECT_0) return;
            Sleep(100);
            continue;
        }

        // ERROR_ACCESS_DENIED can mean the process is already terminating.
        // Re-check its handle; if it is still live, retry rather than treating
        // closing an unrelated Job Object as a cleanup guarantee.
        if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) return;
        Sleep(50);
    }
}

class HandleLocks {
public:
    HandleLocks() = default;
    HandleLocks(const HandleLocks&) = delete;
    HandleLocks& operator=(const HandleLocks&) = delete;
    ~HandleLocks() { for (HANDLE handle : handles_) if (handle) CloseHandle(handle); }
    void Add(HANDLE handle) { handles_.push_back(handle); }
private:
    std::vector<HANDLE> handles_;
};

bool IsTrustedInstallerSid(PSID sid) {
    PSID trustedInstaller = nullptr;
    if (!ConvertStringSidToSidW(
            L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
            &trustedInstaller)) return false;
    const bool matches = EqualSid(sid, trustedInstaller) != FALSE;
    LocalFree(trustedInstaller);
    return matches;
}

bool IsTrustedDirectoryPrincipal(PSID sid) {
    BYTE systemBuffer[SECURITY_MAX_SID_SIZE]{};
    BYTE adminsBuffer[SECURITY_MAX_SID_SIZE]{};
    DWORD systemSize = sizeof(systemBuffer), adminsSize = sizeof(adminsBuffer);
    return (CreateWellKnownSid(WinLocalSystemSid, nullptr, systemBuffer, &systemSize) &&
            EqualSid(sid, systemBuffer)) ||
           (CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminsBuffer, &adminsSize) &&
            EqualSid(sid, adminsBuffer)) ||
           IsTrustedInstallerSid(sid);
}

bool HasSafeAcl(PSID owner, PACL dacl) {
    if (!owner || !IsTrustedDirectoryPrincipal(owner) || !dacl ||
        !IsValidAcl(dacl)) return false;

    const DWORD writeMask = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA |
        FILE_WRITE_ATTRIBUTES | DELETE | WRITE_DAC | WRITE_OWNER |
        FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_DELETE_CHILD |
        GENERIC_WRITE | GENERIC_ALL;
    GENERIC_MAPPING mapping{
        FILE_GENERIC_READ,
        FILE_GENERIC_WRITE,
        FILE_GENERIC_EXECUTE,
        FILE_ALL_ACCESS
    };

    for (DWORD index = 0; index < dacl->AceCount; ++index) {
        void* rawAce = nullptr;
        if (!GetAce(dacl, index, &rawAce) || !rawAce) return false;
        auto* header = static_cast<ACE_HEADER*>(rawAce);
        if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return false;
        auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
        PSID trustee = reinterpret_cast<PSID>(&ace->SidStart);
        if (!IsValidSid(trustee)) return false;
        ACCESS_MASK mapped = ace->Mask;
        MapGenericMask(&mapped, &mapping);
        if ((mapped & writeMask) != 0 && !IsTrustedDirectoryPrincipal(trustee)) {
            return false;
        }
    }
    return true;
}

bool HasSafeFileAcl(HANDLE handle) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD result = GetSecurityInfo(handle, SE_FILE_OBJECT,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &dacl, nullptr, &descriptor);
    if (result != ERROR_SUCCESS || !descriptor) return false;
    const bool valid = HasSafeAcl(owner, dacl);
    LocalFree(descriptor);
    return valid;
}
bool OpenAndLockPathComponent(const std::wstring& path, bool directory,
        HandleLocks& locks, std::wstring* finalPath = nullptr) {
    const DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT |
        (directory ? FILE_FLAG_BACKUP_SEMANTICS : FILE_ATTRIBUTE_NORMAL);
    HANDLE handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, flags, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;

    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(handle, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
        (((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory) ||
        !HasSafeFileAcl(handle)) {
        CloseHandle(handle);
        return false;
    }

    if (finalPath) {
        std::vector<wchar_t> buffer(32768);
        const DWORD length = GetFinalPathNameByHandleW(handle, buffer.data(),
            static_cast<DWORD>(buffer.size()), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
        if (length == 0 || length >= buffer.size()) {
            CloseHandle(handle);
            return false;
        }
        *finalPath = std::wstring(buffer.data(), length);
    }
    locks.Add(handle);
    return true;
}

bool ValidatePathChain(const std::wstring& path, HandleLocks& locks) {
    std::vector<wchar_t> full(32768);
    const DWORD length = GetFullPathNameW(path.c_str(), static_cast<DWORD>(full.size()),
        full.data(), nullptr);
    if (length == 0 || length >= full.size()) return false;
    const std::wstring normalized(full.data(), length);
    if (normalized.size() < 3 || normalized[1] != L':' ||
        (normalized[2] != L'\\' && normalized[2] != L'/')) return false;

    std::wstring current = normalized.substr(0, 3);
    if (!OpenAndLockPathComponent(current, true, locks)) return false;
    size_t position = 3;
    while (position < normalized.size()) {
        while (position < normalized.size() &&
            (normalized[position] == L'\\' || normalized[position] == L'/')) ++position;
        if (position >= normalized.size()) break;
        const size_t end = normalized.find_first_of(L"\\/", position);
        const bool last = end == std::wstring::npos;
        current += normalized.substr(position, last ? std::wstring::npos : end - position);
        std::wstring finalPath;
        if (!OpenAndLockPathComponent(current, !last, locks, last ? &finalPath : nullptr)) return false;
        if (last) {
            const wchar_t* normalizedFinal = finalPath.c_str();
            if (wcsncmp(normalizedFinal, L"\\\\?\\", 4) == 0) normalizedFinal += 4;
            if (CompareStringOrdinal(normalizedFinal, -1, normalized.c_str(), -1, TRUE) != CSTR_EQUAL) return false;
            break;
        }
        current += L"\\";
        position = end + 1;
    }
    return true;
}

bool GetFixedHarnessPaths(std::wstring& host, std::wstring& launcher,
        std::wstring& directory) {
    PWSTR programFiles = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DEFAULT,
            nullptr, &programFiles)) || !programFiles) return false;
    directory = std::wstring(programFiles) + L"\\YCDesk-VM-Harness";
    CoTaskMemFree(programFiles);
    host = directory + L"\\ycdesk-vm-acceptance-service.exe";
    launcher = directory + L"\\ycdesk-token-bound-launcher.exe";
    return true;
}

bool ValidateHarnessTrust(std::wstring& launcher, std::wstring& directory,
        HandleLocks& locks) {
    std::wstring expectedHost, expectedLauncher;
    if (!GetFixedHarnessPaths(expectedHost, expectedLauncher, directory)) return false;

    std::vector<wchar_t> module(32768);
    const DWORD length = GetModuleFileNameW(nullptr, module.data(),
        static_cast<DWORD>(module.size()));
    if (length == 0 || length >= module.size()) return false;
    if (CompareStringOrdinal(module.data(), static_cast<int>(length),
            expectedHost.c_str(), -1, TRUE) != CSTR_EQUAL) return false;

    if (!ValidatePathChain(expectedHost, locks) ||
        !ValidatePathChain(expectedLauncher, locks)) return false;

    // Keep all directory and executable handles open with sharing limited to
    // read access until CreateProcessW has opened the validated launcher.
    launcher = expectedLauncher;
    return true;
}

void WINAPI ServiceMain(DWORD, LPWSTR*) {
    g_statusHandle = RegisterServiceCtrlHandlerExW(kServiceName, HandlerEx, nullptr);
    if (!g_statusHandle) return;
    ReportStatus(SERVICE_START_PENDING, NO_ERROR, 10000);

    if (!IsLocalSystemSessionZero()) {
        ReportStatus(SERVICE_STOPPED, ERROR_ACCESS_DENIED);
        return;
    }

    g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!g_stopEvent) {
        ReportStatus(SERVICE_STOPPED, GetLastError());
        return;
    }

    std::wstring launcher, directory;
    HandleLocks trustedPathLocks;
    if (!ValidateHarnessTrust(launcher, directory, trustedPathLocks)) {
        ReportStatus(SERVICE_STOPPED, ERROR_ACCESS_DENIED);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }

    // Fixed sibling path and fixed argument; no caller-controlled path, token,
    // command line, environment, or working directory is accepted.
    std::wstring command = L"\"" + launcher + L"\" --launch-owner";
    std::vector<wchar_t> mutableCommand(command.begin(), command.end());
    mutableCommand.push_back(L'\0');
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) {
        const DWORD error = GetLastError();
        ReportStatus(SERVICE_STOPPED, error);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        const DWORD error = GetLastError();
        CloseHandle(job);
        ReportStatus(SERVICE_STOPPED, error);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(launcher.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE,
            CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED, nullptr, directory.c_str(), &startup, &process)) {
        const DWORD error = GetLastError();
        CloseHandle(job);
        ReportStatus(SERVICE_STOPPED, error);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }
    if (!AssignProcessToJobObject(job, process.hProcess)) {
        const DWORD error = GetLastError();
        // Assignment failed: this process is NOT in the job. Terminate it
        // while its primary thread is still suspended and wait for its handle.
        // Only then may the service release its process handle and stop.
        TerminateUnassignedProcessAndWait(process.hProcess, error);
        CloseHandle(job); // No child was assigned; this only closes the empty job.
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        ReportStatus(SERVICE_STOPPED, error);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }
    if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
        const DWORD error = GetLastError();
        TerminateProcess(process.hProcess, error);
        CloseHandle(job); // KILL_ON_JOB_CLOSE is the final cleanup guarantee.
        WaitForSingleObject(process.hProcess, INFINITE);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        ReportStatus(SERVICE_STOPPED, error);
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
        return;
    }
    CloseHandle(process.hThread);
    g_childProcess = process.hProcess;
    ReportStatus(SERVICE_RUNNING);

    HANDLE waits[] = { g_stopEvent, g_childProcess };
    const DWORD wait = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
    // Any wait result other than normal child termination is treated as a
    // teardown request. Closing the host job also kills the launcher if the
    // service process exits unexpectedly after this point.
    if (wait != WAIT_OBJECT_0 + 1 &&
        WaitForSingleObject(g_childProcess, 0) == WAIT_TIMEOUT) {
        TerminateProcess(g_childProcess, ERROR_PROCESS_ABORTED);
    }
    // Closing the job enforces kill-on-close even if TerminateProcess failed;
    // wait for the process handle before reporting SERVICE_STOPPED.
    CloseHandle(job);
    WaitForSingleObject(g_childProcess, INFINITE);

    DWORD childExit = 0;
    GetExitCodeProcess(g_childProcess, &childExit);
    CloseHandle(g_childProcess);
    g_childProcess = nullptr;
    AcquireSRWLockExclusive(&g_stateLock);
    if (g_stopEvent) {
        CloseHandle(g_stopEvent);
        g_stopEvent = nullptr;
    }
    ReportStatusLocked(SERVICE_STOPPED, wait == WAIT_OBJECT_0 ? NO_ERROR : childExit);
    ReleaseSRWLockExclusive(&g_stateLock);
}

int SelfTest() {
    std::wstring host, launcher, directory;
    if (!GetFixedHarnessPaths(host, launcher, directory)) return 2;
    if (host.find(L"ycdesk-vm-acceptance-service.exe") == std::wstring::npos) return 3;
    if (launcher.find(L"ycdesk-token-bound-launcher.exe") == std::wstring::npos) return 4;
    if (directory.empty()) return 5;
    std::vector<wchar_t> tempPath(32768);
    const DWORD tempLength = GetTempPathW(static_cast<DWORD>(tempPath.size()), tempPath.data());
    if (tempLength == 0 || tempLength >= tempPath.size()) return 6;
    HandleLocks tempLocks;
    if (ValidatePathChain(std::wstring(tempPath.data(), tempLength), tempLocks)) return 7;

    BYTE systemSid[SECURITY_MAX_SID_SIZE]{};
    DWORD systemSidSize = sizeof(systemSid);
    BYTE usersSid[SECURITY_MAX_SID_SIZE]{};
    DWORD usersSidSize = sizeof(usersSid);
    if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSid, &systemSidSize) ||
        !CreateWellKnownSid(WinBuiltinUsersSid, nullptr, usersSid, &usersSidSize)) return 8;

    BYTE unsafeAclBuffer[1024]{};
    auto* unsafeAcl = reinterpret_cast<PACL>(unsafeAclBuffer);
    if (!InitializeAcl(unsafeAcl, sizeof(unsafeAclBuffer), ACL_REVISION) ||
        !AddAccessAllowedAce(unsafeAcl, ACL_REVISION, FILE_GENERIC_WRITE, usersSid)) return 9;
    if (HasSafeAcl(systemSid, unsafeAcl)) return 10;

    BYTE safeAclBuffer[1024]{};
    auto* safeAcl = reinterpret_cast<PACL>(safeAclBuffer);
    if (!InitializeAcl(safeAcl, sizeof(safeAclBuffer), ACL_REVISION) ||
        !AddAccessAllowedAce(safeAcl, ACL_REVISION, FILE_ALL_ACCESS, systemSid)) return 11;
    if (!HasSafeAcl(systemSid, safeAcl)) return 12;

    std::wcout << L"SELF_TEST_PASS fixed_program_files_harness_root rejects_untrusted_temp_acl rejects_users_write_ace accepts_system_acl service_name="
               << kServiceName << L"\n";
    return 0;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return SelfTest();
    if (argc != 1) {
        std::wcerr << L"Usage: ycdesk-vm-acceptance-service.exe [--self-test]\n";
        return 1;
    }
    SERVICE_TABLE_ENTRYW table[] = {
        { const_cast<LPWSTR>(kServiceName), ServiceMain },
        { nullptr, nullptr }
    };
    if (!StartServiceCtrlDispatcherW(table)) return static_cast<int>(GetLastError());
    return 0;
}
