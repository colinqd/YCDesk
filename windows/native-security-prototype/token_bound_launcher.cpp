#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <wtsapi32.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <wintrust.h>
#include <softpub.h>
#include <shlobj.h>
#include <iostream>
#include <string>
#include <vector>
#include <memory>
#include <cstddef>
#include <cstring>
#include <cwchar>
#include "signer_config.h"

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "wintrust.lib")
#pragma comment(lib, "crypt32.lib")

#ifndef YC_DESK_EXPECTED_SIGNER_SHA256
#define YC_DESK_EXPECTED_SIGNER_SHA256 L""
#endif

namespace {
constexpr wchar_t kRegistryPath[] = L"SOFTWARE\\YCDesk\\Security";
constexpr wchar_t kOwnerValue[] = L"OwnerSid";
constexpr wchar_t kSchemaValue[] = L"SchemaVersion";
constexpr DWORD kSchemaVersion = 1;

struct HandleCloser {
    void operator()(HANDLE h) const { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
};
using Handle = std::unique_ptr<void, HandleCloser>;
using Bytes = std::vector<BYTE>;

struct Identity {
    std::wstring userSid;
    std::wstring logonSid;
    DWORD sessionId = 0;
    LUID authId{};
};

bool SidString(PSID sid, std::wstring& result) {
    if (!sid || !IsValidSid(sid)) return false;
    LPWSTR value = nullptr;
    if (!ConvertSidToStringSidW(sid, &value)) return false;
    result.assign(value);
    LocalFree(value);
    return true;
}

bool ReadIdentity(HANDLE token, Identity& id) {
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) return false;
    Bytes user(size);
    if (!GetTokenInformation(token, TokenUser, user.data(), size, &size)) return false;
    if (!SidString(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, id.userSid)) return false;

    GetTokenInformation(token, TokenGroups, nullptr, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) return false;
    Bytes groupsBuffer(size);
    if (!GetTokenInformation(token, TokenGroups, groupsBuffer.data(), size, &size)) return false;
    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(groupsBuffer.data());
    size_t count = 0;
    for (DWORD i = 0; i < groups->GroupCount; ++i) {
        if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID) {
            ++count;
            if (!SidString(groups->Groups[i].Sid, id.logonSid)) return false;
        }
    }
    if (count != 1) return false;
    if (!GetTokenInformation(token, TokenSessionId, &id.sessionId, sizeof(id.sessionId), &size)) return false;
    TOKEN_STATISTICS stats{};
    if (!GetTokenInformation(token, TokenStatistics, &stats, sizeof(stats), &size)) return false;
    id.authId = stats.AuthenticationId;
    return id.authId.HighPart != 0 || id.authId.LowPart != 0;
}

bool SameIdentity(const Identity& a, const Identity& b) {
    return a.userSid == b.userSid && a.logonSid == b.logonSid &&
        a.sessionId == b.sessionId &&
        a.authId.HighPart == b.authId.HighPart &&
        a.authId.LowPart == b.authId.LowPart;
}

bool IsLocalSystem(HANDLE token) {
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) return false;
    Bytes buffer(size);
    if (!GetTokenInformation(token, TokenUser, buffer.data(), size, &size)) return false;
    BYTE sid[SECURITY_MAX_SID_SIZE]{};
    DWORD sidSize = sizeof(sid);
    return CreateWellKnownSid(WinLocalSystemSid, nullptr, sid, &sidSize) &&
        EqualSid(reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid, sid);
}

bool IsLocalSystemSessionZero(HANDLE token) {
    if (!IsLocalSystem(token)) return false;
    DWORD sessionId = MAXDWORD;
    DWORD size = 0;
    return GetTokenInformation(token, TokenSessionId, &sessionId,
        sizeof(sessionId), &size) && sessionId == 0;
}

