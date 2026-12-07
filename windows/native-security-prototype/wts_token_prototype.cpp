#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <wtsapi32.h>
#include <sddl.h>
#include <aclapi.h>
#include <iostream>
#include <string>
#include <vector>
#include <memory>
#include <cstddef>

#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "advapi32.lib")

namespace {

constexpr wchar_t kOwnerRegistryPath[] = L"SOFTWARE\\YCDesk\\Security";
constexpr wchar_t kOwnerSidValue[] = L"OwnerSid";
constexpr wchar_t kSchemaValue[] = L"SchemaVersion";
constexpr DWORD kSchemaVersion = 1;

struct HandleCloser {
    void operator()(HANDLE handle) const {
        if (handle && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
    }
};
using UniqueHandle = std::unique_ptr<void, HandleCloser>;
using ByteBuffer = std::vector<BYTE>;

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
        error = L"TokenUser_query_failed";
        return false;
    }

    ByteBuffer userBuffer(needed);
    if (!GetTokenInformation(token, TokenUser, userBuffer.data(), needed, &needed)) {
        error = L"TokenUser_read_failed";
        return false;
    }
    const auto* user = reinterpret_cast<const TOKEN_USER*>(userBuffer.data());
    if (!SidToString(user->User.Sid, out.userSid)) {
        error = L"TokenUser_sid_invalid";
        return false;
    }

    GetTokenInformation(token, TokenGroups, nullptr, 0, &needed);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0) {
        error = L"TokenGroups_query_failed";
        return false;
    }
    ByteBuffer groupBuffer(needed);
    if (!GetTokenInformation(token, TokenGroups, groupBuffer.data(), needed, &needed)) {
        error = L"TokenGroups_read_failed";
        return false;
    }

    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(groupBuffer.data());
    size_t logonSidCount = 0;
    for (DWORD i = 0; i < groups->GroupCount; ++i) {
        if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID) {
            ++logonSidCount;
            if (!SidToString(groups->Groups[i].Sid, out.logonSid)) {
                error = L"LogonSid_invalid";
                return false;
            }
        }
    }
    if (logonSidCount != 1) {
        error = L"LogonSid_missing_or_ambiguous";
        return false;
    }

    if (!GetTokenInformation(token, TokenSessionId, &out.sessionId,
            sizeof(out.sessionId), &needed)) {
        error = L"TokenSessionId_read_failed";
        return false;
    }

    TOKEN_STATISTICS statistics{};
    if (!GetTokenInformation(token, TokenStatistics, &statistics,
            sizeof(statistics), &needed)) {
        error = L"TokenStatistics_read_failed";
        return false;
    }
    out.authenticationId = statistics.AuthenticationId;
    if (out.authenticationId.HighPart == 0 && out.authenticationId.LowPart == 0) {
        error = L"AuthenticationId_zero";
        return false;
    }
    return true;
}

bool SameIdentity(const TokenIdentity& left, const TokenIdentity& right) {
    return left.userSid == right.userSid &&
        left.logonSid == right.logonSid &&
        left.sessionId == right.sessionId &&
        left.authenticationId.HighPart == right.authenticationId.HighPart &&
        left.authenticationId.LowPart == right.authenticationId.LowPart;
}

bool SelectUniqueOwnerIdentity(const std::vector<TokenIdentity>& activeIdentities,
        const std::wstring& ownerSid, TokenIdentity& selected, size_t& matches) {
    matches = 0;
    for (const auto& identity : activeIdentities) {
        if (identity.userSid == ownerSid) {
            ++matches;
            selected = identity;
        }
    }
    return matches == 1;
}

