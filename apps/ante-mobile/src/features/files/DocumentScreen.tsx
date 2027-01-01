import { router, Stack } from "expo-router";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { NotAvailable } from "@/features/workspace/NotAvailable";

import { CodeHeaderTitle, HeaderButton } from "./codeScreen";

/**
 * A document an Ante wrote. The desktop does not serve Ante documents to a
 * phone, so this screen explains where to open it.
 */
export function DocumentScreen({ title }: { documentId?: string; title?: string }) {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <Stack.Screen
        options={{
          headerTitle: () => (
            <CodeHeaderTitle name={title || "Document"}>Document</CodeHeaderTitle>
          ),
          headerLeft: () => (
            <HeaderButton icon="close" label="Close" onPress={() => router.back()} />
          ),
        }}
      />
      <NotAvailable what="This document" />
    </GestureHandlerRootView>
  );
}
