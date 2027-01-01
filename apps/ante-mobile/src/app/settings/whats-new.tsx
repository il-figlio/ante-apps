import { useCallback } from "react";

import { useConnection } from "@/features/connection/ConnectionProvider";
import {
  appVersion,
  DESKTOP_CHANGELOG,
  desktopVersionOf,
  markVersionSeen,
  PHONE_CHANGELOG,
} from "@/features/whatsNew/whatsNew";
import { WhatsNewView } from "@/features/whatsNew/WhatsNewView";

// Settings > What's new. Opening it records this app's version as seen, which clears the badge on the row.
export default function WhatsNewScreen() {
  const { catalog } = useConnection();
  const running = appVersion();
  const onViewed = useCallback(() => markVersionSeen(running), [running]);
  return (
    <WhatsNewView
      running={running}
      phone={PHONE_CHANGELOG}
      desktop={DESKTOP_CHANGELOG}
      desktopVersion={desktopVersionOf(catalog)}
      onViewed={onViewed}
    />
  );
}
