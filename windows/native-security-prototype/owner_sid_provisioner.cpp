#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <wtsapi32.h>
#include <objbase.h>

#include <iostream>
#include <string>
#include <vector>
#include <utility>
#include <cstddef>

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "ole32.lib")

namespace {

constexpr wchar_t kOwnerRegistryPath[] = L"SOFTWARE\\YCDesk\\Security";
constexpr wchar_t kOwnerSidValue[] = L"OwnerSid";
constexpr wchar_t kSchemaValue[] = L"SchemaVersion";
constexpr DWORD kSchemaVersion = 1;

using ByteBuffer = std::vector<BYTE>;

void PrintError(const wchar_t* operation, DWORD error = GetLastError()) {
    std::wcerr << operation << L" failed (Win32=" << error << L")\n";
}

bool GetTokenUserSid(HANDLE token, ByteBuffer& sidBytes) {
    DWORD required = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &required);
    if (required == 0) return false;

    ByteBuffer tokenInfo(required);
    if (!GetTokenInformation(token, TokenUser, tokenInfo.data(), required, &required)) {
        return false;
    }

    const auto* user = reinterpret_cast<const TOKEN_USER*>(tokenInfo.data());
    if (!IsValidSid(user->User.Sid)) return false;

    const DWORD sidLength = GetLengthSid(user->User.Sid);
    sidBytes.resize(sidLength);
    return CopySid(sidLength, sidBytes.data(), user->User.Sid) == TRUE;
}

bool SidToString(PSID sid, std::wstring& value) {
    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(sid, &text)) return false;
    value.assign(text);
    LocalFree(text);
    return true;
}

bool GetCurrentProcessSid(ByteBuffer& sidBytes, DWORD& sessionId) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;

    DWORD returned = 0;
    const BOOL sessionOk = GetTokenInformation(
        token, TokenSessionId, &sessionId, sizeof(sessionId), &returned);
    const bool sidOk = GetTokenUserSid(token, sidBytes);
    CloseHandle(token);
    return sessionOk == TRUE && sidOk;
}

bool QueryWtsString(DWORD sessionId, WTS_INFO_CLASS infoClass, std::wstring& value) {
    LPWSTR buffer = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE, sessionId, infoClass, &buffer, &bytes)) {
        return false;
    }

    if (buffer == nullptr || bytes < sizeof(wchar_t) || buffer[0] == L'\0') {
        if (buffer != nullptr) WTSFreeMemory(buffer);
        return false;
    }

    value.assign(buffer);
    WTSFreeMemory(buffer);
    return true;
}

bool ResolveAccountSid(const std::wstring& account, ByteBuffer& sidBytes) {
    DWORD sidSize = 0;
    DWORD domainSize = 0;
    SID_NAME_USE use{};
    LookupAccountNameW(nullptr, account.c_str(), nullptr, &sidSize, nullptr, &domainSize, &use);
    if (sidSize == 0) return false;

    sidBytes.resize(sidSize);
    std::vector<wchar_t> domain(domainSize == 0 ? 1 : domainSize);
    if (!LookupAccountNameW(
            nullptr, account.c_str(), sidBytes.data(), &sidSize,
            domain.data(), &domainSize, &use)) {
        sidBytes.clear();
        return false;
    }

    sidBytes.resize(GetLengthSid(sidBytes.data()));
    return IsValidSid(sidBytes.data()) == TRUE;
}

