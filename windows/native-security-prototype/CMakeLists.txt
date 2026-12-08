cmake_minimum_required(VERSION 3.20)
project(ycdesk_native_pipe_prototype LANGUAGES CXX)
if(NOT WIN32)
  message(FATAL_ERROR "This prototype is Windows-only")
endif()
add_executable(ycdesk-pipe-prototype pipe_acl_prototype.cpp)
target_compile_features(ycdesk-pipe-prototype PRIVATE cxx_std_17)
target_compile_definitions(ycdesk-pipe-prototype PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-pipe-prototype PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-pipe-prototype PRIVATE advapi32 netapi32)

add_executable(ycdesk-programdata-prototype programdata_handle_prototype.cpp)
target_compile_features(ycdesk-programdata-prototype PRIVATE cxx_std_17)
target_compile_definitions(ycdesk-programdata-prototype PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-programdata-prototype PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-programdata-prototype PRIVATE advapi32)

add_executable(ycdesk-owner-sid-provisioner owner_sid_provisioner.cpp)
target_compile_features(ycdesk-owner-sid-provisioner PRIVATE cxx_std_17)
target_compile_definitions(ycdesk-owner-sid-provisioner PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-owner-sid-provisioner PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-owner-sid-provisioner PRIVATE advapi32 wtsapi32 ole32)

add_executable(ycdesk-wts-token-prototype wts_token_prototype.cpp)
target_compile_features(ycdesk-wts-token-prototype PRIVATE cxx_std_17)
target_compile_definitions(ycdesk-wts-token-prototype PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-wts-token-prototype PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-wts-token-prototype PRIVATE advapi32 wtsapi32)

# The signer certificate SHA-256 thumbprint is a compile-time trust anchor. Empty by default:
# the launcher builds and self-tests, but refuses to launch any executable.
set(YC_DESK_EXPECTED_SIGNER_SHA256 "" CACHE STRING "Exact 64-hex SHA-256 thumbprint of the Authenticode signing certificate")

add_executable(ycdesk-token-bound-launcher token_bound_launcher.cpp)
target_compile_features(ycdesk-token-bound-launcher PRIVATE cxx_std_17)
if(NOT YC_DESK_EXPECTED_SIGNER_SHA256 STREQUAL "" AND
   NOT YC_DESK_EXPECTED_SIGNER_SHA256 MATCHES "^[0-9A-Fa-f]{64}$")
  message(FATAL_ERROR "YC_DESK_EXPECTED_SIGNER_SHA256 must be empty or exactly 64 hexadecimal characters")
endif()
configure_file(signer_config.h.in "${CMAKE_CURRENT_BINARY_DIR}/signer_config.h" @ONLY)
target_include_directories(ycdesk-token-bound-launcher PRIVATE "${CMAKE_CURRENT_BINARY_DIR}")
target_compile_definitions(ycdesk-token-bound-launcher PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-token-bound-launcher PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-token-bound-launcher PRIVATE advapi32 wtsapi32 userenv wintrust crypt32 shell32 ole32)


# Test-only SCM host for disposable Windows VM acceptance. Never package it.
add_executable(ycdesk-vm-acceptance-service vm_acceptance_service_host.cpp)
target_compile_features(ycdesk-vm-acceptance-service PRIVATE cxx_std_17)
target_compile_definitions(ycdesk-vm-acceptance-service PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ycdesk-vm-acceptance-service PRIVATE /W4 /WX /permissive-)
target_link_libraries(ycdesk-vm-acceptance-service PRIVATE advapi32 shell32 ole32)