bool RunSelectionLogicSelfTests() {
    const std::wstring ownerSid = L"S-1-5-21-100-200-300-1001";
    TokenIdentity owner{};
    owner.userSid = ownerSid;
    owner.logonSid = L"S-1-5-5-0-100";
    owner.sessionId = 3;
    owner.authenticationId.LowPart = 0x1234;

    TokenIdentity other = owner;
    other.userSid = L"S-1-5-21-100-200-300-1002";
    other.sessionId = 4;

    TokenIdentity secondOwnerSession = owner;
    secondOwnerSession.logonSid = L"S-1-5-5-0-200";
    secondOwnerSession.sessionId = 5;
    secondOwnerSession.authenticationId.LowPart = 0x5678;

    TokenIdentity selected{};
    size_t matches = 0;
    if (SelectUniqueOwnerIdentity({other}, ownerSid, selected, matches) || matches != 0) {
        return false;
    }
    if (!SelectUniqueOwnerIdentity({other, owner}, ownerSid, selected, matches) ||
        matches != 1 || !SameIdentity(selected, owner)) {
        return false;
    }
    if (SelectUniqueOwnerIdentity({owner, secondOwnerSession}, ownerSid,
            selected, matches) || matches != 2) {
        return false;
    }

    TokenIdentity changed = owner;
    changed.userSid = other.userSid;
    if (SameIdentity(owner, changed)) return false;
    changed = owner;
    changed.logonSid = secondOwnerSession.logonSid;
    if (SameIdentity(owner, changed)) return false;
    changed = owner;
    changed.sessionId += 1;
    if (SameIdentity(owner, changed)) return false;
    changed = owner;
    changed.authenticationId.LowPart += 1;
    if (SameIdentity(owner, changed)) return false;
    return true;
}

bool IsLocalSystem(HANDLE token) {
    DWORD needed = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0) return false;
    ByteBuffer buffer(needed);
    if (!GetTokenInformation(token, TokenUser, buffer.data(), needed, &needed)) return false;

    BYTE systemSidBuffer[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(systemSidBuffer);
    if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSidBuffer, &sidSize)) return false;
    return EqualSid(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid,
        systemSidBuffer) == TRUE;
}

class ScopedPrivilege {
public:
    ScopedPrivilege() = default;
    ScopedPrivilege(const ScopedPrivilege&) = delete;
    ScopedPrivilege& operator=(const ScopedPrivilege&) = delete;

    ~ScopedPrivilege() {
        if (!Restore()) {
            // Never let this process continue if it cannot restore its token privilege state.
            ExitProcess(ERROR_PRIVILEGE_NOT_HELD);
        }
    }

    bool Enable(const wchar_t* name, std::wstring& error) {
        HANDLE raw = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(),
                TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &raw)) {
            error = L"OpenProcessToken_failed";
            return false;
        }
        token_.reset(raw);

        LUID luid{};
        if (!LookupPrivilegeValueW(nullptr, name, &luid)) {
            error = L"LookupPrivilegeValue_failed";
            return false;
        }

        TOKEN_PRIVILEGES desired{};
        desired.PrivilegeCount = 1;
        desired.Privileges[0].Luid = luid;
        desired.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;

        DWORD returned = sizeof(previous_);
        SetLastError(ERROR_SUCCESS);
        const BOOL adjusted = AdjustTokenPrivileges(token_.get(), FALSE,
            &desired, sizeof(previous_), &previous_, &returned);
        const DWORD adjustError = GetLastError();
        if (!adjusted) {
            error = L"AdjustTokenPrivileges_failed";
            return false;
        }

        // A successful call may still report ERROR_NOT_ALL_ASSIGNED. Mark the
        // state active first so every partial change is restored on failure.
        active_ = true;
        if (adjustError == ERROR_NOT_ALL_ASSIGNED) {
            error = L"Privilege_not_available";
            return false;
        }
        if (returned > sizeof(previous_)) {
            error = L"Privilege_previous_state_size_invalid";
            return false;
        }
        return true;
    }

    bool Restore() {
        if (!active_) return true;
        SetLastError(ERROR_SUCCESS);
        const BOOL restored = AdjustTokenPrivileges(token_.get(), FALSE,
            &previous_, 0, nullptr, nullptr);
        const DWORD restoreError = GetLastError();
        if (!restored || restoreError == ERROR_NOT_ALL_ASSIGNED) return false;
        active_ = false;
        return true;
    }

private:
    UniqueHandle token_;
    TOKEN_PRIVILEGES previous_{};
    bool active_ = false;
};

