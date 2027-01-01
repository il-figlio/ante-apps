import { router } from "expo-router";

import { AiSharing } from "@/features/connection/AiSharing";
import { SettingsPage } from "@/features/settings/SettingsUI";

export default function AiSharingSettings() {
  return (
    <SettingsPage>
      <AiSharing onDone={() => router.back()} />
    </SettingsPage>
  );
}