bool VerifyOwnerKey(HKEY key) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    const DWORD status = GetSecurityInfo(key, SE_REGISTRY_KEY,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &dacl, nullptr, &sd);
    if (status != ERROR_SUCCESS) return false;

    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    BOOL present = FALSE, defaulted = TRUE;
    bool valid = GetSecurityDescriptorControl(sd, &control, &revision) &&
        GetSecurityDescriptorDacl(sd, &present, &dacl, &defaulted) &&
        present && !defaulted && (control & SE_DACL_PROTECTED) != 0 &&
        (control & SE_DACL_DEFAULTED) == 0;

    BYTE systemSid[SECURITY_MAX_SID_SIZE]{}, adminsSid[SECURITY_MAX_SID_SIZE]{};
    DWORD systemSize = sizeof(systemSid), adminsSize = sizeof(adminsSid);
    valid = valid &&
        CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSid, &systemSize) &&
        CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminsSid, &adminsSize) &&
        owner && EqualSid(owner, adminsSid) && dacl && dacl->AceCount == 2;

    bool sawSystem = false, sawAdmins = false;
    for (DWORD i = 0; valid && i < dacl->AceCount; ++i) {
        void* raw = nullptr;
        if (!GetAce(dacl, i, &raw)) { valid = false; break; }
        const auto* header = static_cast<const ACE_HEADER*>(raw);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0 ||
            header->AceSize < offsetof(ACCESS_ALLOWED_ACE, SidStart) + offsetof(SID, SubAuthority)) {
            valid = false; break;
        }
        const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
        PSID sid = const_cast<DWORD*>(&ace->SidStart);
        if (ace->Mask != KEY_ALL_ACCESS || !IsValidSid(sid)) { valid = false; break; }
        const size_t sidLength = GetLengthSid(sid);
        if (header->AceSize != offsetof(ACCESS_ALLOWED_ACE, SidStart) + sidLength) {
            valid = false; break;
        }
        if (EqualSid(sid, systemSid) && !sawSystem) sawSystem = true;
        else if (EqualSid(sid, adminsSid) && !sawAdmins) sawAdmins = true;
        else valid = false;
    }
    valid = valid && sawSystem && sawAdmins;
    if (sd) LocalFree(sd);
    return valid;
}

bool IsPermittedOwnerSid(const std::wstring& ownerSid) {
    return ownerSid != L"S-1-5-18" && ownerSid != L"S-1-5-19" &&
        ownerSid != L"S-1-5-20" && ownerSid.rfind(L"S-1-5-80-", 0) != 0;
}

bool ReadOwnerSid(std::wstring& ownerSid) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, kRegistryPath, 0,
            KEY_QUERY_VALUE | READ_CONTROL, &key) != ERROR_SUCCESS) return false;
    bool valid = VerifyOwnerKey(key);
    DWORD schema = 0, type = 0, size = sizeof(schema);
    if (valid) valid = RegQueryValueExW(key, kSchemaValue, nullptr, &type,
        reinterpret_cast<BYTE*>(&schema), &size) == ERROR_SUCCESS &&
        type == REG_DWORD && size == sizeof(schema) && schema == kSchemaVersion;

    Bytes sidBytes;
    if (valid) {
        size = 0; type = 0;
        valid = RegQueryValueExW(key, kOwnerValue, nullptr, &type, nullptr, &size) == ERROR_SUCCESS &&
            type == REG_BINARY && size >= offsetof(SID, SubAuthority) && size <= SECURITY_MAX_SID_SIZE;
    }
    if (valid) {
        sidBytes.resize(size);
        valid = RegQueryValueExW(key, kOwnerValue, nullptr, &type, sidBytes.data(), &size) == ERROR_SUCCESS &&
            type == REG_BINARY && size <= sidBytes.size();
        if (valid) {
            sidBytes.resize(size);
            const size_t header = offsetof(SID, SubAuthority);
            valid = sidBytes.size() >= header && sidBytes.size() <= SECURITY_MAX_SID_SIZE;
            if (valid) {
                const BYTE count = sidBytes[1];
                const size_t expected = header + static_cast<size_t>(count) * sizeof(DWORD);
                valid = count <= SID_MAX_SUB_AUTHORITIES && sidBytes.size() == expected &&
                    IsValidSid(sidBytes.data()) &&
                    GetLengthSid(sidBytes.data()) == sidBytes.size();
            }
        }
    }
    RegCloseKey(key);
    if (!valid || !SidString(sidBytes.data(), ownerSid)) return false;
    // Device ownership must never be assigned to built-in service identities.
    return IsPermittedOwnerSid(ownerSid);
}

class PrivilegeScope {
public:
    PrivilegeScope() = default;
    PrivilegeScope(const PrivilegeScope&) = delete;
    PrivilegeScope& operator=(const PrivilegeScope&) = delete;
    ~PrivilegeScope() { if (!Restore()) ExitProcess(ERROR_PRIVILEGE_NOT_HELD); }

