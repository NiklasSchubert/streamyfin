import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import {
  DOWNLOAD_AUDIO_CODECS,
  DOWNLOAD_RESOLUTIONS,
  DOWNLOAD_VIDEO_CODECS,
  type DownloadAudioCodec,
  type DownloadResolution,
  type DownloadVideoCodec,
} from "@/constants/Downloads";
import {
  AudioTranscodeMode,
  type DownloadAudioMode,
} from "@/utils/atoms/settings";
import {
  DOWNLOAD_AUDIO_MODES,
  type DownloadChoices,
} from "@/utils/downloadDefaults";
import { Text } from "../common/Text";
import { PlatformDropdown } from "../PlatformDropdown";

export interface Choice<T extends string> {
  value: T;
  label: string;
}

const VIDEO_CODEC_NAMES: Record<Exclude<DownloadVideoCodec, "auto">, string> = {
  h264: "H.264",
  hevc: "HEVC",
};

const AUDIO_CODEC_NAMES: Record<Exclude<DownloadAudioCodec, "auto">, string> = {
  aac: "AAC",
  ac3: "AC3",
  eac3: "E-AC3",
  mp3: "MP3",
};

const AUDIO_MODE_LABEL_KEYS: Record<DownloadAudioMode, string> = {
  playback: "item_card.download.audio_channels_playback",
  [AudioTranscodeMode.Auto]: "home.settings.audio.transcode_mode.auto",
  [AudioTranscodeMode.ForceStereo]: "home.settings.audio.transcode_mode.stereo",
  [AudioTranscodeMode.Allow51]: "home.settings.audio.transcode_mode.5_1",
  [AudioTranscodeMode.AllowAll]:
    "home.settings.audio.transcode_mode.passthrough",
};

/** The choices of each download option, labelled, in the order offered. */
export const downloadChoiceLists = (t: TFunction) => ({
  videoCodec: DOWNLOAD_VIDEO_CODECS.map(
    (value): Choice<DownloadVideoCodec> => ({
      value,
      label:
        value === "auto"
          ? t("item_card.download.codec_auto")
          : VIDEO_CODEC_NAMES[value],
    }),
  ),
  resolution: DOWNLOAD_RESOLUTIONS.map(
    (value): Choice<DownloadResolution> => ({
      value,
      label:
        value === "original"
          ? t("item_card.download.resolution_original")
          : value,
    }),
  ),
  audioCodec: DOWNLOAD_AUDIO_CODECS.map(
    (value): Choice<DownloadAudioCodec> => ({
      value,
      label:
        value === "auto"
          ? t("item_card.download.codec_auto")
          : AUDIO_CODEC_NAMES[value],
    }),
  ),
  audioMode: DOWNLOAD_AUDIO_MODES.map(
    (value): Choice<DownloadAudioMode> => ({
      value,
      label: t(AUDIO_MODE_LABEL_KEYS[value]),
    }),
  ),
});

export const radioGroups = <T extends string>(
  choices: readonly Choice<T>[],
  selected: T,
  onChange: (value: T) => void,
) => [
  {
    options: choices.map((choice) => ({
      type: "radio" as const,
      label: choice.label,
      value: choice.value,
      selected: choice.value === selected,
      onPress: () => onChange(choice.value),
    })),
  },
];

export const choiceLabel = <T extends string>(
  choices: readonly Choice<T>[],
  selected: T,
) => choices.find((choice) => choice.value === selected)?.label ?? "";

interface ChoicePickerProps<T extends string> {
  title: string;
  choices: readonly Choice<T>[];
  selected: T;
  onChange: (value: T) => void;
}

/** A picker in the download sheet, drawn as the quality picker beside it. */
const ChoicePicker = <T extends string>({
  title,
  choices,
  selected,
  onChange,
}: ChoicePickerProps<T>) => (
  <PlatformDropdown
    groups={radioGroups(choices, selected, onChange)}
    title={title}
    trigger={
      <View className='flex flex-col'>
        <Text className='opacity-50 mb-1 text-xs'>{title}</Text>
        <View className='bg-neutral-900 h-10 rounded-xl border-neutral-800 border px-3 py-2 flex flex-row items-center justify-between'>
          <Text numberOfLines={1}>{choiceLabel(choices, selected)}</Text>
        </View>
      </View>
    }
  />
);

interface Props {
  choices: DownloadChoices;
  onChange: (choices: DownloadChoices) => void;
}

/** The format pickers of the download sheet; the quality picker sits apart. */
export const DownloadFormatPickers: React.FC<Props> = ({
  choices,
  onChange,
}) => {
  const { t } = useTranslation();
  const lists = downloadChoiceLists(t);
  const { format } = choices;
  const changeFormat = (change: Partial<DownloadChoices["format"]>) =>
    onChange({ ...choices, format: { ...format, ...change } });

  return (
    <View className='flex flex-row flex-wrap items-start gap-2'>
      <ChoicePicker
        title={t("item_card.download.video_codec")}
        choices={lists.videoCodec}
        selected={format.videoCodec}
        onChange={(videoCodec) => changeFormat({ videoCodec })}
      />
      <ChoicePicker
        title={t("item_card.download.resolution")}
        choices={lists.resolution}
        selected={format.resolution}
        onChange={(resolution) => changeFormat({ resolution })}
      />
      <ChoicePicker
        title={t("item_card.download.audio_codec")}
        choices={lists.audioCodec}
        selected={format.audioCodec}
        onChange={(audioCodec) => changeFormat({ audioCodec })}
      />
      <ChoicePicker
        title={t("item_card.download.audio_channels")}
        choices={lists.audioMode}
        selected={choices.audioMode}
        onChange={(audioMode) => onChange({ ...choices, audioMode })}
      />
    </View>
  );
};