bool GetCurrentInteractiveOwnerSid(ByteBuffer& ownerSid, std::wstring& ownerSidText) {
    ByteBuffer processSid;
    DWORD sessionId = 0;
    if (!GetCurrentProcessSid(processSid, sessionId)) {
        PrintError(L"Read current process token");
        return false;
    }
    if (sessionId == 0) {
        std::wcerr << L"Refusing Session 0; an interactive user session is required.\n";
        return false;
    }

    LPWSTR stateBuffer = nullptr;
    DWORD stateBytes = 0;
    if (!WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE, sessionId, WTSConnectState,
            &stateBuffer, &stateBytes)) {
        PrintError(L"Query WTS session state");
        return false;
    }
    const bool active = stateBuffer != nullptr && stateBytes >= sizeof(WTS_CONNECTSTATE_CLASS) &&
        *reinterpret_cast<WTS_CONNECTSTATE_CLASS*>(stateBuffer) == WTSActive;
    if (stateBuffer != nullptr) WTSFreeMemory(stateBuffer);
    if (!active) {
        std::wcerr << L"Refusing a session that is not WTSActive.\n";
        return false;
    }

    std::wstring userName;
    std::wstring domainName;
    if (!QueryWtsString(sessionId, WTSUserName, userName) ||
        !QueryWtsString(sessionId, WTSDomainName, domainName)) {
        std::wcerr << L"Unable to resolve the interactive account for this session.\n";
        return false;
    }

    const std::wstring account = domainName.empty()
        ? userName
        : domainName + L"\\" + userName;

    ByteBuffer wtsSid;
    if (!ResolveAccountSid(account, wtsSid)) {
        PrintError(L"Resolve WTS account to SID");
        return false;
    }

    if (!EqualSid(processSid.data(), wtsSid.data())) {
        std::wcerr << L"Refusing provisioning: elevated process identity does not match "
                      L"the interactive WTS session identity (possible alternate UAC credentials).\n";
        return false;
    }

    ownerSid = std::move(processSid);
    return SidToString(ownerSid.data(), ownerSidText);
}

bool BuildProtectedSecurityDescriptor(PSECURITY_DESCRIPTOR& descriptor) {
    descriptor = nullptr;
    // No inherited ACEs and no write access for the device owner or ordinary users.
    return ConvertStringSecurityDescriptorToSecurityDescriptorW(
        L"D:P(A;;KA;;;SY)(A;;KA;;;BA)", SDDL_REVISION_1, &descriptor, nullptr) == TRUE;
}

bool VerifyProtectedRegistryKey(HKEY key) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD status = GetSecurityInfo(
        key, SE_REGISTRY_KEY,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &dacl, nullptr, &descriptor);
    if (status != ERROR_SUCCESS) {
        PrintError(L"Read registry key security", status);
        return false;
    }

    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    BOOL daclPresent = FALSE;
    BOOL daclDefaulted = TRUE;
    bool valid = GetSecurityDescriptorControl(descriptor, &control, &revision) &&
        GetSecurityDescriptorDacl(descriptor, &daclPresent, &dacl, &daclDefaulted) &&
        daclPresent && !daclDefaulted &&
        (control & SE_DACL_PROTECTED) != 0 &&
        (control & SE_DACL_DEFAULTED) == 0;

    BYTE systemBuffer[SECURITY_MAX_SID_SIZE]{};
    BYTE adminsBuffer[SECURITY_MAX_SID_SIZE]{};
    DWORD systemSize = sizeof(systemBuffer);
    DWORD adminsSize = sizeof(adminsBuffer);
    const bool principalsOk =
        CreateWellKnownSid(WinLocalSystemSid, nullptr, systemBuffer, &systemSize) &&
        CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminsBuffer, &adminsSize);
    valid = valid && principalsOk && owner != nullptr &&
        EqualSid(owner, adminsBuffer) && dacl != nullptr &&
        dacl->AceCount == 2;

    bool sawSystem = false;
    bool sawAdmins = false;
    for (DWORD i = 0; valid && i < dacl->AceCount; ++i) {
        void* rawAce = nullptr;
        if (!GetAce(dacl, i, &rawAce)) {
            valid = false;
            break;
        }
        const auto* header = static_cast<const ACE_HEADER*>(rawAce);
        constexpr size_t aceSidOffset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
        constexpr size_t sidHeaderSize = offsetof(SID, SubAuthority);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0 ||
            header->AceSize < aceSidOffset + sidHeaderSize) {
            valid = false;
            break;
        }
        const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(rawAce);
        const auto* aceSidBytes = reinterpret_cast<const BYTE*>(&ace->SidStart);
        const BYTE subAuthorityCount = aceSidBytes[1];
        if (subAuthorityCount > SID_MAX_SUB_AUTHORITIES) {
            valid = false;
            break;
        }
        const size_t sidLength = sidHeaderSize +
            static_cast<size_t>(subAuthorityCount) * sizeof(DWORD);
        if (header->AceSize != aceSidOffset + sidLength) {
            valid = false;
            break;
        }
        PSID aceSid = const_cast<BYTE*>(aceSidBytes);
        if (ace->Mask != KEY_ALL_ACCESS || !IsValidSid(aceSid) ||
            static_cast<size_t>(GetLengthSid(aceSid)) != sidLength) {
            valid = false;
            break;
        }
        if (EqualSid(aceSid, systemBuffer)) {
            if (sawSystem) valid = false;
            sawSystem = true;
        } else if (EqualSid(aceSid, adminsBuffer)) {
            if (sawAdmins) valid = false;
            sawAdmins = true;
        } else {
            valid = false;
        }
    }

    valid = valid && sawSystem && sawAdmins;
    if (descriptor != nullptr) LocalFree(descriptor);
    if (!valid) {
        std::wcerr << L"Registry key DACL/owner does not match the exact protected policy.\n";
    }
    return valid;
}

