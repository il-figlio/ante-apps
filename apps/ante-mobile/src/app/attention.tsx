import { router, Stack } from "expo-router";

import { HeaderButton } from "@/features/files/codeScreen";
import { AttentionScreen } from "@/features/operator/OperatorScreens";

export default function Attention() {
  return (
    <>
      <Stack.Screen
        options={{
          title: "Attention",
          headerLeft: () => <HeaderButton icon="close" label="Close" onPress={() => router.back()} />,
        }}
      />
      <AttentionScreen />
    </>
  );
}
