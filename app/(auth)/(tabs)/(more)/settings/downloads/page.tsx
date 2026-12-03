import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DownloadDefaultsSettings } from "@/components/settings/DownloadDefaultsSettings";

// Covered by components/settings/DownloadDefaultsSettings.test.tsx.
export default function DownloadDefaultsPage() {
  const insets = useSafeAreaInsets();

  return (
    <ScrollView
      contentInsetAdjustmentBehavior='automatic'
      contentContainerStyle={{
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <View
        className='p-4 flex flex-col'
        style={{ paddingTop: Platform.OS === "android" ? 10 : 0 }}
      >
        <DownloadDefaultsSettings />
      </View>
    </ScrollView>
  );
}