    bool Enable(const wchar_t* name) {
        HANDLE raw = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &raw)) return false;
        token_.reset(raw);
        LUID luid{};
        if (!LookupPrivilegeValueW(nullptr, name, &luid)) return false;
        TOKEN_PRIVILEGES requested{};
        requested.PrivilegeCount = 1;
        requested.Privileges[0].Luid = luid;
        requested.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        DWORD returned = sizeof(previous_);
        SetLastError(ERROR_SUCCESS);
        const BOOL ok = AdjustTokenPrivileges(token_.get(), FALSE, &requested,
            sizeof(previous_), &previous_, &returned);
        const DWORD error = GetLastError();
        if (!ok) return false;
        active_ = true;
        return error != ERROR_NOT_ALL_ASSIGNED && returned <= sizeof(previous_);
    }

    bool Restore() {
        if (!active_) return true;
        SetLastError(ERROR_SUCCESS);
        const BOOL ok = AdjustTokenPrivileges(token_.get(), FALSE, &previous_, 0, nullptr, nullptr);
        const DWORD error = GetLastError();
        if (!ok || error == ERROR_NOT_ALL_ASSIGNED) return false;
        active_ = false;
        return true;
    }
private:
    Handle token_;
    TOKEN_PRIVILEGES previous_{};
    bool active_ = false;
};

bool QueryWtsIdentity(DWORD sessionId, Identity& identity) {
    HANDLE raw = nullptr;
    if (!WTSQueryUserToken(sessionId, &raw)) return false;
    Handle token(raw);
    return ReadIdentity(token.get(), identity) && identity.sessionId == sessionId;
}

bool FindUniqueOwnerSession(const std::wstring& ownerSid, Identity& selected) {
    PWTS_SESSION_INFOW sessions = nullptr;
    DWORD count = 0;
    if (!WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &sessions, &count)) return false;
    bool valid = true;
    size_t matches = 0;
    for (DWORD i = 0; i < count; ++i) {
        if (sessions[i].SessionId == 0 || sessions[i].State != WTSActive) continue;
        Identity identity{};
        if (!QueryWtsIdentity(sessions[i].SessionId, identity)) { valid = false; break; }
        if (identity.userSid == ownerSid) { ++matches; selected = identity; }
    }
    WTSFreeMemory(sessions);
    return valid && matches == 1;
}

bool SessionStillMatches(const std::wstring& ownerSid, const Identity& expected) {
    Identity selected{};
    if (!FindUniqueOwnerSession(ownerSid, selected) || !SameIdentity(selected, expected)) return false;
    LPWSTR stateBuffer = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, expected.sessionId,
            WTSConnectState, &stateBuffer, &bytes)) return false;
    const bool active = stateBuffer && bytes >= sizeof(WTS_CONNECTSTATE_CLASS) &&
        *reinterpret_cast<WTS_CONNECTSTATE_CLASS*>(stateBuffer) == WTSActive;
    if (stateBuffer) WTSFreeMemory(stateBuffer);
    return active;
}

std::wstring FixedExecutablePath() {
    PWSTR programFiles = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, nullptr, &programFiles)) ||
        !programFiles) return {};
    std::wstring path = std::wstring(programFiles) + L"\\YCDesk\\YCDesk.exe";
    CoTaskMemFree(programFiles);
    return path;
}

bool ParseSignerHash(const std::wstring& value, BYTE expected[32]) {
    if (value.size() != 64) return false;
    auto nibble = [](wchar_t ch) -> int {
        if (ch >= L'0' && ch <= L'9') return ch - L'0';
        if (ch >= L'a' && ch <= L'f') return ch - L'a' + 10;
        if (ch >= L'A' && ch <= L'F') return ch - L'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < 32; ++i) {
        const int high = nibble(value[i * 2]);
        const int low = nibble(value[i * 2 + 1]);
        if (high < 0 || low < 0) return false;
        expected[i] = static_cast<BYTE>((high << 4) | low);
    }
    return true;
}

bool ParseExpectedSignerHash(BYTE expected[32]) {
    return ParseSignerHash(YC_DESK_EXPECTED_SIGNER_SHA256, expected);
}

