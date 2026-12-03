import { t } from "i18next";
import { View, type ViewProps } from "react-native";
import { Text } from "@/components/common/Text";
import { useDownload } from "@/providers/DownloadProvider";
import { JobStatus } from "@/providers/Downloads/types";
import { DownloadCard } from "./DownloadCard";
import { PreparingDownloadCard } from "./PreparingDownloadCard";

interface ActiveDownloadsProps extends ViewProps {}

export default function ActiveDownloads({ ...props }: ActiveDownloadsProps) {
  const { processes, preparingDownloads } = useDownload();

  // Filter out any invalid processes before rendering
  const validProcesses = processes?.filter((p) => p?.item?.Id) || [];
  // A preparation outlives its card's appearance by the enqueue step.
  const preparingWithoutCard = preparingDownloads.filter(
    ({ item }) => item.Id && !validProcesses.some((p) => p.id === item.Id),
  );

  if (validProcesses.length === 0 && preparingWithoutCard.length === 0)
    return (
      <View {...props} className='bg-neutral-900 p-4 rounded-2xl'>
        <Text className='text-lg font-bold'>
          {t("home.downloads.active_download")}
        </Text>
        <Text className='opacity-50'>
          {t("home.downloads.no_active_downloads")}
        </Text>
      </View>
    );

  return (
    <View {...props} className='bg-neutral-900 p-4 rounded-2xl'>
      <Text className='text-lg font-bold mb-2'>
        {t("home.downloads.active_downloads")}
      </Text>
      <View className='gap-y-2'>
        {preparingWithoutCard.map(({ item }) => (
          <PreparingDownloadCard key={item.Id} item={item} />
        ))}
        {validProcesses.map((p: JobStatus) => (
          <DownloadCard key={p.id} process={p} />
        ))}
      </View>
    </View>
  );
}
