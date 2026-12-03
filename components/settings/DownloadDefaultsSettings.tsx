import { Ionicons } from "@expo/vector-icons";
import type React from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { BITRATES } from "@/constants/Playback";
import { useSettings } from "@/utils/atoms/settings";
import { downloadDefaultsFrom } from "@/utils/downloadDefaults";
import { Text } from "../common/Text";
import {
  type Choice,
  choiceLabel,
  downloadChoiceLists,
  radioGroups,
} from "../downloads/DownloadFormatPickers";
import { ListGroup } from "../list/ListGroup";
import { ListItem } from "../list/ListItem";
import { PlatformDropdown } from "../PlatformDropdown";

interface ChoiceRowProps<T extends string> {
  title: string;
  choices: readonly Choice<T>[];
  selected: T;
  locked: boolean | undefined;
  onChange: (value: T) => void;
}

const ChoiceRow = <T extends string>({
  title,
  choices,
  selected,
  locked,
  onChange,
}: ChoiceRowProps<T>) => (
  <ListItem title={title} disabled={locked}>
    <PlatformDropdown
      disabled={locked}
      groups={radioGroups(choices, selected, onChange)}
      trigger={
        <View className='flex flex-row items-center justify-between pl-3 py-1.5'>
          <Text className='mr-1 text-[#8E8D91]'>
            {choiceLabel(choices, selected)}
          </Text>
          <Ionicons name='chevron-expand-sharp' size={18} color='#5A5960' />
        </View>
      }
      title={title}
    />
  </ListItem>
);

const BITRATE_CHOICES: readonly Choice<string>[] = BITRATES.map(({ key }) => ({
  value: key,
  label: key,
}));

/** What a tap on a download button downloads. */
export const DownloadDefaultsSettings: React.FC = () => {
  const { settings, updateSettings, pluginSettings } = useSettings();
  const { t } = useTranslation();
  const defaults = downloadDefaultsFrom(settings);
  const lists = downloadChoiceLists(t);

  return (
    <ListGroup
      title={t("home.settings.downloads.title")}
      description={
        <Text className='text-[#8E8D91] text-xs'>
          {t("home.settings.downloads.description")}
        </Text>
      }
    >
      <ChoiceRow
        title={t("item_card.quality")}
        choices={BITRATE_CHOICES}
        selected={defaults.bitrate.key}
        locked={pluginSettings?.downloadBitrate?.locked}
        onChange={(key) => {
          const downloadBitrate = BITRATES.find(
            (bitrate) => bitrate.key === key,
          );
          if (downloadBitrate) updateSettings({ downloadBitrate });
        }}
      />
      <ChoiceRow
        title={t("item_card.download.video_codec")}
        choices={lists.videoCodec}
        selected={defaults.format.videoCodec}
        locked={pluginSettings?.downloadVideoCodec?.locked}
        onChange={(downloadVideoCodec) =>
          updateSettings({ downloadVideoCodec })
        }
      />
      <ChoiceRow
        title={t("item_card.download.resolution")}
        choices={lists.resolution}
        selected={defaults.format.resolution}
        locked={pluginSettings?.downloadResolution?.locked}
        onChange={(downloadResolution) =>
          updateSettings({ downloadResolution })
        }
      />
      <ChoiceRow
        title={t("item_card.download.audio_codec")}
        choices={lists.audioCodec}
        selected={defaults.format.audioCodec}
        locked={pluginSettings?.downloadAudioCodec?.locked}
        onChange={(downloadAudioCodec) =>
          updateSettings({ downloadAudioCodec })
        }
      />
      <ChoiceRow
        title={t("item_card.download.audio_channels")}
        choices={lists.audioMode}
        selected={defaults.audioMode}
        locked={pluginSettings?.downloadAudioMode?.locked}
        onChange={(downloadAudioMode) => updateSettings({ downloadAudioMode })}
      />
    </ListGroup>
  );
};
