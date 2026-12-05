#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <sddl.h>
#include <aclapi.h>
#include <lm.h>
#include <wincrypt.h>
#include <iostream>
#include <string>
#include <vector>
#include <memory>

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

class RevertImpersonation final {
 public:
  ~RevertImpersonation() {
    // This executable is an isolated helper prototype: if the fallback revert
    // fails on an early-return path, terminate rather than continue execution
    // on a thread still impersonating an untrusted pipe client.
    if (active_ && !RevertToSelf()) ExitProcess(ERROR_CANNOT_IMPERSONATE);
  }
  void activate() noexcept { active_ = true; }
  bool revertNow() noexcept {
    if (!active_) return true;
    if (!RevertToSelf()) return false;
    active_ = false;
    return true;
  }
  RevertImpersonation() = default;
  RevertImpersonation(const RevertImpersonation&) = delete;
  RevertImpersonation& operator=(const RevertImpersonation&) = delete;
 private:
  bool active_ = false;
};

std::wstring Win32Error(const wchar_t* operation) {
  return std::wstring(operation) + L" failed (Win32=" + std::to_wstring(GetLastError()) + L")";
}

bool GetLogonSidString(HANDLE token, std::wstring& result) {
  DWORD required = 0;
  GetTokenInformation(token, TokenGroups, nullptr, 0, &required);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || required == 0) return false;
  std::vector<BYTE> buffer(required);
  if (!GetTokenInformation(token, TokenGroups, buffer.data(), required, &required)) return false;
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(buffer.data());
  bool foundLogonSid = false;
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    const auto& group = groups->Groups[i];
    if ((group.Attributes & SE_GROUP_LOGON_ID) != SE_GROUP_LOGON_ID) continue;
    if (!IsValidSid(group.Sid) || foundLogonSid) return false;
    LPWSTR sidText = nullptr;
    if (!ConvertSidToStringSidW(group.Sid, &sidText)) return false;
    LocalMemory sidMemory(sidText);
    result.assign(sidText);
    foundLogonSid = true;
  }
  return foundLogonSid;
}

bool GetCurrentLogonSid(std::wstring& result) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) return false;
  UniqueHandle token(rawToken);
  return GetLogonSidString(token.get(), result);
}

bool GetTokenUserSidString(HANDLE token, std::wstring& result) {
  DWORD required = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &required);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || required == 0) return false;
  std::vector<BYTE> buffer(required);
  if (!GetTokenInformation(token, TokenUser, buffer.data(), required, &required)) return false;
  const auto* user = reinterpret_cast<const TOKEN_USER*>(buffer.data());
  if (!IsValidSid(user->User.Sid)) return false;
  LPWSTR sidText = nullptr;
  if (!ConvertSidToStringSidW(user->User.Sid, &sidText)) return false;
  LocalMemory sidMemory(sidText);
  result.assign(sidText);
  return true;
}

bool GetTokenSessionId(HANDLE token, DWORD& sessionId) {
  DWORD returned = 0;
  return GetTokenInformation(token, TokenSessionId, &sessionId, sizeof(sessionId), &returned) != FALSE &&
      returned == sizeof(sessionId);
}

bool GetTokenAuthenticationId(HANDLE token, LUID& authenticationId) {
  TOKEN_STATISTICS statistics{};
  DWORD returned = 0;
  if (!GetTokenInformation(token, TokenStatistics, &statistics, sizeof(statistics), &returned) ||
      returned < sizeof(statistics)) return false;
  authenticationId = statistics.AuthenticationId;
  return true;
}

bool EqualLuid(const LUID& left, const LUID& right) {
  return left.LowPart == right.LowPart && left.HighPart == right.HighPart;
}


bool SidTextEquals(PSID sid, const std::wstring& expected) {
  LPWSTR sidText = nullptr;
  if (!ConvertSidToStringSidW(sid, &sidText)) return false;
  LocalMemory sidMemory(sidText);
  return expected == sidText;
}

