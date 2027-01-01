import { router, Stack } from "expo-router";

import { HeaderButton } from "@/features/files/codeScreen";
import { ApprovalsScreen } from "@/features/operator/OperatorScreens";

export default function Approvals() {
  return (
    <>
      <Stack.Screen
        options={{
          title: "Approvals",
          headerLeft: () => <HeaderButton icon="close" label="Close" onPress={() => router.back()} />,
        }}
      />
      <ApprovalsScreen />
    </>
  );
}
