#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <winternl.h>
#include <sddl.h>
#include <aclapi.h>
#include <winioctl.h>
#include <iostream>
#include <string>
#include <vector>
#include <memory>
#include <cstring>
#include <cstddef>

#ifndef NT_SUCCESS
#define NT_SUCCESS(Status) (((NTSTATUS)(Status)) >= 0)
#endif
#ifndef FILE_OPEN_REPARSE_POINT
#define FILE_OPEN_REPARSE_POINT 0x00200000
#endif
#ifndef FILE_OPEN
#define FILE_OPEN 0x00000001
#endif
#ifndef FILE_CREATE
#define FILE_CREATE 0x00000002
#endif

namespace {
struct HandleCloser {
  void operator()(HANDLE handle) const noexcept {
    if (handle && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
  }
};
using UniqueHandle = std::unique_ptr<void, HandleCloser>;
struct LocalFreeDeleter {
  void operator()(void* value) const noexcept { if (value) LocalFree(value); }
};
using LocalMemory = std::unique_ptr<void, LocalFreeDeleter>;

using NtCreateFileFn = NTSTATUS (NTAPI*)(
    PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
    ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using NtSetInformationFileFn = NTSTATUS (NTAPI*)(
    HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);

struct NativeFileRenameInfo {
  BOOLEAN ReplaceIfExists;
  HANDLE RootDirectory;
  ULONG FileNameLength;
  WCHAR FileName[1];
};

std::wstring ErrorText(const wchar_t* operation) {
  return std::wstring(operation) + L" failed (Win32=" + std::to_wstring(GetLastError()) + L")";
}

bool GetCurrentUserSid(std::wstring& sidText) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) return false;
  UniqueHandle token(rawToken);
  DWORD required = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &required);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || required == 0) return false;
  std::vector<BYTE> buffer(required);
  if (!GetTokenInformation(token.get(), TokenUser, buffer.data(), required, &required)) return false;
  const auto* user = reinterpret_cast<const TOKEN_USER*>(buffer.data());
  LPWSTR rawSid = nullptr;
  if (!ConvertSidToStringSidW(user->User.Sid, &rawSid)) return false;
  LocalMemory sid(rawSid);
  sidText.assign(rawSid);
  return true;
}

bool IsSafeLeafName(const std::wstring& name) {
  return !name.empty() && name.size() <= 255 && name != L"." && name != L".." &&
      name.find_first_of(L"\\/:") == std::wstring::npos &&
      name.find(L"..") == std::wstring::npos;
}

bool VerifyProtectedAcl(HANDLE handle, const std::wstring& expectedOwnerSid,
                        const std::wstring& expectedUserSid) {
  PSID owner = nullptr;
  PACL dacl = nullptr;
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  const DWORD status = GetSecurityInfo(handle, SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, nullptr, &dacl, nullptr, &rawDescriptor);
  LocalMemory descriptor(rawDescriptor);
  if (status != ERROR_SUCCESS || !owner || !dacl || !rawDescriptor) {
    std::wcerr << L"GetSecurityInfo failed, status=" << status << L"\n";
    return false;
  }
  LPWSTR ownerText = nullptr;
  if (!ConvertSidToStringSidW(owner, &ownerText)) return false;
  LocalMemory ownerMemory(ownerText);
  if (expectedOwnerSid != ownerText) {
    std::wcerr << L"Unexpected owner SID: " << ownerText << L" expected " << expectedOwnerSid << L"\n";
    return false;
  }

  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(rawDescriptor, &control, &revision) ||
      revision != SECURITY_DESCRIPTOR_REVISION ||
      (control & SE_DACL_PRESENT) == 0 ||
      (control & SE_DACL_PROTECTED) == 0 ||
      (control & SE_DACL_DEFAULTED) != 0 || dacl->AceCount != 3) {
    std::wcerr << L"Unexpected DACL control/ACE count: control=" << control
               << L" revision=" << revision << L" ACEs=" << dacl->AceCount << L"\n";
    return false;
  }

  BYTE systemSid[SECURITY_MAX_SID_SIZE]{};
  DWORD systemSidSize = sizeof(systemSid);
  BYTE adminSid[SECURITY_MAX_SID_SIZE]{};
  DWORD adminSidSize = sizeof(adminSid);
  if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSid, &systemSidSize) ||
      !CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminSid, &adminSidSize)) return false;

  bool sawSystem = false;
  bool sawAdmins = false;
  bool sawUser = false;
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* rawAce = nullptr;
    if (!GetAce(dacl, i, &rawAce)) return false;
    const auto* header = static_cast<const ACE_HEADER*>(rawAce);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0) {
      std::wcerr << L"Unexpected ProgramData ACE type or inheritance flags\n";
      return false;
    }
    const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(rawAce);
    PSID aceSid = const_cast<DWORD*>(&ace->SidStart);
    if (!IsValidSid(aceSid) || ace->Mask != FILE_ALL_ACCESS) {
      std::wcerr << L"Unexpected ProgramData ACE mask or SID\n";
      return false;
    }
    if (EqualSid(aceSid, systemSid)) sawSystem = true;
    else if (EqualSid(aceSid, adminSid)) sawAdmins = true;
    else {
      LPWSTR aceSidText = nullptr;
      if (!ConvertSidToStringSidW(aceSid, &aceSidText)) return false;
      LocalMemory aceSidMemory(aceSidText);
      if (expectedUserSid == aceSidText) sawUser = true;
      else {
        std::wcerr << L"Unexpected ProgramData ACE SID: " << aceSidText << L"\n";
        return false;
      }
    }
  }
  return sawSystem && sawAdmins && sawUser;
}

