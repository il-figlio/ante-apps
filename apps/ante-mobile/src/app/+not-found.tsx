import { Redirect, Unmatched, useLocalSearchParams, usePathname } from "expo-router";

import { previousAnteRoute } from "@/features/connection/anteIdentity";

// Old local notifications can navigate within the app, bypassing +native-intent.
export default function UnmatchedRoute() {
  const [, section, anteId, ...tail] = usePathname().split("/");
  const { conversationId } = useLocalSearchParams<{ conversationId?: string }>();
  if (section !== previousAnteRoute || !anteId || tail.length > 0) return <Unmatched />;
  return (
    <Redirect
      href={{
        pathname: "/ante/[anteId]",
        params: { anteId, ...(conversationId ? { conversationId } : {}) },
      }}
    />
  );
}