bool VerifyOwnerKeySecurity(HKEY key) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD status = GetSecurityInfo(key, SE_REGISTRY_KEY,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &dacl, nullptr, &descriptor);
    if (status != ERROR_SUCCESS) return false;

    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    BOOL daclPresent = FALSE;
    BOOL daclDefaulted = TRUE;
    bool valid = GetSecurityDescriptorControl(descriptor, &control, &revision) &&
        GetSecurityDescriptorDacl(descriptor, &daclPresent, &dacl, &daclDefaulted) &&
        daclPresent && !daclDefaulted &&
        (control & SE_DACL_PROTECTED) != 0 &&
        (control & SE_DACL_DEFAULTED) == 0;

    BYTE systemSid[SECURITY_MAX_SID_SIZE]{};
    BYTE adminsSid[SECURITY_MAX_SID_SIZE]{};
    DWORD systemSize = sizeof(systemSid);
    DWORD adminsSize = sizeof(adminsSid);
    const bool principalsOk =
        CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSid, &systemSize) &&
        CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminsSid, &adminsSize);

    valid = valid && principalsOk && owner != nullptr &&
        EqualSid(owner, adminsSid) && dacl != nullptr && dacl->AceCount == 2;

    bool sawSystem = false;
    bool sawAdmins = false;
    for (DWORD i = 0; valid && i < dacl->AceCount; ++i) {
        void* rawAce = nullptr;
        if (!GetAce(dacl, i, &rawAce)) {
            valid = false;
            break;
        }
        const auto* header = static_cast<const ACE_HEADER*>(rawAce);
        constexpr size_t sidOffset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
        constexpr size_t sidHeaderSize = offsetof(SID, SubAuthority);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0 ||
            header->AceSize < sidOffset + sidHeaderSize) {
            valid = false;
            break;
        }

        const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(rawAce);
        const auto* sidBytes = reinterpret_cast<const BYTE*>(&ace->SidStart);
        const BYTE subAuthorityCount = sidBytes[1];
        if (subAuthorityCount > SID_MAX_SUB_AUTHORITIES) {
            valid = false;
            break;
        }
        const size_t sidLength = sidHeaderSize +
            static_cast<size_t>(subAuthorityCount) * sizeof(DWORD);
        if (header->AceSize != sidOffset + sidLength) {
            valid = false;
            break;
        }

        PSID aceSid = const_cast<BYTE*>(sidBytes);
        if (ace->Mask != KEY_ALL_ACCESS || !IsValidSid(aceSid) ||
            static_cast<size_t>(GetLengthSid(aceSid)) != sidLength) {
            valid = false;
            break;
        }
        if (EqualSid(aceSid, systemSid)) {
            if (sawSystem) valid = false;
            sawSystem = true;
        } else if (EqualSid(aceSid, adminsSid)) {
            if (sawAdmins) valid = false;
            sawAdmins = true;
        } else {
            valid = false;
        }
    }

    valid = valid && sawSystem && sawAdmins;
    if (descriptor) LocalFree(descriptor);
    return valid;
}