bool VerifyPipeDacl(HANDLE pipe, const std::wstring& expectedLogonSid) {
  PACL dacl = nullptr;
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  const DWORD status = GetSecurityInfo(pipe, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                       nullptr, nullptr, &dacl, nullptr, &rawDescriptor);
  LocalMemory descriptor(rawDescriptor);
  if (status != ERROR_SUCCESS || !dacl || !rawDescriptor) return false;
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(rawDescriptor, &control, &revision) ||
      revision != SECURITY_DESCRIPTOR_REVISION ||
      (control & SE_DACL_PRESENT) == 0 ||
      (control & SE_DACL_PROTECTED) == 0 ||
      (control & SE_DACL_DEFAULTED) != 0 || dacl->AceCount != 2) return false;

  BYTE systemSidBuffer[SECURITY_MAX_SID_SIZE]{};
  DWORD systemSidSize = sizeof(systemSidBuffer);
  if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, systemSidBuffer, &systemSidSize)) return false;
  bool sawSystem = false;
  bool sawLogon = false;
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* rawAce = nullptr;
    if (!GetAce(dacl, i, &rawAce)) return false;
    const auto* header = static_cast<const ACE_HEADER*>(rawAce);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0) return false;
    const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(rawAce);
    PSID aceSid = const_cast<DWORD*>(&ace->SidStart);
    if (!IsValidSid(aceSid)) return false;
    DWORD mappedMask = ace->Mask;
    GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
    MapGenericMask(&mappedMask, &mapping);
    if (EqualSid(aceSid, systemSidBuffer)) {
      if (mappedMask != FILE_ALL_ACCESS) return false;
      sawSystem = true;
    } else if (SidTextEquals(aceSid, expectedLogonSid)) {
      if (mappedMask != (FILE_GENERIC_READ | FILE_GENERIC_WRITE)) return false;
      sawLogon = true;
    } else {
      return false;
    }
  }
  return sawSystem && sawLogon;
}

bool ReadExact(HANDLE pipe, char* data, DWORD size) {
  DWORD read = 0;
  return ReadFile(pipe, data, size, &read, nullptr) && read == size;
}
bool WriteExact(HANDLE pipe, const char* data, DWORD size) {
  DWORD written = 0;
  return WriteFile(pipe, data, size, &written, nullptr) && written == size;
}