bool ApplyProtectedRegistrySecurity(HKEY key) {
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!BuildProtectedSecurityDescriptor(descriptor)) return false;

    BOOL present = FALSE;
    BOOL defaulted = FALSE;
    PACL dacl = nullptr;
    const bool parsed = GetSecurityDescriptorDacl(
        descriptor, &present, &dacl, &defaulted) && present && !defaulted;

    BYTE adminsBuffer[SECURITY_MAX_SID_SIZE]{};
    DWORD adminsSize = sizeof(adminsBuffer);
    const bool adminsOk = CreateWellKnownSid(
        WinBuiltinAdministratorsSid, nullptr, adminsBuffer, &adminsSize);

    DWORD status = ERROR_INVALID_SECURITY_DESCR;
    if (parsed && adminsOk) {
        status = SetSecurityInfo(
            key, SE_REGISTRY_KEY,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION |
                PROTECTED_DACL_SECURITY_INFORMATION,
            adminsBuffer, nullptr, dacl, nullptr);
    }
    LocalFree(descriptor);
    if (status != ERROR_SUCCESS) {
        PrintError(L"Apply protected registry security", status);
        return false;
    }
    return VerifyProtectedRegistryKey(key);
}

bool IsWellFormedSidBuffer(const ByteBuffer& bytes) {
    constexpr size_t headerSize = offsetof(SID, SubAuthority);
    if (bytes.size() < headerSize || bytes.size() > SECURITY_MAX_SID_SIZE) return false;
    const BYTE subAuthorityCount = bytes[1];
    if (subAuthorityCount > SID_MAX_SUB_AUTHORITIES) return false;
    const size_t expectedSize = headerSize +
        static_cast<size_t>(subAuthorityCount) * sizeof(DWORD);
    return bytes.size() == expectedSize && IsValidSid(
        const_cast<BYTE*>(bytes.data())) == TRUE &&
        static_cast<size_t>(GetLengthSid(const_cast<BYTE*>(bytes.data()))) == bytes.size();
}

bool ReadOwnerRecord(HKEY key, ByteBuffer& ownerSid) {
    if (!VerifyProtectedRegistryKey(key)) return false;

    DWORD schema = 0;
    DWORD type = 0;
    DWORD size = sizeof(schema);
    if (RegQueryValueExW(key, kSchemaValue, nullptr, &type,
            reinterpret_cast<BYTE*>(&schema), &size) != ERROR_SUCCESS ||
        type != REG_DWORD || size != sizeof(schema) || schema != kSchemaVersion) {
        std::wcerr << L"Owner record schema is missing or invalid.\n";
        return false;
    }

    type = 0;
    size = 0;
    if (RegQueryValueExW(key, kOwnerSidValue, nullptr, &type, nullptr, &size) != ERROR_SUCCESS ||
        type != REG_BINARY || size < FIELD_OFFSET(SID, SubAuthority) ||
        size > SECURITY_MAX_SID_SIZE) {
        std::wcerr << L"Owner SID value is missing or has the wrong registry type/size.\n";
        return false;
    }

    ownerSid.resize(size);
    if (RegQueryValueExW(key, kOwnerSidValue, nullptr, &type, ownerSid.data(), &size) != ERROR_SUCCESS ||
        type != REG_BINARY || !IsWellFormedSidBuffer(ownerSid)) {
        ownerSid.clear();
        std::wcerr << L"Owner SID value is malformed.\n";
        return false;
    }
    return true;
}