bool ReadProvisionedOwnerSid(std::wstring& ownerSid) {
    HKEY key = nullptr;
    const LONG openStatus = RegOpenKeyExW(HKEY_LOCAL_MACHINE,
        kOwnerRegistryPath, 0, KEY_QUERY_VALUE | READ_CONTROL, &key);
    if (openStatus != ERROR_SUCCESS) {
        std::wcerr << L"DENIED owner_record_open_failed " << openStatus << L"\n";
        return false;
    }

    bool valid = VerifyOwnerKeySecurity(key);
    DWORD schema = 0;
    DWORD type = 0;
    DWORD size = sizeof(schema);
    if (valid) {
        valid = RegQueryValueExW(key, kSchemaValue, nullptr, &type,
            reinterpret_cast<BYTE*>(&schema), &size) == ERROR_SUCCESS &&
            type == REG_DWORD && size == sizeof(schema) && schema == kSchemaVersion;
    }

    ByteBuffer sidBytes;
    if (valid) {
        type = 0;
        size = 0;
        valid = RegQueryValueExW(key, kOwnerSidValue, nullptr, &type,
            nullptr, &size) == ERROR_SUCCESS &&
            type == REG_BINARY && size >= offsetof(SID, SubAuthority) &&
            size <= SECURITY_MAX_SID_SIZE;
    }
    if (valid) {
        sidBytes.resize(size);
        valid = RegQueryValueExW(key, kOwnerSidValue, nullptr, &type,
            sidBytes.data(), &size) == ERROR_SUCCESS && type == REG_BINARY;
        if (valid) {
            sidBytes.resize(size);
            const size_t headerSize = offsetof(SID, SubAuthority);
            valid = sidBytes.size() >= headerSize &&
                sidBytes.size() <= SECURITY_MAX_SID_SIZE;
            if (valid) {
                const BYTE count = sidBytes[1];
                const size_t expected = headerSize +
                    static_cast<size_t>(count) * sizeof(DWORD);
                valid = count <= SID_MAX_SUB_AUTHORITIES &&
                    sidBytes.size() == expected &&
                    IsValidSid(sidBytes.data()) == TRUE &&
                    static_cast<size_t>(GetLengthSid(sidBytes.data())) == sidBytes.size();
            }
        }
    }
    RegCloseKey(key);

    if (!valid) {
        std::wcerr << L"DENIED owner_record_acl_or_schema_invalid\n";
        return false;
    }
    return SidToString(sidBytes.data(), ownerSid);
}

bool QuerySessionState(DWORD sessionId, WTS_CONNECTSTATE_CLASS& state) {
    LPWSTR buffer = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,
            sessionId, WTSConnectState, &buffer, &bytes)) return false;
    const bool valid = buffer != nullptr && bytes >= sizeof(state);
    if (valid) state = *reinterpret_cast<WTS_CONNECTSTATE_CLASS*>(buffer);
    if (buffer) WTSFreeMemory(buffer);
    return valid;
}

bool QuerySessionTokenIdentity(DWORD sessionId, TokenIdentity& identity,
        std::wstring& error) {
    HANDLE raw = nullptr;
    if (!WTSQueryUserToken(sessionId, &raw)) {
        error = L"WTSQueryUserToken_failed";
        return false;
    }
    UniqueHandle token(raw);
    if (!ReadTokenIdentity(token.get(), identity, error)) return false;
    if (identity.sessionId != sessionId) {
        error = L"TokenSessionId_mismatch";
        return false;
    }
    return true;
}

bool EnumerateActiveSessionIdentities(std::vector<TokenIdentity>& identities,
        std::wstring& error) {
    PWTS_SESSION_INFOW sessions = nullptr;
    DWORD count = 0;
    if (!WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1,
            &sessions, &count)) {
        error = L"WTSEnumerateSessions_failed";
        return false;
    }

    bool valid = true;
    for (DWORD i = 0; i < count; ++i) {
        if (sessions[i].SessionId == 0 || sessions[i].State != WTSActive) continue;
        TokenIdentity identity{};
        if (!QuerySessionTokenIdentity(sessions[i].SessionId, identity, error)) {
            valid = false;
            break;
        }
        identities.push_back(identity);
    }
    WTSFreeMemory(sessions);
    return valid;
}

