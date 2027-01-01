// SDK 57's package entry point loads DevicePushTokenAutoRegistration.fx.
// Keep local-only imports here and recheck these internal paths on SDK upgrades.
export { AndroidImportance } from "expo-notifications/build/NotificationChannelManager.types";
export { IosAuthorizationStatus } from "expo-notifications/build/NotificationPermissions.types";
export {
  getPermissionsAsync,
  requestPermissionsAsync,
} from "expo-notifications/build/NotificationPermissions";
export {
  clearLastNotificationResponseAsync,
  DEFAULT_ACTION_IDENTIFIER,
} from "expo-notifications/build/NotificationsEmitter";
export { setNotificationHandler } from "expo-notifications/build/NotificationsHandler";
export { scheduleNotificationAsync } from "expo-notifications/build/scheduleNotificationAsync";
export { setNotificationChannelAsync } from "expo-notifications/build/setNotificationChannelAsync";
export { useLastNotificationResponse } from "expo-notifications/build/useLastNotificationResponse";
