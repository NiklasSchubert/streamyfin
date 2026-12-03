import { Ionicons } from "@expo/vector-icons";
import type { BaseItemDto } from "@jellyfin/sdk/lib/generated-client/models";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, TouchableOpacity, View } from "react-native";
import { Text } from "@/components/common/Text";
import { useDownload } from "@/providers/DownloadProvider";

interface PreparingDownloadCardProps {
  item: BaseItemDto;
}

export const PreparingDownloadCard = ({ item }: PreparingDownloadCardProps) => {
  const { t } = useTranslation();
  const { cancelDownload } = useDownload();

  const cancel = () => {
    if (item.Id) cancelDownload(item.Id);
  };

  return (
    <View className='relative bg-neutral-900 border border-neutral-800 rounded-2xl overflow-hidden'>
      <View className='absolute bottom-2 right-2 flex flex-row items-center z-10'>
        <TouchableOpacity
          onPress={cancel}
          accessibilityRole='button'
          accessibilityLabel={t("home.downloads.cancel_preparing_download", {
            item: item.Name,
          })}
          className='p-2 bg-neutral-800 rounded-full'
        >
          <Ionicons name='close' size={20} color='red' />
        </TouchableOpacity>
      </View>

      <View className='px-3 py-1.5 flex flex-col w-full'>
        <View className='shrink mb-1 flex-1 pr-12'>
          <Text className='text-xs opacity-50'>{item.Type}</Text>
          <Text className='font-semibold shrink'>{item.Name}</Text>
          <Text className='text-xs opacity-50'>{item.ProductionYear}</Text>
          <View className='flex flex-row items-center gap-x-2 mt-1.5'>
            <ActivityIndicator size='small' color='white' />
            <Text className='text-xs opacity-75'>
              {t("home.downloads.preparing")}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
};
