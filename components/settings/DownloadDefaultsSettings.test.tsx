import {
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react-native";
import { getDefaultStore } from "jotai";
import type React from "react";
import { clearMmkv } from "@/test-utils/mmkv";
import {
  AudioTranscodeMode,
  type PluginLockableSettings,
  pluginSettingsAtom,
  settingsAtom,
} from "@/utils/atoms/settings";
import { DownloadDefaultsSettings } from "./DownloadDefaultsSettings";

// Each menu shows its trigger, then its options to press, under its title.
jest.mock("@/components/PlatformDropdown", () => {
  const { Text, View } = jest.requireActual("react-native");
  return {
    PlatformDropdown: ({
      title,
      trigger,
      disabled,
      groups,
    }: {
      title: string;
      trigger: React.ReactNode;
      disabled?: boolean;
      groups: { options: { label: string; onPress: () => void }[] }[];
    }) => (
      <View testID={title} accessibilityState={{ disabled }}>
        <View testID='trigger'>{trigger}</View>
        {groups
          .flatMap((group) => group.options)
          .map((option) => (
            <Text key={option.label} onPress={option.onPress}>
              {option.label}
            </Text>
          ))}
      </View>
    ),
  };
});

const store = getDefaultStore();

/** What the menu titled `title` shows as chosen. */
const shown = (title: string) =>
  within(within(screen.getByTestId(title)).getByTestId("trigger"));

/** Presses the option, which comes after the trigger when it is the one chosen. */
const pick = (title: string, label: string) => {
  const matches = within(screen.getByTestId(title)).getAllByText(label);
  return fireEvent.press(matches[matches.length - 1]);
};

beforeEach(() => {
  clearMmkv();
  store.set(settingsAtom, {});
  store.set(pluginSettingsAtom, undefined);
});

afterEach(() => {
  store.set(settingsAtom, null);
  store.set(pluginSettingsAtom, undefined);
});

describe("the download defaults page", () => {
  test("shows Max, Auto, Original and playback's channels before anything is chosen", async () => {
    await render(<DownloadDefaultsSettings />);

    expect(shown("item_card.quality").getByText("Max")).toBeTruthy();
    expect(
      shown("item_card.download.video_codec").getByText(
        "item_card.download.codec_auto",
      ),
    ).toBeTruthy();
    expect(
      shown("item_card.download.resolution").getByText(
        "item_card.download.resolution_original",
      ),
    ).toBeTruthy();
    expect(
      shown("item_card.download.audio_channels").getByText(
        "item_card.download.audio_channels_playback",
      ),
    ).toBeTruthy();
  });

  test("shows the defaults saved", async () => {
    store.set(settingsAtom, {
      downloadBitrate: { key: "4 Mb/s", value: 4_000_000 },
      downloadVideoCodec: "hevc",
      downloadResolution: "720p",
      downloadAudioCodec: "eac3",
      downloadAudioMode: AudioTranscodeMode.ForceStereo,
    });
    await render(<DownloadDefaultsSettings />);

    expect(shown("item_card.quality").getByText("4 Mb/s")).toBeTruthy();
    expect(
      shown("item_card.download.video_codec").getByText("HEVC"),
    ).toBeTruthy();
    expect(
      shown("item_card.download.resolution").getByText("720p"),
    ).toBeTruthy();
    expect(
      shown("item_card.download.audio_codec").getByText("E-AC3"),
    ).toBeTruthy();
    expect(
      shown("item_card.download.audio_channels").getByText(
        "home.settings.audio.transcode_mode.stereo",
      ),
    ).toBeTruthy();
  });

  test("saves what is picked", async () => {
    await render(<DownloadDefaultsSettings />);

    await pick("item_card.quality", "2 Mb/s");
    await pick("item_card.download.video_codec", "H.264");
    await pick("item_card.download.resolution", "480p");
    await pick("item_card.download.audio_codec", "AAC");
    await pick(
      "item_card.download.audio_channels",
      "home.settings.audio.transcode_mode.5_1",
    );

    expect(store.get(settingsAtom)).toMatchObject({
      downloadBitrate: { key: "2 Mb/s", value: 2_000_000 },
      downloadVideoCodec: "h264",
      downloadResolution: "480p",
      downloadAudioCodec: "aac",
      downloadAudioMode: "5.1",
    });
    expect(
      shown("item_card.download.resolution").getByText("480p"),
    ).toBeTruthy();
  });

  test("keeps a default the server's admin locked from being changed", async () => {
    store.set(pluginSettingsAtom, {
      downloadResolution: { locked: true, value: "720p" },
    } as unknown as PluginLockableSettings);
    await render(<DownloadDefaultsSettings />);

    expect(
      screen.getByTestId("item_card.download.resolution").props
        .accessibilityState,
    ).toEqual({ disabled: true });
    expect(
      shown("item_card.download.resolution").getByText("720p"),
    ).toBeTruthy();
  });
});
