cmake_minimum_required(VERSION 3.20)
project(sentinela_core VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  set(_sentinela_top_level ON)
else()
  set(_sentinela_top_level OFF)
endif()

option(SENTINELA_BUILD_TESTS "Build the GoogleTest suite" ${_sentinela_top_level})
option(SENTINELA_BUILD_SIM "Build the host device simulator (needs libmosquitto)" OFF)

# The portable core: no I/O, threads, platform headers, heap or exceptions.
add_library(sentinela_core STATIC
  src/crc16.cpp
  src/frame.cpp
  src/parser.cpp
  src/messages.cpp
  src/temperature_alarm.cpp
  src/probe_health.cpp
  src/door_alarm.cpp
  src/power_alarm.cpp
  src/outbox.cpp
  src/device.cpp
  src/format.cpp
  src/c_api.cpp
)
target_include_directories(sentinela_core PUBLIC include)
target_compile_features(sentinela_core PUBLIC cxx_std_17)
target_compile_options(sentinela_core PRIVATE
  $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Wconversion -Wsign-conversion -Werror -fno-exceptions -fno-rtti>
)

if(SENTINELA_BUILD_TESTS)
  include(FetchContent)
  FetchContent_Declare(googletest
    URL https://github.com/google/googletest/archive/refs/tags/v1.17.0.tar.gz
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
  )
  set(gtest_force_shared_crt ON CACHE BOOL "" FORCE)
  set(INSTALL_GTEST OFF CACHE BOOL "" FORCE)
  FetchContent_MakeAvailable(googletest)

  enable_testing()
  add_executable(sentinela_core_tests
    tests/crc_frame_test.cpp
    tests/vectors_test.cpp
    tests/parser_test.cpp
    tests/temperature_alarm_test.cpp
    tests/probe_health_test.cpp
    tests/door_alarm_test.cpp
    tests/power_alarm_test.cpp
    tests/outbox_test.cpp
    tests/device_test.cpp
    tests/format_test.cpp
    tests/fault_link_test.cpp
    tests/c_api_test.cpp
  )
  target_include_directories(sentinela_core_tests PRIVATE tests)
  target_compile_definitions(sentinela_core_tests PRIVATE
    SENTINELA_VECTORS_PATH="${CMAKE_CURRENT_SOURCE_DIR}/tests/vectors/frames.txt")
  target_compile_options(sentinela_core_tests PRIVATE
    $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
  )
  target_link_libraries(sentinela_core_tests PRIVATE sentinela_core GTest::gtest_main)
  include(GoogleTest)
  gtest_discover_tests(sentinela_core_tests)

  add_executable(sentinela_c_api_c_test tests/c_api_c_test.c)
  target_link_libraries(sentinela_c_api_c_test PRIVATE sentinela_core)
  set_target_properties(sentinela_c_api_c_test PROPERTIES C_STANDARD 99 C_STANDARD_REQUIRED ON C_EXTENSIONS OFF)
  target_compile_options(sentinela_c_api_c_test PRIVATE
    $<$<C_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
  )
  add_test(NAME sentinela_c_api_c_test COMMAND sentinela_c_api_c_test)
endif()

# The simulator (core/sim, built by a later task) hooks in here.
if(SENTINELA_BUILD_SIM AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/sim/CMakeLists.txt")
  add_subdirectory(sim)
endif()