int AuditOwnerSession() {
    HANDLE serviceRaw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &serviceRaw)) return 20;
    UniqueHandle serviceToken(serviceRaw);
    if (!IsLocalSystem(serviceToken.get())) {
        std::wcerr << L"DENIED LocalSystem_required\n";
        return 21;
    }

    std::wstring ownerSid;
    if (!ReadProvisionedOwnerSid(ownerSid)) return 22;

    std::wstring error;
    ScopedPrivilege tcb;
    if (!tcb.Enable(SE_TCB_NAME, error)) {
        std::wcerr << L"DENIED " << error << L"\n";
        return 23;
    }

    std::vector<TokenIdentity> activeIdentities;
    if (!EnumerateActiveSessionIdentities(activeIdentities, error)) {
        std::wcerr << L"DENIED active_session_enumeration_failed reason="
                   << error << L"\n";
        return 24;
    }
    TokenIdentity ownerIdentity{};
    size_t ownerMatches = 0;
    if (!SelectUniqueOwnerIdentity(activeIdentities, ownerSid, ownerIdentity, ownerMatches)) {
        std::wcerr << L"DENIED owner_active_session_count=" << ownerMatches
                   << L" expected=1\n";
        return 26;
    }
    const DWORD ownerSessionId = ownerIdentity.sessionId;

    // Re-query the selected session and its token to reject a stale enumeration
    // snapshot, logoff/logon replacement, or Session ID reuse before reporting it.
    WTS_CONNECTSTATE_CLASS state{};
    if (!QuerySessionState(ownerSessionId, state) || state != WTSActive) {
        std::wcerr << L"DENIED owner_session_no_longer_active\n";
        return 27;
    }

    TokenIdentity revalidated{};
    if (!QuerySessionTokenIdentity(ownerSessionId, revalidated, error) ||
        !SameIdentity(ownerIdentity, revalidated)) {
        std::wcerr << L"DENIED owner_session_identity_changed reason=" << error << L"\n";
        return 28;
    }

    if (!QuerySessionState(ownerSessionId, state) || state != WTSActive) {
        std::wcerr << L"DENIED owner_session_state_changed\n";
        return 29;
    }

    // Re-enumerate all active sessions, not just the selected Session ID, so
    // a newly-created second owner session cannot be missed by the first snapshot.
    std::vector<TokenIdentity> finalActiveIdentities;
    if (!EnumerateActiveSessionIdentities(finalActiveIdentities, error)) {
        std::wcerr << L"DENIED final_active_session_enumeration_failed reason="
                   << error << L"\n";
        return 31;
    }
    TokenIdentity finalOwnerIdentity{};
    size_t finalOwnerMatches = 0;
    if (!SelectUniqueOwnerIdentity(finalActiveIdentities, ownerSid,
            finalOwnerIdentity, finalOwnerMatches) ||
        !SameIdentity(finalOwnerIdentity, ownerIdentity)) {
        std::wcerr << L"DENIED owner_session_set_changed matches="
                   << finalOwnerMatches << L"\n";
        return 32;
    }

    if (!tcb.Restore()) {
        std::wcerr << L"DENIED SeTcbPrivilege_restore_failed\n";
        return 30;
    }

    std::wcout << L"OWNER_SESSION_CANDIDATE user_sid=" << ownerIdentity.userSid
               << L" logon_sid=" << ownerIdentity.logonSid
               << L" session_id=" << ownerIdentity.sessionId
               << L" authentication_luid=" << ownerIdentity.authenticationId.HighPart
               << L":" << ownerIdentity.authenticationId.LowPart << L"\n";
    std::wcout << L"READ_ONLY_ONLY no_authorization_no_process_creation\n";
    return 0;
}

int SelfTest() {
    if (!RunSelectionLogicSelfTests()) {
        std::wcerr << L"SELF_TEST_FAIL owner_session_selection_logic\n";
        return 4;
    }
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return 2;
    UniqueHandle token(raw);
    TokenIdentity identity{};
    std::wstring error;
    if (!ReadTokenIdentity(token.get(), identity, error)) {
        std::wcerr << L"SELF_TEST_FAIL " << error << L"\n";
        return 3;
    }
    std::wcout << L"SELF_TEST_PASS user_sid=" << identity.userSid
               << L" logon_sid=" << identity.logonSid
               << L" session_id=" << identity.sessionId
               << L" authentication_luid=" << identity.authenticationId.HighPart
               << L":" << identity.authenticationId.LowPart << L"\n";
    return 0;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return SelfTest();
    if (argc == 2 && std::wstring(argv[1]) == L"--audit-owner-session") return AuditOwnerSession();
    std::wcerr << L"Usage: ycdesk-wts-token-prototype.exe --self-test | --audit-owner-session\n";
    return 1;
}
