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
# AUTO builds the simulator when libmosquitto is found, ON requires it, OFF skips it.
set(SENTINELA_BUILD_SIM AUTO CACHE STRING "Build the host device simulator: AUTO, ON or OFF")
set_property(CACHE SENTINELA_BUILD_SIM PROPERTY STRINGS AUTO ON OFF)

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
    tests/config_test.cpp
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

# The host simulator (core/sim) needs libmosquitto; it is not part of the portable core.
if(SENTINELA_BUILD_SIM)
  set(_sentinela_mosquitto_found OFF)
  find_package(PkgConfig QUIET)
  if(PkgConfig_FOUND)
    pkg_check_modules(SENTINELA_MOSQ QUIET IMPORTED_TARGET libmosquitto)
  endif()
  if(SENTINELA_MOSQ_FOUND)
    add_library(sentinela_mosquitto INTERFACE)
    target_link_libraries(sentinela_mosquitto INTERFACE PkgConfig::SENTINELA_MOSQ)
    set(_sentinela_mosquitto_found ON)
  else()
    find_path(SENTINELA_MOSQ_INCLUDE_DIR mosquitto.h)
    find_library(SENTINELA_MOSQ_LIBRARY NAMES mosquitto libmosquitto)
    if(SENTINELA_MOSQ_INCLUDE_DIR AND SENTINELA_MOSQ_LIBRARY)
      add_library(sentinela_mosquitto INTERFACE)
      target_include_directories(sentinela_mosquitto INTERFACE ${SENTINELA_MOSQ_INCLUDE_DIR})
      target_link_libraries(sentinela_mosquitto INTERFACE ${SENTINELA_MOSQ_LIBRARY})
      set(_sentinela_mosquitto_found ON)
    endif()
  endif()

  if(_sentinela_mosquitto_found)
    # mosquitto >= 2.1 headers include <cjson/cJSON.h> without exporting its include path
    # (Homebrew); add it when cJSON is installed separately.
    find_path(SENTINELA_CJSON_INCLUDE_DIR cjson/cJSON.h PATHS /opt/homebrew/include /usr/local/include)
    if(SENTINELA_CJSON_INCLUDE_DIR)
      target_include_directories(sentinela_mosquitto SYSTEM INTERFACE ${SENTINELA_CJSON_INCLUDE_DIR})
    endif()
    message(STATUS "libmosquitto found: building the simulator (sentinela-sim)")
    find_package(Threads REQUIRED)
    add_subdirectory(sim)
  elseif(SENTINELA_BUILD_SIM STREQUAL "AUTO")
    message(STATUS "libmosquitto not found: skipping the simulator (install libmosquitto-dev, or libmosquitto with brew)")
  else()
    message(FATAL_ERROR "SENTINELA_BUILD_SIM=ON but libmosquitto was not found")
  endif()
else()
  message(STATUS "Simulator disabled (SENTINELA_BUILD_SIM=OFF)")
endif()
