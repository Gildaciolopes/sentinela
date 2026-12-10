// The MQTT link of the simulator (needs libmosquitto; the scenario tests do not).
#include <gtest/gtest.h>

#include <string>

#include "mqtt_link.hpp"

using namespace sentinela::sim;

TEST(BrokerUrl, Parses) {
  BrokerAddress a;
  std::string err;
  ASSERT_TRUE(parse_broker_url("mqtt://mosquitto:1884", a, err));
  EXPECT_EQ(a.host, "mosquitto");
  EXPECT_EQ(a.port, 1884);
  ASSERT_TRUE(parse_broker_url("mqtt://broker.local", a, err));
  EXPECT_EQ(a.port, 1883);
  ASSERT_TRUE(parse_broker_url("localhost:1999", a, err));
  EXPECT_EQ(a.host, "localhost");
  EXPECT_FALSE(parse_broker_url("http://x:1", a, err));
  EXPECT_FALSE(parse_broker_url("mqtt://x:99999", a, err));
  EXPECT_FALSE(parse_broker_url("mqtt://:1883", a, err));
}
