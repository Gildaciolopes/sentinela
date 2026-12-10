# Host device simulator. Host-only: the standard library, threads and the heap are fine here.
# Included from core/CMakeLists.txt when libmosquitto is available (sentinela-sim) and/or when the
# tests are on (the MQTT-free parts and their tests build without libmosquitto).

# Scenario parsing, signal generation and the headless runner have no MQTT dependency.
add_library(sentinela_sim_lib STATIC scenario.cpp runner.cpp headless.cpp)
target_include_directories(sentinela_sim_lib PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(sentinela_sim_lib PUBLIC sentinela_core)
target_compile_options(sentinela_sim_lib PRIVATE
  $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
)

if(TARGET sentinela_mosquitto)
  add_executable(sentinela-sim main.cpp mqtt_link.cpp)
  target_link_libraries(sentinela-sim PRIVATE sentinela_sim_lib sentinela_mosquitto Threads::Threads)
  target_compile_options(sentinela-sim PRIVATE
    $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
  )
endif()

if(SENTINELA_BUILD_TESTS)
  # Scenario parser, signals and headless scenario runs: no libmosquitto needed.
  add_executable(sentinela_sim_tests tests/scenario_test.cpp)
  target_compile_definitions(sentinela_sim_tests PRIVATE
    SENTINELA_SCENARIO_DIR="${CMAKE_CURRENT_SOURCE_DIR}/scenarios")
  target_compile_options(sentinela_sim_tests PRIVATE
    $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
  )
  target_link_libraries(sentinela_sim_tests PRIVATE sentinela_sim_lib GTest::gtest_main)
  gtest_discover_tests(sentinela_sim_tests)

  # The MQTT link (broker URL parsing) needs libmosquitto.
  if(TARGET sentinela_mosquitto)
    add_executable(sentinela_mqtt_tests tests/mqtt_link_test.cpp mqtt_link.cpp)
    target_compile_options(sentinela_mqtt_tests PRIVATE
      $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
    )
    target_link_libraries(sentinela_mqtt_tests PRIVATE
      sentinela_sim_lib sentinela_mosquitto Threads::Threads GTest::gtest_main)
    gtest_discover_tests(sentinela_mqtt_tests)
  endif()
endif()
