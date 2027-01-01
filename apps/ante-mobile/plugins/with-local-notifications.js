const { withEntitlementsPlist } = require("expo/config-plugins");

// Keep this before expo-notifications. Expo applies the mods in reverse order.
module.exports = function withLocalNotifications(config) {
  return withEntitlementsPlist(config, (config) => {
    delete config.modResults["aps-environment"];
    return config;
  });
};