int RunServer(const std::wstring& pipeName) {
  HANDLE rawServerToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawServerToken)) {
    std::wcerr << Win32Error(L"OpenProcessToken(server)") << L"\n";
    return 10;
  }
  UniqueHandle serverToken(rawServerToken);
  std::wstring expectedUserSid;
  std::wstring expectedLogonSid;
  DWORD expectedSessionId = 0;
  LUID expectedAuthenticationId{};
  if (!GetTokenUserSidString(serverToken.get(), expectedUserSid) ||
      !GetLogonSidString(serverToken.get(), expectedLogonSid) ||
      !GetTokenSessionId(serverToken.get(), expectedSessionId) ||
      !GetTokenAuthenticationId(serverToken.get(), expectedAuthenticationId)) {
    std::wcerr << L"Unable to resolve the complete server token identity\n";
    return 10;
  }
  const std::wstring sddl = L"D:P(A;;GA;;;SY)(A;;GRGW;;;" + expectedLogonSid + L")";
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &rawDescriptor, nullptr)) {
    std::wcerr << Win32Error(L"ConvertStringSecurityDescriptorToSecurityDescriptorW") << L"\n";
    return 11;
  }
  LocalMemory descriptor(rawDescriptor);
  SECURITY_ATTRIBUTES attributes{};
  attributes.nLength = sizeof(attributes);
  attributes.lpSecurityDescriptor = rawDescriptor;
  attributes.bInheritHandle = FALSE;

  UniqueHandle pipe(CreateNamedPipeW(pipeName.c_str(),
      PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      1, 4096, 4096, 0, &attributes));
  if (!pipe || pipe.get() == INVALID_HANDLE_VALUE) {
    std::wcerr << Win32Error(L"CreateNamedPipeW") << L"\n";
    return 12;
  }
  if (!SetHandleInformation(pipe.get(), HANDLE_FLAG_INHERIT, 0) ||
      !VerifyPipeDacl(pipe.get(), expectedLogonSid)) {
    std::wcerr << L"Pipe handle inheritance or creation-time DACL verification failed\n";
    return 13;
  }
  BOOL connected = ConnectNamedPipe(pipe.get(), nullptr);
  if (!connected && GetLastError() != ERROR_PIPE_CONNECTED) {
    std::wcerr << Win32Error(L"ConnectNamedPipe") << L"\n";
    return 14;
  }

  ULONG clientPid = 0;
  if (!GetNamedPipeClientProcessId(pipe.get(), &clientPid) || clientPid == 0) {
    std::wcerr << Win32Error(L"GetNamedPipeClientProcessId") << L"\n";
    return 15;
  }
  UniqueHandle clientProcess(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, clientPid));
  if (!clientProcess || GetProcessId(clientProcess.get()) != clientPid) {
    std::wcerr << L"Unable to bind the connected client PID to a live process handle\n";
    return 16;
  }
  // Open the process token before impersonation. The subsequent comparison is
  // against the pipe client's impersonation token, but token-handle acquisition
  // must not depend on the restricted impersonation context.
  HANDLE rawProcessToken = nullptr;
  if (!OpenProcessToken(clientProcess.get(), TOKEN_QUERY, &rawProcessToken)) {
    std::wcerr << Win32Error(L"OpenProcessToken(pipe client)") << L"\n";
    return 23;
  }
  UniqueHandle processToken(rawProcessToken);
  if (!ImpersonateNamedPipeClient(pipe.get())) {
    std::wcerr << Win32Error(L"ImpersonateNamedPipeClient") << L"\n";
    return 17;
  }
  RevertImpersonation revert;
  revert.activate();
  HANDLE rawThreadToken = nullptr;
  if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &rawThreadToken)) {
    std::wcerr << Win32Error(L"OpenThreadToken") << L"\n";
    return 18;
  }
  UniqueHandle threadToken(rawThreadToken);
  std::wstring clientUserSid;
  std::wstring clientLogonSid;
  DWORD clientSessionId = 0;
  LUID clientAuthenticationId{};
  if (!GetTokenUserSidString(threadToken.get(), clientUserSid) ||
      !GetLogonSidString(threadToken.get(), clientLogonSid) ||
      !GetTokenSessionId(threadToken.get(), clientSessionId) ||
      !GetTokenAuthenticationId(threadToken.get(), clientAuthenticationId) ||
      clientUserSid != expectedUserSid ||
      clientLogonSid != expectedLogonSid ||
      clientSessionId != expectedSessionId ||
      !EqualLuid(clientAuthenticationId, expectedAuthenticationId)) {
    std::wcerr << L"Connected client User SID, Logon SID, Session ID, or Authentication LUID did not match the expected identity\n";
    return 19;
  }

  // Bind the pipe's impersonated identity to the process token opened from
  // the process handle obtained from GetNamedPipeClientProcessId.
  std::wstring processUserSid;
  std::wstring processLogonSid;
  DWORD processSessionId = 0;
  LUID processAuthenticationId{};
  if (!GetTokenUserSidString(processToken.get(), processUserSid) ||
      !GetLogonSidString(processToken.get(), processLogonSid) ||
      !GetTokenSessionId(processToken.get(), processSessionId) ||
      !GetTokenAuthenticationId(processToken.get(), processAuthenticationId) ||
      processUserSid != clientUserSid || processLogonSid != clientLogonSid ||
      processSessionId != clientSessionId ||
      !EqualLuid(processAuthenticationId, clientAuthenticationId)) {
    std::wcerr << L"Pipe impersonation token did not match the connected process token\n";
    return 24;
  }

  // Do not continue protocol processing while impersonating the client.
  // Check the explicit revert result; the RAII destructor remains a fallback
  // for all early-return paths.
  if (!revert.revertNow()) {
    std::wcerr << Win32Error(L"RevertToSelf") << L"\n";
    return 22;
  }

  char request[4]{};
  if (!ReadExact(pipe.get(), request, sizeof(request)) || std::string(request, sizeof(request)) != "PING") {
    std::wcerr << L"Invalid or incomplete client frame\n";
    return 20;
  }
  if (!WriteExact(pipe.get(), "PONG", 4)) {
    std::wcerr << Win32Error(L"WriteFile") << L"\n";
    return 21;
  }
  FlushFileBuffers(pipe.get());
  DisconnectNamedPipe(pipe.get());
  std::wcout << L"PASS: creation-time protected DACL, local-only pipe, connected PID/process token, User SID, Logon SID, Session ID, and Authentication LUID verified\n";
  return 0;
}