bool WriteNewOwnerRecord(HKEY key, const ByteBuffer& ownerSid) {
    if (!IsValidSid(const_cast<BYTE*>(ownerSid.data())) ||
        ownerSid.size() != GetLengthSid(const_cast<BYTE*>(ownerSid.data()))) {
        return false;
    }

    DWORD type = 0;
    BYTE existing[1]{};
    DWORD size = sizeof(existing);
    const LONG existingOwner = RegQueryValueExW(
        key, kOwnerSidValue, nullptr, &type, existing, &size);
    DWORD schemaType = 0;
    DWORD schemaSize = sizeof(DWORD);
    DWORD schemaValue = 0;
    const LONG existingSchema = RegQueryValueExW(
        key, kSchemaValue, nullptr, &schemaType,
        reinterpret_cast<BYTE*>(&schemaValue), &schemaSize);
    if (existingOwner != ERROR_FILE_NOT_FOUND || existingSchema != ERROR_FILE_NOT_FOUND) {
        std::wcerr << L"An owner record already exists; replacement is not supported by this prototype.\n";
        return false;
    }

    const DWORD schema = kSchemaVersion;
    LONG status = RegSetValueExW(
        key, kOwnerSidValue, 0, REG_BINARY,
        ownerSid.data(), static_cast<DWORD>(ownerSid.size()));
    if (status == ERROR_SUCCESS) {
        status = RegSetValueExW(
            key, kSchemaValue, 0, REG_DWORD,
            reinterpret_cast<const BYTE*>(&schema), sizeof(schema));
    }
    if (status == ERROR_SUCCESS) status = RegFlushKey(key);
    if (status != ERROR_SUCCESS) {
        PrintError(L"Write owner record", static_cast<DWORD>(status));
        return false;
    }

    ByteBuffer readBack;
    return ReadOwnerRecord(key, readBack) &&
        EqualSid(readBack.data(), const_cast<BYTE*>(ownerSid.data()));
}