bool VerifySignedExecutable(const std::wstring& path) {
    // The signer certificate SHA-256 thumbprint is a build-time trust anchor.
    // An empty or malformed pin disables launching; callers cannot override it.
    BYTE expectedHash[32]{};
    if (!ParseExpectedSignerHash(expectedHash)) return false;

    WINTRUST_FILE_INFO fileInfo{};
    fileInfo.cbStruct = sizeof(fileInfo);
    fileInfo.pcwszFilePath = path.c_str();
    WINTRUST_DATA trust{};
    trust.cbStruct = sizeof(trust);
    trust.dwUIChoice = WTD_UI_NONE;
    trust.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
    trust.dwUnionChoice = WTD_CHOICE_FILE;
    trust.pFile = &fileInfo;
    trust.dwStateAction = WTD_STATEACTION_VERIFY;
    trust.dwProvFlags = WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_CACHE_ONLY_URL_RETRIEVAL;

    GUID policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    const LONG status = WinVerifyTrust(nullptr, &policy, &trust);
    bool signerMatches = false;
    if (status == ERROR_SUCCESS) {
        CRYPT_PROVIDER_DATA* provider = WTHelperProvDataFromStateData(trust.hWVTStateData);
        CRYPT_PROVIDER_SGNR* signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
        CRYPT_PROVIDER_CERT* cert = signer ? WTHelperGetProvCertFromChain(signer, 0) : nullptr;
        if (cert && cert->pCert) {
            BYTE actualHash[32]{};
            DWORD hashSize = sizeof(actualHash);
            signerMatches = CertGetCertificateContextProperty(cert->pCert,
                CERT_SHA256_HASH_PROP_ID, actualHash, &hashSize) &&
                hashSize == sizeof(actualHash) &&
                memcmp(actualHash, expectedHash, sizeof(actualHash)) == 0;
        }
    }
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(nullptr, &policy, &trust);
    return status == ERROR_SUCCESS && signerMatches;
}

