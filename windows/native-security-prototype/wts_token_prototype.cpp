#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <wtsapi32.h>
#include <sddl.h>
#include <iostream>
#include <string>
#include <vector>
#include <memory>

#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "advapi32.lib")

struct HandleCloser { void operator()(HANDLE h) const { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); } };
using UniqueHandle = std::unique_ptr<void, HandleCloser>;

struct TokenIdentity {
    std::wstring userSid;
    std::wstring logonSid;
    DWORD sessionId = 0;
    LUID authenticationId{};
};

bool SidToString(PSID sid, std::wstring& out) {
    if (!sid || !IsValidSid(sid)) return false;
    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(sid, &text)) return false;
    out.assign(text);
    LocalFree(text);
    return true;
}

bool ReadTokenIdentity(HANDLE token, TokenIdentity& out, std::wstring& error) {
    DWORD needed = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0) {
        error = L"TokenUser_query_failed"; return false;
    }
    std::vector<BYTE> userBuffer(needed);
    if (!GetTokenInformation(token, TokenUser, userBuffer.data(), needed, &needed)) {
        error = L"TokenUser_read_failed"; return false;
    }
    auto* user = reinterpret_cast<TOKEN_USER*>(userBuffer.data());
    if (!SidToString(user->User.Sid, out.userSid)) {
        error = L"TokenUser_sid_invalid"; return false;
    }

    GetTokenInformation(token, TokenGroups, nullptr, 0, &needed);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0) {
        error = L"TokenGroups_query_failed"; return false;
    }
    std::vector<BYTE> groupBuffer(needed);
    if (!GetTokenInformation(token, TokenGroups, groupBuffer.data(), needed, &needed)) {
        error = L"TokenGroups_read_failed"; return false;
    }
    auto* groups = reinterpret_cast<TOKEN_GROUPS*>(groupBuffer.data());
    size_t matches = 0;
    for (DWORD i = 0; i < groups->GroupCount; ++i) {
        if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID) {
            ++matches;
            if (!SidToString(groups->Groups[i].Sid, out.logonSid)) {
                error = L"LogonSid_invalid"; return false;
            }
        }
    }
    if (matches != 1) {
        error = L"LogonSid_missing_or_ambiguous"; return false;
    }

    if (!GetTokenInformation(token, TokenSessionId, &out.sessionId, sizeof(out.sessionId), &needed)) {
        error = L"TokenSessionId_read_failed"; return false;
    }
    TOKEN_STATISTICS stats{};
    if (!GetTokenInformation(token, TokenStatistics, &stats, sizeof(stats), &needed)) {
        error = L"TokenStatistics_read_failed"; return false;
    }
    out.authenticationId = stats.AuthenticationId;
    return true;
}

class ScopedPrivilege {
public:
    ScopedPrivilege() = default;
    ScopedPrivilege(const ScopedPrivilege&) = delete;
    ScopedPrivilege& operator=(const ScopedPrivilege&) = delete;
    ~ScopedPrivilege() { Restore(); }

    bool Enable(const wchar_t* name, std::wstring& error) {
        HANDLE raw = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &raw)) {
            error = L"OpenProcessToken_failed"; return false;
        }
        token_.reset(raw);
        LUID luid{};
        if (!LookupPrivilegeValueW(nullptr, name, &luid)) {
            error = L"LookupPrivilegeValue_failed"; return false;
        }
        TOKEN_PRIVILEGES desired{};
        desired.PrivilegeCount = 1;
        desired.Privileges[0].Luid = luid;
        desired.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        DWORD returned = sizeof(previous_);
        SetLastError(ERROR_SUCCESS);
        if (!AdjustTokenPrivileges(token_.get(), FALSE, &desired, sizeof(previous_), &previous_, &returned) ||
            GetLastError() == ERROR_NOT_ALL_ASSIGNED) {
            error = L"Privilege_not_available"; return false;
        }
        active_ = true;
        return true;
    }

    bool Restore() {
        if (!active_) return true;
        active_ = false;
        SetLastError(ERROR_SUCCESS);
        return AdjustTokenPrivileges(token_.get(), FALSE, &previous_, 0, nullptr, nullptr) &&
            GetLastError() != ERROR_NOT_ALL_ASSIGNED;
    }