bool ProvisionCurrentSessionOwner(const std::wstring& confirmedSid) {
    ByteBuffer ownerSid;
    std::wstring actualSid;
    if (!GetCurrentInteractiveOwnerSid(ownerSid, actualSid)) return false;
    if (_wcsicmp(actualSid.c_str(), confirmedSid.c_str()) != 0) {
        std::wcerr << L"Confirmed SID does not match the current interactive token SID.\n";
        return false;
    }

    std::wstring expectedPhrase = L"PROVISION " + actualSid;
    std::wcerr << L"Device owner will be " << actualSid << L".\n"
               << L"Type exactly: " << expectedPhrase << L"\n> ";
    std::wstring response;
    if (!std::getline(std::wcin, response) || response != expectedPhrase) {
        std::wcerr << L"Provisioning confirmation did not match; no change made.\n";
        return false;
    }

    // Re-check after the interactive prompt so a logoff/user switch during
    // operator confirmation cannot silently change the selected session owner.
    ByteBuffer revalidatedSid;
    std::wstring revalidatedSidText;
    if (!GetCurrentInteractiveOwnerSid(revalidatedSid, revalidatedSidText) ||
        _wcsicmp(revalidatedSidText.c_str(), actualSid.c_str()) != 0 ||
        !EqualSid(revalidatedSid.data(), ownerSid.data())) {
        std::wcerr << L"Interactive session identity changed during confirmation; refusing provisioning.\n";
        return false;
    }

    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!BuildProtectedSecurityDescriptor(descriptor)) {
        PrintError(L"Build registry security descriptor");
        return false;
    }
    SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
    HKEY key = nullptr;
    DWORD disposition = 0;
    const LONG openStatus = RegCreateKeyExW(
        HKEY_LOCAL_MACHINE, kOwnerRegistryPath, 0, nullptr, REG_OPTION_NON_VOLATILE,
        KEY_QUERY_VALUE | KEY_SET_VALUE | READ_CONTROL | WRITE_DAC | WRITE_OWNER,
        &attributes, &key, &disposition);
    LocalFree(descriptor);
    if (openStatus != ERROR_SUCCESS) {
        PrintError(L"Create/open owner registry key", static_cast<DWORD>(openStatus));
        return false;
    }

    bool ok = false;
    if (disposition == REG_CREATED_NEW_KEY) {
        ByteBuffer commitSid;
        std::wstring commitSidText;
        const bool sessionStillMatches =
            GetCurrentInteractiveOwnerSid(commitSid, commitSidText) &&
            _wcsicmp(commitSidText.c_str(), actualSid.c_str()) == 0 &&
            EqualSid(commitSid.data(), ownerSid.data());
        ok = sessionStillMatches && ApplyProtectedRegistrySecurity(key) &&
            WriteNewOwnerRecord(key, ownerSid);
    } else {
        ok = VerifyProtectedRegistryKey(key);
        if (ok) {
            std::wcerr << L"Owner registry key already exists. This operation will not repair or replace it.\n";
            ok = false;
        }
    }
    RegCloseKey(key);

    if (ok) {
        std::wcout << L"Owner SID provisioned and read-back verified: " << actualSid << L"\n";
    }
    return ok;
}

bool VerifyProvisionedOwner() {
    HKEY key = nullptr;
    const LONG status = RegOpenKeyExW(
        HKEY_LOCAL_MACHINE, kOwnerRegistryPath, 0,
        KEY_QUERY_VALUE | READ_CONTROL, &key);
    if (status != ERROR_SUCCESS) {
        PrintError(L"Open owner registry key", static_cast<DWORD>(status));
        return false;
    }

    ByteBuffer ownerSid;
    const bool valid = ReadOwnerRecord(key, ownerSid);
    RegCloseKey(key);
    if (!valid) return false;

    std::wstring ownerText;
    if (!SidToString(ownerSid.data(), ownerText)) return false;
    std::wcout << L"Verified device owner SID: " << ownerText << L"\n";
    return true;
}