int RunClient(const std::wstring& pipeName) {
  UniqueHandle pipe(INVALID_HANDLE_VALUE);
  for (int attempt = 0; attempt < 100; ++attempt) {
    if (WaitNamedPipeW(pipeName.c_str(), 100)) {
      pipe.reset(CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
          OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
      if (pipe && pipe.get() != INVALID_HANDLE_VALUE) break;
    }
    Sleep(100);
  }
  if (!pipe || pipe.get() == INVALID_HANDLE_VALUE) {
    std::wcerr << Win32Error(L"CreateFileW(named pipe)") << L"\n";
    return 30;
  }
  if (!WriteExact(pipe.get(), "PING", 4)) return 31;
  char response[4]{};
  if (!ReadExact(pipe.get(), response, sizeof(response)) || std::string(response, sizeof(response)) != "PONG") {
    std::wcerr << L"Invalid server response\n";
    return 32;
  }
  return 0;
}

bool SpawnChild(const std::wstring& executable, const std::wstring& mode,
                const std::wstring& pipeName, PROCESS_INFORMATION& process) {
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  std::wstring command = L"\"" + executable + L"\" " + mode + L" \"" + pipeName + L"\"";
  return CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE,
      CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process) != FALSE;
}


bool GetCurrentUserSidString(std::wstring& result) {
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
  LocalMemory sidMemory(rawSid);
  result.assign(rawSid);
  return true;
}

std::wstring GenerateProbePassword() {
  HCRYPTPROV provider = 0;
  if (!CryptAcquireContextW(&provider, nullptr, nullptr, PROV_RSA_FULL, CRYPT_VERIFYCONTEXT))
    return {};
  BYTE random[28]{};
  const BOOL generated = CryptGenRandom(provider, sizeof(random), random);
  CryptReleaseContext(provider, 0);
  if (!generated) return {};
  const wchar_t alphabet[] = L"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  std::wstring password = L"Aa7!";
  for (BYTE value : random) password.push_back(alphabet[value % (sizeof(alphabet) / sizeof(alphabet[0]) - 1)]);
  return password;
}

bool CreateProbeLocalUser(const std::wstring& userName, const std::wstring& password) {
  USER_INFO_1 user{};
  user.usri1_name = const_cast<LPWSTR>(userName.c_str());
  user.usri1_password = const_cast<LPWSTR>(password.c_str());
  user.usri1_priv = USER_PRIV_USER;
  user.usri1_flags = UF_SCRIPT | UF_NORMAL_ACCOUNT | UF_DONT_EXPIRE_PASSWD;
  DWORD parameterError = 0;
  const NET_API_STATUS status = NetUserAdd(nullptr, 1, reinterpret_cast<LPBYTE>(&user), &parameterError);
  if (status != NERR_Success) {
    std::wcerr << L"NetUserAdd failed, status=" << status
               << L", parameter=" << parameterError << L"\n";
    return false;
  }
  return true;
}