private:
    UniqueHandle token_;
    TOKEN_PRIVILEGES previous_{};
    bool active_ = false;
};

bool IsLocalSystem(HANDLE token) {
    DWORD needed = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0) return false;
    std::vector<BYTE> buffer(needed);
    if (!GetTokenInformation(token, TokenUser, buffer.data(), needed, &needed)) return false;
    BYTE systemSidBuffer[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(systemSidBuffer);
    if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSidBuffer, &sidSize)) return false;
    return EqualSid(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid, systemSidBuffer) == TRUE;
}

int SelfTest() {
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return 2;
    UniqueHandle token(raw);
    TokenIdentity identity{};
    std::wstring error;
    if (!ReadTokenIdentity(token.get(), identity, error)) {
        std::wcerr << L"SELF_TEST_FAIL " << error << L"\n"; return 3;
    }
    if (identity.userSid.empty() || identity.logonSid.empty() || (identity.authenticationId.HighPart == 0 &&
        identity.authenticationId.LowPart == 0)) {
        std::wcerr << L"SELF_TEST_FAIL incomplete_identity\n"; return 4;
    }
    std::wcout << L"SELF_TEST_PASS user_sid=" << identity.userSid
               << L" logon_sid=" << identity.logonSid
               << L" session_id=" << identity.sessionId
               << L" authentication_luid=" << identity.authenticationId.HighPart
               << L":" << identity.authenticationId.LowPart << L"\n";
    return 0;
}

int AuditActiveSessions() {
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &raw)) return 10;
    UniqueHandle serviceToken(raw);
    if (!IsLocalSystem(serviceToken.get())) {
        std::wcerr << L"DENIED LocalSystem_required\n"; return 11;
    }

    std::wstring error;
    ScopedPrivilege tcbPrivilege;
    if (!tcbPrivilege.Enable(SE_TCB_NAME, error)) {
        std::wcerr << L"DENIED " << error << L"\n"; return 12;
    }

    PWTS_SESSION_INFOW sessions = nullptr;
    DWORD count = 0;
    if (!WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &sessions, &count)) {
        std::wcerr << L"WTS_enumeration_failed " << GetLastError() << L"\n";
        return 13;
    }

    int result = 0;
    for (DWORD i = 0; i < count; ++i) {
        if (sessions[i].State != WTSActive || sessions[i].SessionId == 0) continue;
        HANDLE userRaw = nullptr;
        if (!WTSQueryUserToken(sessions[i].SessionId, &userRaw)) {
            std::wcerr << L"SESSION " << sessions[i].SessionId << L" token_query_failed " << GetLastError() << L"\n";
            result = 14; continue;
        }
        UniqueHandle userToken(userRaw);
        TokenIdentity identity{};
        if (!ReadTokenIdentity(userToken.get(), identity, error) || identity.sessionId != sessions[i].SessionId) {
            std::wcerr << L"SESSION " << sessions[i].SessionId << L" identity_invalid " << error << L"\n";
            result = 15; continue;
        }
        std::wcout << L"SESSION " << identity.sessionId << L" user_sid=" << identity.userSid
                   << L" logon_sid=" << identity.logonSid
                   << L" authentication_luid=" << identity.authenticationId.HighPart
                   << L":" << identity.authenticationId.LowPart << L"\n";
    }
    WTSFreeMemory(sessions);

    // Restore the exact previous privilege state before returning.
    if (!tcbPrivilege.Restore()) return 17;
    return result;
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return SelfTest();
    if (argc == 2 && std::wstring(argv[1]) == L"--audit-active-sessions") return AuditActiveSessions();
    std::wcerr << L"Usage: ycdesk-wts-token-prototype.exe --self-test | --audit-active-sessions\n";
    return 1;
}