bool ValidateExecutablePath(const std::wstring& path) {
    if (path.empty()) return false;
    HANDLE raw = CreateFileW(path.c_str(), GENERIC_READ,
        FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (raw == INVALID_HANDLE_VALUE) return false;
    Handle file(raw);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(file.get(), &info)) return false;
    if ((info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) return false;

    wchar_t finalPath[MAX_PATH]{};
    wchar_t expectedPath[MAX_PATH]{};
    const DWORD finalLength = GetFinalPathNameByHandleW(file.get(), finalPath,
        static_cast<DWORD>(_countof(finalPath)), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    const DWORD expectedLength = GetFullPathNameW(path.c_str(),
        static_cast<DWORD>(_countof(expectedPath)), expectedPath, nullptr);
    if (finalLength == 0 || finalLength >= _countof(finalPath) ||
        expectedLength == 0 || expectedLength >= _countof(expectedPath)) return false;
    const wchar_t* normalizedFinal = finalPath;
    if (wcsncmp(finalPath, L"\\\\?\\", 4) == 0) normalizedFinal += 4;
    if (CompareStringOrdinal(normalizedFinal, -1, expectedPath, -1, TRUE) != CSTR_EQUAL) return false;
    return VerifySignedExecutable(path);
}

bool LaunchAndSupervise(const std::wstring& ownerSid, const Identity& expected,
        Handle& userToken, PrivilegeScope& tcb) {
    const std::wstring executable = FixedExecutablePath();
    if (!ValidateExecutablePath(executable)) {
        std::wcerr << L"DENIED executable_path_or_publisher_untrusted\n";
        return false;
    }
    Identity fresh{};
    if (!ReadIdentity(userToken.get(), fresh) || !SameIdentity(expected, fresh) ||
        !tcb.Enable(SE_TCB_NAME) || !SessionStillMatches(ownerSid, expected) ||
        !tcb.Restore()) {
        std::wcerr << L"DENIED token_changed_before_process_creation\n";
        return false;
    }

    PrivilegeScope quotaPrivilege, assignPrivilege;
    if (!quotaPrivilege.Enable(SE_INCREASE_QUOTA_NAME) ||
        !assignPrivilege.Enable(SE_ASSIGNPRIMARYTOKEN_NAME)) {
        std::wcerr << L"DENIED required_process_creation_privilege_unavailable\n";
        return false;
    }

    HANDLE jobRaw = CreateJobObjectW(nullptr, nullptr);
    if (!jobRaw) return false;
    Handle job(jobRaw);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jobLimits{};
    jobLimits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
            &jobLimits, sizeof(jobLimits))) return false;

    LPVOID environment = nullptr;
    if (!CreateEnvironmentBlock(&environment, userToken.get(), FALSE)) return false;

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.lpDesktop = const_cast<LPWSTR>(L"winsta0\\default");
    const size_t separator = executable.find_last_of(L"\\/");
    if (separator == std::wstring::npos) {
        DestroyEnvironmentBlock(environment);
        return false;
    }
    const std::wstring workingDirectory = executable.substr(0, separator);
    PROCESS_INFORMATION process{};
    const BOOL created = CreateProcessAsUserW(userToken.get(), executable.c_str(),
        nullptr, nullptr, nullptr, FALSE,
        CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED,
        environment, workingDirectory.c_str(), &startup, &process);
    DestroyEnvironmentBlock(environment);
    if (!created) {
        std::wcerr << L"CreateProcessAsUser_failed " << GetLastError() << L"\n";
        return false;
    }
    userToken.reset();
    Handle processHandle(process.hProcess);
    Handle threadHandle(process.hThread);
    // Assign the still-suspended child to the kill-on-close job before any
    // later operation can fail, so every subsequent early return kills it.
    if (!AssignProcessToJobObject(job.get(), processHandle.get())) {
        TerminateProcess(processHandle.get(), ERROR_ACCESS_DENIED);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED process_job_assignment_failed\n";
        return false;
    }
    const bool assignRestored = assignPrivilege.Restore();
    const bool quotaRestored = quotaPrivilege.Restore();
    if (!assignRestored || !quotaRestored) {
        TerminateProcess(processHandle.get(), ERROR_PRIVILEGE_NOT_HELD);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED process_creation_privilege_restore_failed\n";
        return false;
    }

    HANDLE childTokenRaw = nullptr;
    if (!OpenProcessToken(processHandle.get(), TOKEN_QUERY, &childTokenRaw)) {
        TerminateProcess(processHandle.get(), ERROR_ACCESS_DENIED);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED child_process_token_unavailable\n";
        return false;
    }
    Handle childToken(childTokenRaw);
    Identity childIdentity{};
    if (!ReadIdentity(childToken.get(), childIdentity) ||
        !SameIdentity(childIdentity, expected)) {
        TerminateProcess(processHandle.get(), ERROR_ACCESS_DENIED);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED child_process_identity_mismatch\n";
        return false;
    }
    childToken.reset();

    // The child remains suspended while the complete WTS owner-session set is
    // checked again after process creation, closing the create/logoff race window.
    const bool tcbEnabledAfterCreate = tcb.Enable(SE_TCB_NAME);
    const bool sessionMatchesAfterCreate =
        tcbEnabledAfterCreate && SessionStillMatches(ownerSid, expected);
    const bool tcbRestoredAfterCreate = tcb.Restore();
    if (!sessionMatchesAfterCreate || !tcbRestoredAfterCreate) {
        TerminateProcess(processHandle.get(), ERROR_ACCESS_DENIED);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED session_changed_while_child_suspended\n";
        return false;
    }
    if (ResumeThread(threadHandle.get()) == static_cast<DWORD>(-1)) {
        TerminateProcess(processHandle.get(), ERROR_PROCESS_ABORTED);
        WaitForSingleObject(processHandle.get(), 5000);
        std::wcerr << L"DENIED process_resume_failed\n";
        return false;
    }
    threadHandle.reset();
    std::wcout << L"LAUNCH_BOUND pid=" << process.dwProcessId
               << L" session=" << expected.sessionId << L"\n";

    // Keep the process handle open and bind its lifetime to the exact logon tuple.
    for (;;) {
        const DWORD wait = WaitForSingleObject(processHandle.get(), 1000);
        if (wait == WAIT_OBJECT_0) return true;
        if (wait != WAIT_TIMEOUT) {
            TerminateProcess(processHandle.get(), ERROR_PROCESS_ABORTED);
            return false;
        }
        const bool tcbEnabled = tcb.Enable(SE_TCB_NAME);
        const bool sessionMatches = tcbEnabled && SessionStillMatches(ownerSid, expected);
        const bool tcbRestored = tcb.Restore();
        if (!sessionMatches || !tcbRestored) {
            std::wcerr << L"REVOKE session_identity_or_lifecycle_changed\n";
            TerminateProcess(processHandle.get(), ERROR_ACCESS_DENIED);
            WaitForSingleObject(processHandle.get(), 5000);
            return false;
        }
    }
}