bool IsRegularNonReparseFile(HANDLE file) {
  FILE_ATTRIBUTE_TAG_INFO tagInfo{};
  if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tagInfo, sizeof(tagInfo))) return false;
  if ((tagInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
      (tagInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return false;
  BY_HANDLE_FILE_INFORMATION info{};
  return GetFileInformationByHandle(file, &info) && info.nNumberOfLinks == 1;
}

NtCreateFileFn ResolveNtCreateFile() {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (!ntdll) return nullptr;
  FARPROC address = GetProcAddress(ntdll, "NtCreateFile");
  if (!address) return nullptr;
  NtCreateFileFn function = nullptr;
  static_assert(sizeof(function) == sizeof(address), "function pointer size mismatch");
  std::memcpy(&function, &address, sizeof(function));
  return function;
}

UniqueHandle OpenRelativeFile(HANDLE directory, const std::wstring& leaf,
                              ACCESS_MASK access, ULONG disposition,
                              PSECURITY_DESCRIPTOR securityDescriptor = nullptr) {
  if (!IsSafeLeafName(leaf)) return UniqueHandle(INVALID_HANDLE_VALUE);
  const auto ntCreateFile = ResolveNtCreateFile();
  if (!ntCreateFile) return UniqueHandle(INVALID_HANDLE_VALUE);

  UNICODE_STRING name{};
  name.Buffer = const_cast<PWSTR>(leaf.c_str());
  name.Length = static_cast<USHORT>(leaf.size() * sizeof(WCHAR));
  name.MaximumLength = name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = directory;
  attributes.ObjectName = &name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  attributes.SecurityDescriptor = securityDescriptor;

  IO_STATUS_BLOCK ioStatus{};
  HANDLE rawFile = INVALID_HANDLE_VALUE;
  const NTSTATUS status = ntCreateFile(&rawFile, access, &attributes, &ioStatus, nullptr,
      FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      disposition,
      FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
      nullptr, 0);
  if (!NT_SUCCESS(status) || !rawFile || rawFile == INVALID_HANDLE_VALUE) {
    std::wcerr << L"NtCreateFile failed, NTSTATUS=0x" << std::hex
               << static_cast<unsigned long>(status) << std::dec << L" leaf=" << leaf << L"\n";
    SetLastError(ERROR_ACCESS_DENIED);
    return UniqueHandle(INVALID_HANDLE_VALUE);
  }
  return UniqueHandle(rawFile);
}

UniqueHandle OpenRelativeDirectory(HANDLE directory, const std::wstring& leaf,
                                 ACCESS_MASK access, ULONG disposition) {
  if (!IsSafeLeafName(leaf)) return UniqueHandle(INVALID_HANDLE_VALUE);
  const auto ntCreateFile = ResolveNtCreateFile();
  if (!ntCreateFile) return UniqueHandle(INVALID_HANDLE_VALUE);

  UNICODE_STRING name{};
  name.Buffer = const_cast<PWSTR>(leaf.c_str());
  name.Length = static_cast<USHORT>(leaf.size() * sizeof(WCHAR));
  name.MaximumLength = name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = directory;
  attributes.ObjectName = &name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;

  IO_STATUS_BLOCK ioStatus{};
  HANDLE rawDirectory = INVALID_HANDLE_VALUE;
  const NTSTATUS status = ntCreateFile(&rawDirectory, access, &attributes, &ioStatus, nullptr,
      FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      disposition,
      FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
      nullptr, 0);
  if (!NT_SUCCESS(status) || !rawDirectory || rawDirectory == INVALID_HANDLE_VALUE) {
    std::wcerr << L"NtCreateFile(directory) failed, NTSTATUS=0x" << std::hex
               << static_cast<unsigned long>(status) << std::dec << L" leaf=" << leaf << L"\n";
    return UniqueHandle(INVALID_HANDLE_VALUE);
  }
  return UniqueHandle(rawDirectory);
}

struct MountPointReparseData {
  ULONG ReparseTag;
  USHORT ReparseDataLength;
  USHORT Reserved;
  USHORT SubstituteNameOffset;
  USHORT SubstituteNameLength;
  USHORT PrintNameOffset;
  USHORT PrintNameLength;
  WCHAR PathBuffer[1];
};

bool CreateDirectoryJunction(const std::wstring& junctionPath, const std::wstring& targetPath) {
  if (!CreateDirectoryW(junctionPath.c_str(), nullptr)) return false;
  UniqueHandle junction(CreateFileW(junctionPath.c_str(),
      GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!junction || junction.get() == INVALID_HANDLE_VALUE) {
    RemoveDirectoryW(junctionPath.c_str());
    return false;
  }

  const std::wstring substituteName = L"\\??\\" + targetPath;
  const std::wstring printName = targetPath;
  const size_t pathChars = substituteName.size() + 1 + printName.size() + 1;
  const size_t pathBytes = pathChars * sizeof(WCHAR);
  const size_t totalBytes = offsetof(MountPointReparseData, PathBuffer) + pathBytes;
  std::vector<BYTE> storage(totalBytes);
  auto* data = reinterpret_cast<MountPointReparseData*>(storage.data());
  std::memset(data, 0, storage.size());
  data->ReparseTag = IO_REPARSE_TAG_MOUNT_POINT;
  data->ReparseDataLength = static_cast<USHORT>(8 + pathBytes);
  data->SubstituteNameOffset = 0;
  data->SubstituteNameLength = static_cast<USHORT>(substituteName.size() * sizeof(WCHAR));
  data->PrintNameOffset = static_cast<USHORT>(data->SubstituteNameLength + sizeof(WCHAR));
  data->PrintNameLength = static_cast<USHORT>(printName.size() * sizeof(WCHAR));
  std::memcpy(data->PathBuffer, substituteName.c_str(), data->SubstituteNameLength);
  std::memcpy(reinterpret_cast<BYTE*>(data->PathBuffer) + data->PrintNameOffset,
      printName.c_str(), data->PrintNameLength);

  DWORD returned = 0;
  const bool created = DeviceIoControl(junction.get(), FSCTL_SET_REPARSE_POINT,
      data, static_cast<DWORD>(totalBytes), nullptr, 0, &returned, nullptr) != FALSE;
  if (!created) {
    junction.reset();
    RemoveDirectoryW(junctionPath.c_str());
  }
  return created;
}

bool RenameWithinDirectory(HANDLE file, HANDLE directory, const std::wstring& newLeaf, NTSTATUS* nativeStatus = nullptr) {
  if (!IsSafeLeafName(newLeaf)) return false;
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (!ntdll) return false;
  FARPROC address = GetProcAddress(ntdll, "NtSetInformationFile");
  if (!address) return false;
  NtSetInformationFileFn setInformation = nullptr;
  static_assert(sizeof(setInformation) == sizeof(address), "function pointer size mismatch");
  std::memcpy(&setInformation, &address, sizeof(setInformation));

  const ULONG nameBytes = static_cast<ULONG>(newLeaf.size() * sizeof(WCHAR));
  const size_t infoSize = offsetof(NativeFileRenameInfo, FileName) + nameBytes;
  std::vector<BYTE> storage(infoSize);
  auto* renameInfo = reinterpret_cast<NativeFileRenameInfo*>(storage.data());
  std::memset(renameInfo, 0, storage.size());
  renameInfo->ReplaceIfExists = TRUE;
  renameInfo->RootDirectory = directory;
  renameInfo->FileNameLength = nameBytes;
  std::memcpy(renameInfo->FileName, newLeaf.data(), nameBytes);

  IO_STATUS_BLOCK ioStatus{};
  constexpr FILE_INFORMATION_CLASS fileRenameInformation =
      static_cast<FILE_INFORMATION_CLASS>(10);
  const NTSTATUS status = setInformation(file, &ioStatus, renameInfo,
      static_cast<ULONG>(infoSize), fileRenameInformation);
  if (nativeStatus) *nativeStatus = status;
  if (!NT_SUCCESS(status)) {
    std::wcerr << L"NtSetInformationFile(FileRenameInformation) failed, NTSTATUS=0x"
               << std::hex << static_cast<unsigned long>(status) << std::dec << L"\n";
    return false;
  }
  return true;
}

bool WriteAll(HANDLE file, const char* bytes, DWORD length) {
  DWORD written = 0;
  return WriteFile(file, bytes, length, &written, nullptr) && written == length;
}

bool ReadAll(HANDLE file, char* bytes, DWORD length) {
  LARGE_INTEGER zero{};
  if (!SetFilePointerEx(file, zero, nullptr, FILE_BEGIN)) return false;
  DWORD read = 0;
  return ReadFile(file, bytes, length, &read, nullptr) && read == length;
}


int RunCrashChild(const std::wstring& directoryPath, const std::wstring& stage) {
  std::wstring userSid;
  if (!GetCurrentUserSid(userSid)) return 40;
  const std::wstring sddl = L"O:" + userSid + L"D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + userSid + L")";
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &rawDescriptor, nullptr)) return 41;
  LocalMemory descriptor(rawDescriptor);
  UniqueHandle directory(CreateFileW(directoryPath.c_str(),
      FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL |
          FILE_ADD_FILE | FILE_DELETE_CHILD | DELETE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!directory || directory.get() == INVALID_HANDLE_VALUE) return 42;
  FILE_ATTRIBUTE_TAG_INFO tag{};
  if (!GetFileInformationByHandleEx(directory.get(), FileAttributeTagInfo, &tag, sizeof(tag)) ||
      (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      !VerifyProtectedAcl(directory.get(), userSid, userSid)) return 43;
  const std::wstring tempLeaf = stage == L"before-rename" ? L"crash-before.tmp" : L"crash-after.tmp";
  const ACCESS_MASK access = GENERIC_READ | GENERIC_WRITE | DELETE |
      READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE;
  UniqueHandle temp = OpenRelativeFile(directory.get(), tempLeaf, access, FILE_CREATE, rawDescriptor);
  if (!temp || temp.get() == INVALID_HANDLE_VALUE ||
      !WriteAll(temp.get(), "NEW!", 4) || !FlushFileBuffers(temp.get()) ||
      !VerifyProtectedAcl(temp.get(), userSid, userSid) ||
      !IsRegularNonReparseFile(temp.get())) return 44;
  if (stage == L"before-rename") ExitProcess(90);
  if (stage != L"after-rename") return 45;
  NTSTATUS renameStatus = 0;
  if (!RenameWithinDirectory(temp.get(), directory.get(), L"crash-state.dat", &renameStatus))
    return static_cast<DWORD>(renameStatus);
  ExitProcess(91);
  return 46;
}

bool RunCrashChildProcess(const std::wstring& directoryPath, const std::wstring& stage,
                          DWORD expectedExitCode) {
  wchar_t executable[MAX_PATH]{};
  const DWORD length = GetModuleFileNameW(nullptr, executable, MAX_PATH);
  if (length == 0 || length >= MAX_PATH) return false;
  std::wstring command = L"\"" + std::wstring(executable, length) +
      L"\" --crash-child \"" + directoryPath + L"\" " + stage;
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE,
          CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) {
    std::wcerr << ErrorText(L"CreateProcessW(crash child)") << L"\n";
    return false;
  }
  UniqueHandle processHandle(process.hProcess);
  UniqueHandle threadHandle(process.hThread);
  const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
  DWORD exitCode = STILL_ACTIVE;
  const bool gotExit = wait == WAIT_OBJECT_0 &&
      GetExitCodeProcess(process.hProcess, &exitCode) != FALSE;
  if (!gotExit || exitCode != expectedExitCode) {
    std::wcerr << L"Crash child stage " << stage << L" unexpected exit code "
               << exitCode << L" (0x" << std::hex << exitCode << std::dec
               << L", wait=" << wait << L")\n";
    TerminateProcess(process.hProcess, 99);
    return false;
  }
  return true;
}

bool ReadRelativeState(HANDLE directory, const std::wstring& leaf,
                       const std::string& expected) {
  UniqueHandle file = OpenRelativeFile(directory, leaf,
      GENERIC_READ | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, FILE_OPEN);
  if (!file || file.get() == INVALID_HANDLE_VALUE || !IsRegularNonReparseFile(file.get())) return false;
  char value[4]{};
  return ReadAll(file.get(), value, sizeof(value)) && std::string(value, sizeof(value)) == expected;
}

int RunSelfTest() {
  std::wstring userSid;
  if (!GetCurrentUserSid(userSid)) {
    std::wcerr << L"Cannot resolve current user SID\n";
    return 10;
  }
  const std::wstring sddl = L"O:" + userSid + L"D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + userSid + L")";
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &rawDescriptor, nullptr)) {
    std::wcerr << ErrorText(L"ConvertStringSecurityDescriptorToSecurityDescriptorW") << L"\n";
    return 11;
  }
  LocalMemory descriptor(rawDescriptor);

  wchar_t tempPath[MAX_PATH]{};
  if (GetTempPathW(MAX_PATH, tempPath) == 0) return 12;
  std::wstring directoryPath = std::wstring(tempPath) + L"YCDesk-Handle-Prototype-" +
      std::to_wstring(GetCurrentProcessId());
  SECURITY_ATTRIBUTES attributes{};
  attributes.nLength = sizeof(attributes);
  attributes.lpSecurityDescriptor = rawDescriptor;
  attributes.bInheritHandle = FALSE;
  if (!CreateDirectoryW(directoryPath.c_str(), &attributes)) {
    std::wcerr << ErrorText(L"CreateDirectoryW") << L"\n";
    return 13;
  }

  int result = 0;
  {
    UniqueHandle directory(CreateFileW(directoryPath.c_str(),
        FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL |
            FILE_ADD_FILE | FILE_DELETE_CHILD | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!directory || directory.get() == INVALID_HANDLE_VALUE) result = 14;
    FILE_ATTRIBUTE_TAG_INFO directoryTag{};
    if (result == 0 && !GetFileInformationByHandleEx(directory.get(), FileAttributeTagInfo,
             &directoryTag, sizeof(directoryTag))) {
      std::wcerr << ErrorText(L"GetFileInformationByHandleEx(directory)") << L"\n";
      result = 15;
    }
    if (result == 0 && ((directoryTag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
        (directoryTag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)) {
      std::wcerr << L"Directory handle resolved to unexpected attributes: " << directoryTag.FileAttributes << L"\n";
      result = 15;
    }
    if (result == 0 && !VerifyProtectedAcl(directory.get(), userSid, userSid)) result = 15;

    // Negative fixture: even the expected principals and access masks must be
    // rejected when ACE inheritance flags are present on the protected DACL.
    if (result == 0) {
      const std::wstring inheritedPath = directoryPath + L"\\acl-inheritance-probe";
      const std::wstring inheritedSddl = L"O:" + userSid +
          L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + userSid + L")";
      PSECURITY_DESCRIPTOR inheritedRaw = nullptr;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
              inheritedSddl.c_str(), SDDL_REVISION_1, &inheritedRaw, nullptr)) {
        result = 32;
      } else {
        LocalMemory inheritedDescriptor(inheritedRaw);
        SECURITY_ATTRIBUTES inheritedAttributes{};
        inheritedAttributes.nLength = sizeof(inheritedAttributes);
        inheritedAttributes.lpSecurityDescriptor = inheritedRaw;
        if (!CreateDirectoryW(inheritedPath.c_str(), &inheritedAttributes)) {
          std::wcerr << ErrorText(L"CreateDirectoryW(inherited ACL fixture)") << L"\n";
          result = 32;
        } else {
          UniqueHandle inheritedDirectory(CreateFileW(inheritedPath.c_str(),
              FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL,
              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
          if (!inheritedDirectory || inheritedDirectory.get() == INVALID_HANDLE_VALUE ||
              VerifyProtectedAcl(inheritedDirectory.get(), userSid, userSid)) {
            std::wcerr << L"Protected ACL verifier accepted ACE inheritance flags\n";
            result = 33;
          } else {
            std::wcout << L"PASS: protected ACL verifier rejects ACE inheritance flags\n";
          }
          inheritedDirectory.reset();
          RemoveDirectoryW(inheritedPath.c_str());
        }
      }
    }

    const ACCESS_MASK fileAccess = GENERIC_READ | GENERIC_WRITE | DELETE |
        READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE;
    if (result == 0) {
      UniqueHandle initial = OpenRelativeFile(directory.get(), L"initial.tmp", fileAccess,
          FILE_CREATE, rawDescriptor);
      if (!initial || initial.get() == INVALID_HANDLE_VALUE) {
        std::wcerr << L"Initial relative file create failed, error=" << GetLastError() << L"\n";
        result = 16;
      } else if (!WriteAll(initial.get(), "OLD!", 4)) {
        std::wcerr << ErrorText(L"WriteAll(initial)") << L"\n";
        result = 16;
      } else if (!FlushFileBuffers(initial.get())) {
        std::wcerr << ErrorText(L"FlushFileBuffers(initial)") << L"\n";
        result = 16;
      } else if (!VerifyProtectedAcl(initial.get(), userSid, userSid)) {
        std::wcerr << L"Initial file ACL/owner validation failed\n";
        result = 16;
      } else if (!IsRegularNonReparseFile(initial.get())) {
        std::wcerr << L"Initial file type/link validation failed\n";
        result = 16;
      } else if (!RenameWithinDirectory(initial.get(), directory.get(), L"state.dat")) {
        std::wcerr << ErrorText(L"RenameWithinDirectory(initial)") << L"\n";
        result = 16;
      }
    }
    if (result == 0) {
      UniqueHandle replacement = OpenRelativeFile(directory.get(), L"replacement.tmp", fileAccess,
          FILE_CREATE, rawDescriptor);
      if (!replacement || replacement.get() == INVALID_HANDLE_VALUE ||
          !WriteAll(replacement.get(), "NEW!", 4) || !FlushFileBuffers(replacement.get()) ||
          !VerifyProtectedAcl(replacement.get(), userSid, userSid) ||
          !IsRegularNonReparseFile(replacement.get()) ||
          !RenameWithinDirectory(replacement.get(), directory.get(), L"state.dat")) result = 17;
      if (result == 0) {
        char content[4]{};
        if (!ReadAll(replacement.get(), content, sizeof(content)) ||
            std::string(content, sizeof(content)) != "NEW!") result = 18;
      }
    }
    if (result == 0) {
      const std::wstring targetPath = directoryPath + L"\\state.dat";
      const std::wstring hardLinkPath = directoryPath + L"\\state-hardlink.dat";
      if (!CreateHardLinkW(hardLinkPath.c_str(), targetPath.c_str(), nullptr)) {
        result = 19;
      } else {
        UniqueHandle hardLink = OpenRelativeFile(directory.get(), L"state-hardlink.dat",
            FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, FILE_OPEN);
        BY_HANDLE_FILE_INFORMATION linkInfo{};
        if (!hardLink || hardLink.get() == INVALID_HANDLE_VALUE ||
            !GetFileInformationByHandle(hardLink.get(), &linkInfo) ||
            linkInfo.nNumberOfLinks <= 1) result = 20;
        DeleteFileW(hardLinkPath.c_str());
      }
    }
    if (result == 0) {
      const std::wstring externalTarget = std::wstring(tempPath) + L"YCDesk-Handle-Prototype-External-" +
          std::to_wstring(GetCurrentProcessId()) + L".txt";
      const std::wstring linkPath = directoryPath + L"\\reparse-link.dat";
      UniqueHandle target(CreateFileW(externalTarget.c_str(), GENERIC_WRITE, 0, nullptr,
          CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
      if (!target || target.get() == INVALID_HANDLE_VALUE || !WriteAll(target.get(), "OUT!", 4)) {
        std::wcerr << L"Unable to prepare external reparse target\\n";
        result = 21;
      } else {
        target.reset();
        if (!CreateSymbolicLinkW(linkPath.c_str(), externalTarget.c_str(),
                SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)) {
          const DWORD error = GetLastError();
          if (error == ERROR_PRIVILEGE_NOT_HELD || error == ERROR_INVALID_PARAMETER) {
            std::wcout << L"SKIP: symlink creation unavailable in this Windows runner (error="
                       << error << L")\\n";
          } else {
            std::wcerr << L"CreateSymbolicLinkW failed: " << error << L"\\n";
            result = 22;
          }
        } else {
          UniqueHandle link = OpenRelativeFile(directory.get(), L"reparse-link.dat",
              FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, FILE_OPEN);
          FILE_ATTRIBUTE_TAG_INFO linkTag{};
          if (!link || link.get() == INVALID_HANDLE_VALUE ||
              !GetFileInformationByHandleEx(link.get(), FileAttributeTagInfo, &linkTag, sizeof(linkTag)) ||
              (linkTag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 ||
              IsRegularNonReparseFile(link.get())) {
            std::wcerr << L"Reparse point was not opened and rejected as expected\\n";
            result = 23;
          }
          link.reset();
          DeleteFileW(linkPath.c_str());
        }
      }
      DeleteFileW(externalTarget.c_str());
    }
    if (result == 0) {
      const std::wstring junctionTarget = std::wstring(tempPath) + L"YCDesk-Handle-Prototype-Junction-Target-" +
          std::to_wstring(GetCurrentProcessId());
      const std::wstring junctionPath = directoryPath + L"\\junction-probe";
      if (!CreateDirectoryW(junctionTarget.c_str(), nullptr)) {
        std::wcerr << ErrorText(L"CreateDirectoryW(junction target)") << L"\n";
        result = 34;
      } else if (!CreateDirectoryJunction(junctionPath, junctionTarget)) {
        std::wcerr << ErrorText(L"CreateDirectoryJunction") << L"\n";
        result = 35;
      } else {
        UniqueHandle junction = OpenRelativeDirectory(directory.get(), L"junction-probe",
            FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, FILE_OPEN);
        FILE_ATTRIBUTE_TAG_INFO junctionTag{};
        if (!junction || junction.get() == INVALID_HANDLE_VALUE ||
            !GetFileInformationByHandleEx(junction.get(), FileAttributeTagInfo,
                &junctionTag, sizeof(junctionTag)) ||
            (junctionTag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
            (junctionTag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 ||
            junctionTag.ReparseTag != IO_REPARSE_TAG_MOUNT_POINT) {
          std::wcerr << L"Handle-relative directory open did not expose the junction reparse point\n";
          result = 36;
        } else {
          std::wcout << L"PASS: handle-relative open exposes a directory junction without following its target\n";
        }
        junction.reset();
        RemoveDirectoryW(junctionPath.c_str());
        RemoveDirectoryW(junctionTarget.c_str());
      }
    }
    if (result == 0) {
      const std::wstring raceTarget = std::wstring(tempPath) + L"YCDesk-Handle-Prototype-Race-Target-" +
          std::to_wstring(GetCurrentProcessId()) + L".txt";
      const std::wstring raceLeafPath = directoryPath + L"\\race-open.dat";
      const std::wstring raceMovedPath = directoryPath + L"\\race-moved.dat";
      UniqueHandle target(CreateFileW(raceTarget.c_str(), GENERIC_READ | GENERIC_WRITE,
          FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, CREATE_ALWAYS,
          FILE_ATTRIBUTE_NORMAL, nullptr));
      if (!target || target.get() == INVALID_HANDLE_VALUE || !WriteAll(target.get(), "OUT!", 4) ||
          !FlushFileBuffers(target.get())) {
        std::wcerr << L"Unable to prepare concurrent-replacement target\n";
        result = 37;
      } else {
        const DWORD symlinkFlags = SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE;
        if (!CreateSymbolicLinkW(raceLeafPath.c_str(), raceTarget.c_str(), symlinkFlags)) {
          const DWORD error = GetLastError();
          if (error == ERROR_PRIVILEGE_NOT_HELD || error == ERROR_INVALID_PARAMETER) {
            std::wcout << L"SKIP: replacement-race symlink creation unavailable (error="
                       << error << L")\n";
          } else {
            std::wcerr << L"CreateSymbolicLinkW(replacement-race) failed: " << error << L"\n";
            result = 38;
          }
        } else {
          const ACCESS_MASK raceAccess = GENERIC_READ | GENERIC_WRITE | DELETE |
              READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE;
          UniqueHandle openedLink = OpenRelativeFile(directory.get(), L"race-open.dat",
              raceAccess, FILE_OPEN);
          if (!openedLink || openedLink.get() == INVALID_HANDLE_VALUE ||
              !MoveFileExW(raceLeafPath.c_str(), raceMovedPath.c_str(), MOVEFILE_REPLACE_EXISTING)) {
            std::wcerr << L"Unable to open/remove reparse entry for replacement race\n";
            result = 39;
          } else {
            UniqueHandle replacementFile = OpenRelativeFile(directory.get(), L"race-open.dat",
                raceAccess, FILE_CREATE, rawDescriptor);
            if (!replacementFile || replacementFile.get() == INVALID_HANDLE_VALUE ||
                !WriteAll(replacementFile.get(), "SAFE", 4) ||
                !FlushFileBuffers(replacementFile.get()) ||
                IsRegularNonReparseFile(openedLink.get())) {
              std::wcerr << L"Opened reparse handle was not rejected after pathname replacement\n";
              result = 40;
            }
            replacementFile.reset();
            openedLink.reset();
            DeleteFileW(raceMovedPath.c_str());

            if (result == 0) {
              UniqueHandle openedRegular = OpenRelativeFile(directory.get(), L"race-open.dat",
                  raceAccess, FILE_OPEN);
              if (!openedRegular || openedRegular.get() == INVALID_HANDLE_VALUE ||
                  !MoveFileExW(raceLeafPath.c_str(), raceMovedPath.c_str(), MOVEFILE_REPLACE_EXISTING) ||
                  !CreateSymbolicLinkW(raceLeafPath.c_str(), raceTarget.c_str(), symlinkFlags) ||
                  !IsRegularNonReparseFile(openedRegular.get()) ||
                  !WriteAll(openedRegular.get(), "SAFE", 4) ||
                  !FlushFileBuffers(openedRegular.get())) {
                std::wcerr << L"Validated regular-file handle changed identity after pathname replacement\n";
                result = 41;
              } else {
                char targetBytes[4]{};
                if (!ReadAll(target.get(), targetBytes, sizeof(targetBytes)) ||
                    std::string(targetBytes, sizeof(targetBytes)) != "OUT!") {
                  std::wcerr << L"Path replacement redirected a same-handle write to the external target\n";
                  result = 42;
                } else {
                  std::wcout << L"PASS: pathname replacement after open cannot redirect same-handle validation or writes\n";
                }
              }
              openedRegular.reset();
              DeleteFileW(raceMovedPath.c_str());
            }
          }
        }
      }
      target.reset();
      DeleteFileW(raceLeafPath.c_str());
      DeleteFileW(raceMovedPath.c_str());
      DeleteFileW(raceTarget.c_str());
    }
    if (result == 0) {
      const std::wstring movedDirectory = directoryPath + L".moved";
      const std::wstring movedProbe = movedDirectory + L"\\race-probe.dat";
      const std::wstring decoyProbe = directoryPath + L"\\race-probe.dat";
      if (!MoveFileExW(directoryPath.c_str(), movedDirectory.c_str(), MOVEFILE_WRITE_THROUGH)) {
        std::wcerr << ErrorText(L"MoveFileExW(trusted directory)") << L"\\n";
        result = 24;
      } else if (!CreateDirectoryW(directoryPath.c_str(), nullptr)) {
        std::wcerr << ErrorText(L"CreateDirectoryW(decoy)") << L"\\n";
        result = 25;
        MoveFileExW(movedDirectory.c_str(), directoryPath.c_str(), MOVEFILE_WRITE_THROUGH);
      } else {
        {
          UniqueHandle probe = OpenRelativeFile(directory.get(), L"race-probe.dat", fileAccess,
              FILE_CREATE, rawDescriptor);
          if (!probe || probe.get() == INVALID_HANDLE_VALUE ||
              !WriteAll(probe.get(), "SAFE", 4) || !FlushFileBuffers(probe.get())) {
            std::wcerr << L"Handle-relative open after directory path replacement failed\\n";
            result = 26;
          }
        }
        const DWORD movedAttributes = GetFileAttributesW(movedProbe.c_str());
        const DWORD decoyAttributes = GetFileAttributesW(decoyProbe.c_str());
        if (result == 0 && (movedAttributes == INVALID_FILE_ATTRIBUTES ||
            decoyAttributes != INVALID_FILE_ATTRIBUTES)) {
          std::wcerr << L"Handle-relative open followed the replaced path instead of the trusted directory handle\\n";
          result = 27;
        }
        DeleteFileW(movedProbe.c_str());
        RemoveDirectoryW(directoryPath.c_str());
        if (!MoveFileExW(movedDirectory.c_str(), directoryPath.c_str(), MOVEFILE_WRITE_THROUGH)) {
          std::wcerr << ErrorText(L"MoveFileExW(restore trusted directory)") << L"\\n";
          result = 28;
        }
      }
    }
    if (result == 0) {
      UniqueHandle initialCrashState = OpenRelativeFile(directory.get(), L"crash-initial.tmp",
          fileAccess, FILE_CREATE, rawDescriptor);
      if (!initialCrashState || initialCrashState.get() == INVALID_HANDLE_VALUE ||
          !WriteAll(initialCrashState.get(), "OLD!", 4) ||
          !FlushFileBuffers(initialCrashState.get()) ||
          !RenameWithinDirectory(initialCrashState.get(), directory.get(), L"crash-state.dat")) {
        std::wcerr << L"Unable to prepare crash-injection baseline\n";
        result = 29;
      } else {
        // Close the creator handle so the child test isolates directory-relative rename
        // authorization from destination-handle sharing behavior.
        initialCrashState.reset();
      }
      if (result == 0 && (!RunCrashChildProcess(directoryPath, L"before-rename", 90) ||
                 !ReadRelativeState(directory.get(), L"crash-state.dat", "OLD!"))) {
        std::wcerr << L"Pre-rename process termination did not preserve the old state\n";
        result = 30;
      } else if (result == 0 && (!RunCrashChildProcess(directoryPath, L"after-rename", 91) ||
                 !ReadRelativeState(directory.get(), L"crash-state.dat", "NEW!"))) {
        std::wcerr << L"Post-rename process termination did not preserve the new state\n";
        result = 31;
      } else if (result == 0) {
        std::wcout << L"PASS: abrupt child-process termination before/after atomic rename preserves old/new complete state\n";
      }
    }
  }

  DeleteFileW((directoryPath + L"\\state.dat").c_str());
  DeleteFileW((directoryPath + L"\\initial.tmp").c_str());
  DeleteFileW((directoryPath + L"\\replacement.tmp").c_str());
  DeleteFileW((directoryPath + L"\\crash-state.dat").c_str());
  DeleteFileW((directoryPath + L"\\crash-initial.tmp").c_str());
  DeleteFileW((directoryPath + L"\\crash-before.tmp").c_str());
  DeleteFileW((directoryPath + L"\\crash-after.tmp").c_str());
  RemoveDirectoryW(directoryPath.c_str());

  if (result != 0) {
    std::wcerr << L"ProgramData handle prototype self-test failed at stage " << result << L"\n";
    return result;
  }
  std::wcout << L"PASS: trusted directory handle, relative file open, same-handle validation/read, atomic replace, hard-link detection\n";
  return 0;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring(argv[1]) == L"--crash-child")
    return RunCrashChild(argv[2], argv[3]);
  return RunSelfTest();
}