bool RunDeniedClientAsUser(const std::wstring& executable, const std::wstring& userName,
                           const std::wstring& password, const std::wstring& pipeName,
                           const std::wstring& expectedUserSid, const std::wstring& expectedLogonSid) {
  std::wstring command = L"\"" + executable + L"\" --denied-client \"" + pipeName +
      L"\" \"" + expectedUserSid + L"\" \"" + expectedLogonSid + L"\"";
  HANDLE rawToken = nullptr;
  if (!LogonUserW(userName.c_str(), L".", password.c_str(), LOGON32_LOGON_INTERACTIVE,
          LOGON32_PROVIDER_DEFAULT, &rawToken)) {
    std::wcerr << Win32Error(L"LogonUserW(probe user)") << L"\n";
    return false;
  }
  UniqueHandle token(rawToken);
  HANDLE rawCurrentToken = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &rawCurrentToken)) {
    UniqueHandle currentToken(rawCurrentToken);
    for (const wchar_t* privilege : {SE_INCREASE_QUOTA_NAME, SE_ASSIGNPRIMARYTOKEN_NAME, SE_IMPERSONATE_NAME}) {
      TOKEN_PRIVILEGES privileges{};
      privileges.PrivilegeCount = 1;
      if (LookupPrivilegeValueW(nullptr, privilege, &privileges.Privileges[0].Luid)) {
        privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        AdjustTokenPrivileges(currentToken.get(), FALSE, &privileges, sizeof(privileges), nullptr, nullptr);
      }
    }
  }
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  // CreateProcessAsUserW requires privileges commonly absent from hosted CI
  // runners. CreateProcessWithTokenW uses the caller's SeImpersonatePrivilege;
  // enable it above and fail closed if the runner does not grant it.
  if (!CreateProcessWithTokenW(token.get(), 0, executable.c_str(), command.data(),
          CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) {
    std::wcerr << Win32Error(L"CreateProcessWithTokenW(probe user)") << L"\n";
    return false;
  }
  UniqueHandle processHandle(process.hProcess);
  UniqueHandle threadHandle(process.hThread);
  const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
  DWORD exitCode = STILL_ACTIVE;
  const bool exited = wait == WAIT_OBJECT_0 &&
      GetExitCodeProcess(process.hProcess, &exitCode) != FALSE;
  if (!exited || exitCode != 0) {
    std::wcerr << L"Cross-user pipe denial probe failed, exit=" << exitCode
               << L", wait=" << wait << L"\n";
    TerminateProcess(process.hProcess, 99);
    return false;
  }
  return true;
}

bool RunCrossUserDenialTest(const std::wstring& executable) {
  const std::wstring suffix = std::to_wstring(GetCurrentProcessId());
  const std::wstring userName = L"YCDeskPipeProbe" + suffix;
  const std::wstring password = GenerateProbePassword();
  std::wstring expectedUserSid;
  std::wstring expectedLogonSid;
  if (password.empty() || !GetCurrentUserSidString(expectedUserSid) ||
      !GetCurrentLogonSid(expectedLogonSid) || !CreateProbeLocalUser(userName, password)) return false;
  std::wcout << L"Pipe server identity: user=" << expectedUserSid
             << L", logon=" << expectedLogonSid << L"\n";

  const std::wstring pipeName = L"\\\\.\\pipe\\YCDesk.NativeBoundary.CrossUser." + suffix;
  PROCESS_INFORMATION server{};
  bool passed = false;
  if (!SpawnChild(executable, L"--server", pipeName, server)) {
    std::wcerr << Win32Error(L"CreateProcessW(cross-user server)") << L"\n";
  } else {
    bool pipeReady = false;
    for (int attempt = 0; attempt < 100; ++attempt) {
      if (WaitNamedPipeW(pipeName.c_str(), 100)) {
        pipeReady = true;
        break;
      }
      const DWORD error = GetLastError();
      if (error != ERROR_FILE_NOT_FOUND && error != ERROR_SEM_TIMEOUT) break;
      Sleep(50);
    }
    if (pipeReady) {
      passed = RunDeniedClientAsUser(executable, userName, password, pipeName,
          expectedUserSid, expectedLogonSid);
    } else {
      std::wcerr << Win32Error(L"WaitNamedPipeW(cross-user probe)") << L"\n";
    }
    TerminateProcess(server.hProcess, 98);
    WaitForSingleObject(server.hProcess, 5000);
    CloseHandle(server.hThread);
    CloseHandle(server.hProcess);
  }

  const NET_API_STATUS deleteStatus = NetUserDel(nullptr, userName.c_str());
  if (deleteStatus != NERR_Success)
    std::wcerr << L"NetUserDel cleanup failed, status=" << deleteStatus << L"\n";
  if (passed) std::wcout << L"PASS: a different local account is denied by the creation-time pipe DACL\n";
  return passed && deleteStatus == NERR_Success;
}