bool RunSelfTest() {
    GUID id{};
    if (CoCreateGuid(&id) != S_OK) {
        PrintError(L"Create self-test identifier");
        return false;
    }
    wchar_t guidText[40]{};
    if (StringFromGUID2(id, guidText, static_cast<int>(_countof(guidText))) == 0) return false;
    const std::wstring path = std::wstring(kOwnerRegistryPath) +
        L"\\PrototypeSelfTest-" + guidText;

    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!BuildProtectedSecurityDescriptor(descriptor)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
    HKEY key = nullptr;
    DWORD disposition = 0;
    const LONG createStatus = RegCreateKeyExW(
        HKEY_LOCAL_MACHINE, path.c_str(), 0, nullptr, REG_OPTION_NON_VOLATILE,
        KEY_QUERY_VALUE | KEY_SET_VALUE | READ_CONTROL | WRITE_DAC | WRITE_OWNER,
        &attributes, &key, &disposition);
    LocalFree(descriptor);
    if (createStatus != ERROR_SUCCESS || disposition != REG_CREATED_NEW_KEY) {
        PrintError(L"Create self-test registry key", static_cast<DWORD>(createStatus));
        if (key != nullptr) RegCloseKey(key);
        return false;
    }

    bool ok = ApplyProtectedRegistrySecurity(key);
    if (ok) {
        // An otherwise valid DACL with an extra broad principal must fail.
        PSECURITY_DESCRIPTOR broadened = nullptr;
        const bool built = ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(A;;KA;;;SY)(A;;KA;;;BA)(A;;KR;;;AU)",
            SDDL_REVISION_1, &broadened, nullptr) == TRUE;
        BOOL present = FALSE;
        BOOL defaulted = FALSE;
        PACL broadenedDacl = nullptr;
        const bool parsed = built && GetSecurityDescriptorDacl(
            broadened, &present, &broadenedDacl, &defaulted) &&
            present && !defaulted;
        DWORD status = ERROR_INVALID_SECURITY_DESCR;
        if (parsed) {
            status = SetSecurityInfo(
                key, SE_REGISTRY_KEY,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                nullptr, nullptr, broadenedDacl, nullptr);
        }
        if (broadened != nullptr) LocalFree(broadened);
        ok = status == ERROR_SUCCESS && !VerifyProtectedRegistryKey(key);
        ok = ok && ApplyProtectedRegistrySecurity(key);
    }

    PSID testSidValue = nullptr;
    if (ok) ok = ConvertStringSidToSidW(
        L"S-1-5-21-111111111-222222222-333333333-1001", &testSidValue) == TRUE;

    ByteBuffer testSid;
    if (ok) {
        const DWORD length = GetLengthSid(testSidValue);
        testSid.resize(length);
        ok = CopySid(length, testSid.data(), testSidValue) == TRUE;
    }
    if (testSidValue != nullptr) LocalFree(testSidValue);

    if (ok) ok = WriteNewOwnerRecord(key, testSid);

    // A REG_SZ substitution must be rejected even when its text resembles a SID.
    if (ok) {
        const wchar_t fakeSid[] = L"S-1-5-21-111111111-222222222-333333333-1001";
        const LONG tamper = RegSetValueExW(
            key, kOwnerSidValue, 0, REG_SZ,
            reinterpret_cast<const BYTE*>(fakeSid),
            static_cast<DWORD>(sizeof(fakeSid)));
        ByteBuffer rejected;
        ok = tamper == ERROR_SUCCESS && !ReadOwnerRecord(key, rejected);
    }
    if (ok) {
        // A malicious binary SID length/count pair must be rejected before
        // IsValidSid/GetLengthSid can inspect beyond the allocated buffer.
        BYTE malformedSid[12]{};
        malformedSid[0] = SID_REVISION;
        malformedSid[1] = SID_MAX_SUB_AUTHORITIES;
        const LONG tamper = RegSetValueExW(
            key, kOwnerSidValue, 0, REG_BINARY,
            malformedSid, sizeof(malformedSid));
        ByteBuffer rejected;
        ok = tamper == ERROR_SUCCESS && !ReadOwnerRecord(key, rejected);
    }

    RegCloseKey(key);
    const LONG deleteStatus = RegDeleteTreeW(HKEY_LOCAL_MACHINE, path.c_str());
    if (deleteStatus != ERROR_SUCCESS) {
        PrintError(L"Remove self-test registry key", static_cast<DWORD>(deleteStatus));
        ok = false;
    }

    if (ok) std::wcout << L"Owner SID registry self-test passed.\n";
    return ok;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && _wcsicmp(argv[1], L"--self-test") == 0) {
        return RunSelfTest() ? 0 : 1;
    }
    if (argc == 2 && _wcsicmp(argv[1], L"--verify") == 0) {
        return VerifyProvisionedOwner() ? 0 : 1;
    }
    if (argc == 4 &&
        _wcsicmp(argv[1], L"--provision-current-session-owner") == 0 &&
        _wcsicmp(argv[2], L"--confirm-sid") == 0) {
        return ProvisionCurrentSessionOwner(argv[3]) ? 0 : 1;
    }

    std::wcerr
        << L"Usage:\n"
        << L"  ycdesk-owner-sid-provisioner.exe --self-test\n"
        << L"  ycdesk-owner-sid-provisioner.exe --verify\n"
        << L"  ycdesk-owner-sid-provisioner.exe --provision-current-session-owner "
           L"--confirm-sid S-1-...\n";
    return 2;
}
