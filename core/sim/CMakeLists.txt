# Host device simulator. Host-only: the standard library, threads and the heap are fine here.
# Included from core/CMakeLists.txt when libmosquitto is available (see SENTINELA_BUILD_SIM).

# Scenario parsing and the headless runner have no MQTT dependency.
add_library(sentinela_sim_lib STATIC scenario.cpp runner.cpp headless.cpp)
target_include_directories(sentinela_sim_lib PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(sentinela_sim_lib PUBLIC sentinela_core)
target_compile_options(sentinela_sim_lib PRIVATE
  $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
)

add_executable(sentinela-sim main.cpp mqtt_link.cpp)
target_link_libraries(sentinela-sim PRIVATE sentinela_sim_lib sentinela_mosquitto Threads::Threads)
target_compile_options(sentinela-sim PRIVATE
  $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
)

if(SENTINELA_BUILD_TESTS)
  add_executable(sentinela_sim_tests tests/scenario_test.cpp mqtt_link.cpp)
  target_compile_definitions(sentinela_sim_tests PRIVATE
    SENTINELA_SCENARIO_DIR="${CMAKE_CURRENT_SOURCE_DIR}/scenarios")
  target_compile_options(sentinela_sim_tests PRIVATE
    $<$<CXX_COMPILER_ID:GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic -Werror>
  )
  target_link_libraries(sentinela_sim_tests PRIVATE
    sentinela_sim_lib sentinela_mosquitto Threads::Threads GTest::gtest_main)
  gtest_discover_tests(sentinela_sim_tests)
endif()