int RunDeniedClient(const std::wstring& pipeName, const std::wstring& expectedUserSid,
                    const std::wstring& expectedLogonSid) {
  std::wstring actualUserSid;
  std::wstring actualLogonSid;
  if (!GetCurrentUserSidString(actualUserSid) || !GetCurrentLogonSid(actualLogonSid)) return 53;
  std::wcout << L"Cross-user probe identity: user=" << actualUserSid
             << L", logon=" << actualLogonSid << L"\n";
  if (actualUserSid == expectedUserSid) return 54;
  if (actualLogonSid == expectedLogonSid) return 55;
  if (!WaitNamedPipeW(pipeName.c_str(), 5000)) {
    std::wcerr << Win32Error(L"WaitNamedPipeW(denied client)") << L"\n";
    return 50;
  }
  HANDLE pipe = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
      OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
  if (pipe != INVALID_HANDLE_VALUE) {
    CloseHandle(pipe);
    std::wcerr << L"Unexpectedly connected to a pipe owned by another logon SID; expected logon="
               << expectedLogonSid << L", actual logon=" << actualLogonSid << L"\n";
    return 51;
  }
  const DWORD error = GetLastError();
  if (error != ERROR_ACCESS_DENIED) {
    std::wcerr << L"Cross-user pipe open failed for an unexpected reason: " << error << L"\n";
    return 52;
  }
  return 0;
}

int RunSelfTest() {
  std::vector<wchar_t> path(32768);
  const DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
  if (length == 0 || length >= path.size()) return 40;
  const std::wstring executable(path.data(), length);
  const std::wstring pipeName = L"\\\\.\\pipe\\YCDesk.NativeBoundary.Prototype." +
      std::to_wstring(GetCurrentProcessId());
  PROCESS_INFORMATION server{};
  if (!SpawnChild(executable, L"--server", pipeName, server)) {
    std::wcerr << Win32Error(L"CreateProcessW(server)") << L"\n";
    return 41;
  }
  PROCESS_INFORMATION client{};
  if (!SpawnChild(executable, L"--client", pipeName, client)) {
    TerminateProcess(server.hProcess, 42);
    CloseHandle(server.hThread);
    CloseHandle(server.hProcess);
    std::wcerr << Win32Error(L"CreateProcessW(client)") << L"\n";
    return 42;
  }
  const DWORD clientWait = WaitForSingleObject(client.hProcess, 15000);
  DWORD clientExit = 0;
  if (clientWait == WAIT_OBJECT_0) GetExitCodeProcess(client.hProcess, &clientExit);
  else TerminateProcess(client.hProcess, 43);
  CloseHandle(client.hThread);
  CloseHandle(client.hProcess);
  const DWORD serverWait = WaitForSingleObject(server.hProcess, 15000);
  DWORD serverExit = 0;
  if (serverWait == WAIT_OBJECT_0) GetExitCodeProcess(server.hProcess, &serverExit);
  else TerminateProcess(server.hProcess, 44);
  CloseHandle(server.hThread);
  CloseHandle(server.hProcess);
  if (clientWait != WAIT_OBJECT_0 || serverWait != WAIT_OBJECT_0 || clientExit != 0 || serverExit != 0) {
    std::wcerr << L"Self-test failed: client=" << clientExit << L", server=" << serverExit << L"\n";
    return 45;
  }
  if (!RunCrossUserDenialTest(executable)) return 46;
  std::wcout << L"PASS: native named-pipe security prototype self-test\n";
  return 0;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return RunSelfTest();
  if (argc == 3 && std::wstring(argv[1]) == L"--server") return RunServer(argv[2]);
  if (argc == 3 && std::wstring(argv[1]) == L"--client") return RunClient(argv[2]);
  if (argc == 5 && std::wstring(argv[1]) == L"--denied-client")
    return RunDeniedClient(argv[2], argv[3], argv[4]);
  std::wcerr << L"Usage: ycdesk-pipe-prototype.exe --self-test | --server <pipe> | --client <pipe>\n";
  return 2;
}
