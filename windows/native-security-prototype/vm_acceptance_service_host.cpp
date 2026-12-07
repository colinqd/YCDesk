#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <winsvc.h>
#include <iostream>
#include <string>
#include <vector>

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

bool GetSiblingLauncher(std::wstring& launcher, std::wstring& directory) {
    std::vector<wchar_t> module(32768);
    const DWORD length = GetModuleFileNameW(nullptr, module.data(), static_cast<DWORD>(module.size()));
    if (length == 0 || length >= module.size()) return false;
    std::wstring host(module.data(), length);
    const size_t slash = host.find_last_of(L"\\/");
    if (slash == std::wstring::npos) return false;
    directory = host.substr(0, slash);
    launcher = directory + L"\\ycdesk-token-bound-launcher.exe";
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
    if (!GetSiblingLauncher(launcher, directory)) {
        ReportStatus(SERVICE_STOPPED, ERROR_BAD_PATHNAME);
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
    std::wstring launcher, directory;
    if (!GetSiblingLauncher(launcher, directory)) return 2;
    if (launcher.find(L"ycdesk-token-bound-launcher.exe") == std::wstring::npos) return 3;
    if (directory.empty()) return 4;
    std::wcout << L"SELF_TEST_PASS fixed_sibling_launcher_path service_name="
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