int SelfTest() {
    Identity a{};
    a.userSid = L"S-1-5-21-1-2-3-1001";
    a.logonSid = L"S-1-5-5-0-100";
    a.sessionId = 2;
    a.authId.LowPart = 123;
    Identity b = a;
    b.userSid += L"-1";
    if (SameIdentity(a, b)) return 2;
    b = a;
    b.logonSid += L"-1";
    if (SameIdentity(a, b)) return 3;
    b = a;
    b.sessionId++;
    if (SameIdentity(a, b)) return 4;
    b = a;
    b.authId.LowPart++;
    if (SameIdentity(a, b)) return 5;

    if (!IsPermittedOwnerSid(L"S-1-5-21-1-2-3-1001") ||
        IsPermittedOwnerSid(L"S-1-5-18") ||
        IsPermittedOwnerSid(L"S-1-5-19") ||
        IsPermittedOwnerSid(L"S-1-5-20") ||
        IsPermittedOwnerSid(L"S-1-5-80-123-456")) return 6;

    BYTE hash[32]{};
    if (!ParseSignerHash(L"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", hash)) return 7;
    if (ParseSignerHash(L"not-a-thumbprint", hash)) return 8;
    if (ParseSignerHash(L"", hash)) return 9;
    const std::wstring executable = FixedExecutablePath();
    if (executable.empty() || executable.find(L"\\YCDesk\\YCDesk.exe") == std::wstring::npos) return 10;
    if (std::wstring(YC_DESK_EXPECTED_SIGNER_SHA256).empty()) {
        std::wcout << L"SELF_TEST_PASS launch_disabled_until_signer_sha256_pin_configured\n";
        return 0;
    }
    if (!ParseExpectedSignerHash(hash)) return 11;
    std::wcout << L"SELF_TEST_PASS\n";
    return 0;
}

int RunLauncher() {
    HANDLE serviceRaw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &serviceRaw)) return 10;
    Handle serviceToken(serviceRaw);
    if (!IsLocalSystemSessionZero(serviceToken.get())) {
        std::wcerr << L"DENIED LocalSystem_Session0_service_required\n";
        return 11;
    }

    std::wstring ownerSid;
    if (!ReadOwnerSid(ownerSid)) {
        std::wcerr << L"DENIED owner_record_invalid\n";
        return 12;
    }

    PrivilegeScope tcb;
    if (!tcb.Enable(SE_TCB_NAME)) {
        std::wcerr << L"DENIED SeTcbPrivilege_unavailable\n";
        return 13;
    }
    Identity selected{};
    if (!FindUniqueOwnerSession(ownerSid, selected)) {
        std::wcerr << L"DENIED owner_session_missing_ambiguous_or_unreadable\n";
        return 14;
    }
    HANDLE tokenRaw = nullptr;
    if (!WTSQueryUserToken(selected.sessionId, &tokenRaw)) return 15;
    Handle userToken(tokenRaw);
    Identity fresh{};
    if (!ReadIdentity(userToken.get(), fresh) || !SameIdentity(selected, fresh) ||
        !SessionStillMatches(ownerSid, selected)) {
        std::wcerr << L"DENIED owner_session_changed_during_selection\n";
        return 16;
    }
    if (!tcb.Restore()) {
        std::wcerr << L"DENIED SeTcbPrivilege_restore_failed\n";
        return 17;
    }
    // Keep the selected primary token open; briefly re-enable SeTcbPrivilege
    // only for the immediate pre-launch check and periodic lifecycle checks.
    return LaunchAndSupervise(ownerSid, selected, userToken, tcb) ? 0 : 18;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return SelfTest();
    if (argc == 2 && std::wstring(argv[1]) == L"--launch-owner") return RunLauncher();
    std::wcerr << L"Usage: ycdesk-token-bound-launcher.exe --self-test | --launch-owner\n";
    return 1;
}
