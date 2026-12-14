import {
  BottomSheetBackdrop,
  type BottomSheetBackdropProps,
  BottomSheetModal,
  BottomSheetView,
} from "@gorhom/bottom-sheet";
import type {
  BaseItemDto,
  MediaSourceInfo,
} from "@jellyfin/sdk/lib/generated-client/models";
import { getLibraryApi } from "@jellyfin/sdk/lib/utils/api";
import { type Href } from "expo-router";
import { t } from "i18next";
import { useAtom } from "jotai";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Switch, View, type ViewProps } from "react-native";
import { toast } from "sonner-native";
import { HEADER_ICON_SIZE } from "@/components/common/HeaderButton";
import { HeaderIcon } from "@/components/common/HeaderIcon";
import { Colors } from "@/constants/Colors";
import {
  DOWNLOAD_OPTIONS_HINT_SHOWN_KEY,
  DOWNLOAD_TAP_REQUEST_TIMEOUT_MS,
} from "@/constants/Downloads";
import useRouter from "@/hooks/useAppRouter";
import useDefaultPlaySettings from "@/hooks/useDefaultPlaySettings";
import { useDownload } from "@/providers/DownloadProvider";
import { lacksMediaSource } from "@/providers/Downloads/downloadRequest";
import type { PreparingDownload } from "@/providers/Downloads/hooks/usePreparingDownloads";
import { apiAtom, userAtom } from "@/providers/JellyfinProvider";
import { queueAtom } from "@/utils/atoms/queue";
import { type Settings, useSettings } from "@/utils/atoms/settings";
import {
  type DownloadChoices,
  downloadDefaultsFrom,
  resolveDownloadAudioMode,
} from "@/utils/downloadDefaults";
import { getDefaultPlaySettings } from "@/utils/jellyfin/getDefaultPlaySettings";
import { getDownloadStreamUrl } from "@/utils/jellyfin/media/getStreamUrl";
import { logAndCaptureError, writeToLog } from "@/utils/log";
import { storage } from "@/utils/mmkv";
import { isVideoLikelyCopied } from "@/utils/profiles/downloadCopyGuess";
import { maxChannelsForMode } from "@/utils/profiles/native";
import { SUBTITLES_OFF } from "@/utils/subtitles/subtitleIndex";
import { AudioTrackSelector } from "./AudioTrackSelector";
import { BitrateSelector } from "./BitrateSelector";
import { Button } from "./Button";
import {
  SingleItemDownloadedIcon,
  SingleItemDownloadIcon,
} from "./common/DownloadIcons";
import { Text } from "./common/Text";
import { DownloadFormatPickers } from "./downloads/DownloadFormatPickers";
import { Loader } from "./Loader";
import { MediaSourceSelector } from "./MediaSourceSelector";
import ProgressCircle from "./ProgressCircle";
import { RoundButton } from "./RoundButton";
import { SubtitleTrackSelector } from "./SubtitleTrackSelector";

/**
 * The progress ring is drawn well under `HEADER_ICON_SIZE`. A stroked circle
 * fills its box edge to edge where a glyph's strokes leave gaps, so at an equal
 * size the ring reads heavier than the icons beside it.
 *
 * Diameter and stroke are separate knobs: shrinking the circle alone leaves a
 * chunkier-looking ring, and thinning the stroke alone does not make it smaller.
 * The stroke is an absolute width rather than a share of the diameter, so
 * resizing the ring does not change its weight.
 *
 * Keep the diameter a whole point. The library draws the stroke tangent to the
 * SVG's edge — `radius` is `size / 2 - width / 2`, so the outer edge lands
 * exactly on the boundary with no slack — and a fractional size rounds to
 * device pixels unevenly, shaving that edge into a visible cutoff.
 */
const PROGRESS_RING_SCALE = 0.79;
const PROGRESS_RING_SIZE = Math.round(HEADER_ICON_SIZE * PROGRESS_RING_SCALE);
const PROGRESS_RING_WIDTH = 2.5;

type SelectedOptions = {
  mediaSource: MediaSourceInfo | undefined;
  audioIndex: number | undefined;
  subtitleIndex: number;
};

/** Chosen for one download; without tracks, each item takes its defaults. */
interface DownloadRequestChoices extends DownloadChoices {
  tracks?: SelectedOptions;
}

/** Shows once ever, after the first download a tap started. */
const showOptionsHintOnce = () => {
  if (storage.getBoolean(DOWNLOAD_OPTIONS_HINT_SHOWN_KEY)) return;
  storage.set(DOWNLOAD_OPTIONS_HINT_SHOWN_KEY, true);
  toast.info(t("item_card.download.long_press_hint"));
};

/** A track picked in the sheet, with the version it was picked on. */
interface TrackPick {
  source: MediaSourceInfo;
  index: number;
}

interface TrackPicks {
  audio?: TrackPick;
  subtitle?: TrackPick;
}

/**
 * The tracks to download from `version`. Stream indexes are per version, so
 * each pick is matched again from the version it was made on: a version that
 * lacks the track falls back to its own default and the pick stays as it was.
 */
const tracksOnVersion = (
  item: BaseItemDto,
  version: MediaSourceInfo,
  settings: Settings | null,
  { audio, subtitle }: TrackPicks,
): { audioIndex?: number; subtitleIndex: number } => {
  const { audioIndex, subtitleIndex } = getDefaultPlaySettings(
    { ...item, MediaSources: [version] },
    settings,
    {
      indexes: { audioIndex: audio?.index, subtitleIndex: subtitle?.index },
      pickedOn: { audio: audio?.source, subtitle: subtitle?.source },
    },
  );
  return { audioIndex, subtitleIndex: subtitleIndex ?? SUBTITLES_OFF };
};

interface DownloadProps extends ViewProps {
  items: BaseItemDto[];
  MissingDownloadIconComponent: () => React.ReactElement;
  DownloadedIconComponent: () => React.ReactElement;
  title?: string;
  subtitle?: string;
  size?: "default" | "large";
}

export const DownloadItems: React.FC<DownloadProps> = ({
  items,
  MissingDownloadIconComponent,
  DownloadedIconComponent,
  title = "Download",
  subtitle = "",
  size = "default",
  ...props
}) => {
  const [api] = useAtom(apiAtom);
  const [user] = useAtom(userAtom);
  const [queue, _setQueue] = useAtom(queueAtom);
  const { settings } = useSettings();
  const router = useRouter();
  const [downloadUnwatchedOnly, setDownloadUnwatchedOnly] = useState(false);

  const {
    processes,
    preparingDownloads,
    startPreparing,
    finishPreparing,
    isStillPreparing,
    startBackgroundDownload,
    downloadedItems,
  } = useDownload();
  const downloadedFiles = downloadedItems;

  const [selectedOptions, setSelectedOptions] = useState<
    SelectedOptions | undefined
  >(undefined);
  // A default is not a choice, so only a picked track follows a version change.
  const [picks, setPicks] = useState<TrackPicks>({});

  const userCanDownload = useMemo(
    () => user?.Policy?.EnableContentDownloading,
    [user],
  );

  const bottomSheetModalRef = useRef<BottomSheetModal>(null);

  const handleSheetChanges = useCallback((_index: number) => {
    // Modal state tracking handled by BottomSheetModal
  }, []);

  const closeModal = useCallback(() => {
    bottomSheetModalRef.current?.dismiss();
  }, []);

  const itemIds = useMemo(() => items.map((i) => i.Id), [items]);

  const itemsNotDownloaded = useMemo(
    () =>
      items.filter((i) => !downloadedFiles?.some((f) => f.item.Id === i.Id)),
    [items, downloadedFiles],
  );

  // The sheet offers a source and tracks when one item is left to download,
  // and that item is the one they are for. In a season with the rest already
  // downloaded it is rarely the first of the list.
  const optionsItem =
    itemsNotDownloaded.length === 1 ? itemsNotDownloaded[0] : items[0];

  const { defaultAudioIndex, defaultMediaSource, defaultSubtitleIndex } =
    useDefaultPlaySettings(optionsItem, settings);
  const downloadDefaults = useMemo(
    () => downloadDefaultsFrom(settings),
    [settings],
  );
  const [sheetChoices, setSheetChoices] =
    useState<DownloadChoices>(downloadDefaults);

  const resetSheet = useCallback(() => {
    setSelectedOptions({
      mediaSource: defaultMediaSource ?? undefined,
      subtitleIndex: defaultSubtitleIndex ?? -1,
      audioIndex: defaultAudioIndex,
    });
    setPicks({});
    setSheetChoices(downloadDefaults);
  }, [
    defaultAudioIndex,
    defaultSubtitleIndex,
    defaultMediaSource,
    downloadDefaults,
  ]);

  useEffect(resetSheet, [resetSheet]);

  const itemsToDownload = useMemo(() => {
    if (downloadUnwatchedOnly) {
      return itemsNotDownloaded.filter((item) => !item.UserData?.Played);
    }
    return itemsNotDownloaded;
  }, [itemsNotDownloaded, downloadUnwatchedOnly]);

  const allItemsDownloaded = useMemo(() => {
    if (items.length === 0) return false;
    return itemsNotDownloaded.length === 0;
  }, [items, itemsNotDownloaded]);
  const itemsProcesses = useMemo(
    () =>
      processes?.filter((p) => p?.item?.Id && itemIds.includes(p.item.Id)) ||
      [],
    [processes, itemIds],
  );

  const itemsPreparing = useMemo(
    () =>
      preparingDownloads.filter(
        ({ item }) => item.Id && itemIds.includes(item.Id),
      ),
    [preparingDownloads, itemIds],
  );

  const progress = useMemo(() => {
    if (itemIds.length === 1)
      return itemsProcesses.reduce((acc, p) => acc + (p.progress || 0), 0);
    return (
      ((itemIds.length -
        queue.filter((q) => itemIds.includes(q.item.Id)).length) /
        itemIds.length) *
      100
    );
  }, [queue, itemsProcesses, itemIds]);

  const itemsQueued = useMemo(() => {
    return (
      itemsNotDownloaded.length > 0 &&
      itemsNotDownloaded.every((p) => queue.some((q) => p.Id === q.item.Id))
    );
  }, [queue, itemsNotDownloaded]);

  const itemsInProgressOrQueued = useMemo(() => {
    const inProgress = itemsProcesses.length;
    const inQueue = queue.filter((q) => itemIds.includes(q.item.Id)).length;
    return inProgress + inQueue;
  }, [itemsProcesses, queue, itemIds]);

  const navigateToDownloads = () => router.push("/downloads");

  const onDownloadedPress = () => {
    const firstItem = items?.[0];
    router.push(
      firstItem.Type !== "Episode"
        ? "/downloads"
        : ({
            pathname: "/series/[id]",
            params: {
              id: firstItem.SeriesId!,
              seasonIndex: firstItem.ParentIndexNumber?.toString(),
              offline: "true",
            },
          } as Href),
    );
  };

  const initiateDownload = useCallback(
    async (
      preparations: readonly PreparingDownload[],
      choices: DownloadRequestChoices,
    ) => {
      const items = preparations.map(({ item }) => item);
      if (!api || !user?.Id || items.some((p) => !p.Id)) {
        throw new Error(
          "DownloadItem ~ initiateDownload: No api or user or item",
        );
      }
      const tracksOf = (item: BaseItemDto) =>
        choices.tracks ?? getDefaultPlaySettings(item, settings);
      // Reachable by pressing download, unlike the broken state above: the
      // user is told and nothing is reported. The local log keeps what kind of
      // item it was.
      const firstItem = items.at(0);
      const firstSource = firstItem && tracksOf(firstItem).mediaSource;
      if (lacksMediaSource(itemsNotDownloaded.length, firstSource)) {
        writeToLog("WARN", "Download turned down: item has no media source", {
          itemType: items[0]?.Type,
        });
        toast.error(t("home.downloads.toasts.no_media_source_to_download"));
        return;
      }
      const prepareDownload = async (preparation: PreparingDownload) => {
        const { item } = preparation;
        // Ensure the snapshot we store offline carries the Chapters array.
        // Page-level fetches sometimes use a fields filter that omits it; the
        // offline player would then render no chapter ticks / list.
        let itemForDownload = item;
        if (!itemForDownload.Chapters && itemForDownload.Id) {
          try {
            const enriched = await getLibraryApi(api).getItem(
              { itemId: itemForDownload.Id, userId: user.Id! },
              { timeout: DOWNLOAD_TAP_REQUEST_TIMEOUT_MS },
            );
            if (enriched.data) {
              itemForDownload = enriched.data;
            }
          } catch (e) {
            console.warn(
              "[DownloadItem] failed to refresh item for Chapters, falling back to original",
              e,
            );
          }
        }

        const { mediaSource, audioIndex, subtitleIndex } =
          tracksOf(itemForDownload);

        // Awaited with Promise.all over a season: a throw would abort the batch.
        const downloadDetails = await getDownloadStreamUrl({
          api,
          item: itemForDownload,
          userId: user.Id!,
          mediaSourceId: mediaSource?.Id,
          audioStreamIndex: audioIndex ?? -1,
          subtitleStreamIndex: subtitleIndex ?? -1,
          maxStreamingBitrate: choices.bitrate.value,
          audioMode: resolveDownloadAudioMode(choices.audioMode, settings),
          format: choices.format,
        }).catch((error) => {
          logAndCaptureError("Getting download stream URL failed", error, {
            itemType: itemForDownload.Type,
          });
          return null;
        });

        return {
          preparation,
          url: downloadDetails?.url,
          item: itemForDownload,
          mediaSource: downloadDetails?.mediaSource,
          audioIndex,
          subtitleIndex,
        };
      };

      const failedPreparation =
        (preparation: PreparingDownload) => (error: unknown) => {
          logAndCaptureError("Preparing a download failed", error, {
            itemType: preparation.item.Type,
          });
          return {
            preparation,
            url: undefined,
            item: preparation.item,
            mediaSource: undefined,
            audioIndex: undefined,
            subtitleIndex: undefined,
          };
        };

      const downloadDetails = await Promise.all(
        preparations.map((preparation) =>
          prepareDownload(preparation).catch(failedPreparation(preparation)),
        ),
      );
      for (const {
        preparation,
        url,
        item,
        mediaSource,
        audioIndex,
        subtitleIndex,
      } of downloadDetails) {
        // Cancelled from its card while the server answered. No await may
        // come between this check and the start, or a cancel would slip in.
        if (!isStillPreparing(preparation)) continue;
        if (!url || !mediaSource) {
          finishPreparing(preparation);
          toast.error(
            t("home.downloads.toasts.could_not_prepare_download_for_item", {
              item: item.Name,
            }),
          );
          continue;
        }
        // startBackgroundDownload has already reported and shown the failure; one item failing
        // must not keep the rest of a season from starting.
        try {
          await startBackgroundDownload(
            url,
            item,
            mediaSource,
            choices.bitrate,
            audioIndex,
            subtitleIndex,
          );
        } catch {
        } finally {
          finishPreparing(preparation);
        }
      }
    },
    [
      api,
      user?.Id,
      itemsNotDownloaded,
      settings,
      isStillPreparing,
      finishPreparing,
      startBackgroundDownload,
    ],
  );

  const acceptDownloadOptions = useCallback(async () => {
    if (userCanDownload === true) {
      if (itemsToDownload.some((i) => !i.Id)) {
        throw new Error("No item id");
      }

      // Shown before the wait below and the server round trips after it,
      // which together leave seconds without any sign of the download.
      const preparations = startPreparing(itemsToDownload);
      closeModal();
      const choices: DownloadRequestChoices = {
        ...sheetChoices,
        // The sheet offers tracks only for a single item left to download.
        tracks: itemsNotDownloaded.length === 1 ? selectedOptions : undefined,
      };

      // Wait for modal dismiss animation to complete
      setTimeout(() => {
        initiateDownload(preparations, choices).finally(() =>
          finishPreparing(...preparations),
        );
      }, 300);
    } else {
      toast.error(
        t("home.downloads.toasts.you_are_not_allowed_to_download_files"),
      );
    }
  }, [
    closeModal,
    initiateDownload,
    itemsToDownload,
    itemsNotDownloaded.length,
    selectedOptions,
    sheetChoices,
    userCanDownload,
    startPreparing,
    finishPreparing,
  ]);

  const downloadWithDefaults = () => {
    if (userCanDownload !== true) {
      toast.error(
        t("home.downloads.toasts.you_are_not_allowed_to_download_files"),
      );
      return;
    }
    const preparations = startPreparing(itemsNotDownloaded);
    initiateDownload(preparations, downloadDefaults).finally(() =>
      finishPreparing(...preparations),
    );
    showOptionsHintOnce();
  };

  const openOptions = () => {
    resetSheet();
    bottomSheetModalRef.current?.present();
  };

  const copyHintSource =
    itemsNotDownloaded.length === 1 ? selectedOptions?.mediaSource : undefined;
  const showsCopyHint =
    Platform.OS === "android" &&
    !!copyHintSource &&
    isVideoLikelyCopied({
      source: copyHintSource,
      audioIndex: selectedOptions?.audioIndex,
      subtitleIndex: selectedOptions?.subtitleIndex,
      format: sheetChoices.format,
      maxBitrate: sheetChoices.bitrate.value,
      maxAudioChannels: Number(
        maxChannelsForMode(
          resolveDownloadAudioMode(sheetChoices.audioMode, settings),
        ),
      ),
    });

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        disappearsOnIndex={-1}
        appearsOnIndex={0}
      />
    ),
    [],
  );

  const renderButtonContent = () => {
    // For single item downloads, show progress if item is being processed
    // For multi-item downloads (season/series), show progress only if 2+ items are in progress or queued
    const shouldShowProgress =
      itemIds.length === 1
        ? itemsProcesses.length > 0
        : itemsInProgressOrQueued > 1;

    const isOnlyPreparing =
      itemsPreparing.length > 0 && itemsProcesses.length === 0;
    if (isOnlyPreparing) {
      return <Loader />;
    }

    if (processes.length > 0 && shouldShowProgress) {
      return progress === 0 ? (
        <Loader />
      ) : (
        <ProgressCircle
          size={PROGRESS_RING_SIZE}
          fill={progress}
          width={PROGRESS_RING_WIDTH}
          tintColor={Colors.primary}
          backgroundColor='white'
        />
      );
    }

    if (itemsQueued) {
      return <HeaderIcon name='queued' />;
    }

    if (allItemsDownloaded) {
      return <DownloadedIconComponent />;
    }

    return <MissingDownloadIconComponent />;
  };

  const isInProgress = itemsProcesses.length > 0 || itemsPreparing.length > 0;
  const canStartDownload = !isInProgress && !itemsQueued && !allItemsDownloaded;

  const onButtonPress = () => {
    if (isInProgress) {
      navigateToDownloads();
    } else if (itemsQueued) {
      navigateToDownloads();
    } else if (allItemsDownloaded) {
      onDownloadedPress();
    } else {
      downloadWithDefaults();
    }
  };

  const onButtonLongPress = () => {
    if (canStartDownload) {
      openOptions();
    } else {
      onButtonPress();
    }
  };

  // Screen readers reach the long press through an action of its own.
  const optionsAccessibility = canStartDownload
    ? {
        accessibilityHint: t("item_card.download.options_accessibility_hint"),
        accessibilityActions: [
          { name: "longpress", label: t("item_card.download.options_action") },
        ],
        onAccessibilityAction: openOptions,
      }
    : {};

  return (
    <View {...props}>
      <RoundButton
        size={size}
        onPress={onButtonPress}
        onLongPress={onButtonLongPress}
        {...optionsAccessibility}
      >
        {renderButtonContent()}
      </RoundButton>
      <BottomSheetModal
        ref={bottomSheetModalRef}
        enableDynamicSizing
        handleIndicatorStyle={{
          backgroundColor: "white",
        }}
        backgroundStyle={{
          backgroundColor: "#171717",
        }}
        onChange={handleSheetChanges}
        backdropComponent={renderBackdrop}
        enablePanDownToClose
        enableDismissOnClose
        android_keyboardInputMode='adjustResize'
        keyboardBehavior='interactive'
        keyboardBlurBehavior='restore'
      >
        <BottomSheetView>
          <View className='flex flex-col space-y-4 px-4 pb-8 pt-2'>
            <View>
              <Text className='font-bold text-2xl text-neutral-100'>
                {title}
              </Text>
              <Text className='text-neutral-300'>
                {subtitle ||
                  t("item_card.download.download_x_item", {
                    item_count: itemsToDownload.length,
                  })}
              </Text>
            </View>
            <View className='flex flex-col space-y-2 w-full'>
              <View className='items-start'>
                <BitrateSelector
                  onChange={(bitrate) =>
                    setSheetChoices((prev) => ({ ...prev, bitrate }))
                  }
                  selected={sheetChoices.bitrate}
                />
              </View>
              <DownloadFormatPickers
                choices={sheetChoices}
                onChange={setSheetChoices}
              />
              {itemsNotDownloaded.length > 1 && (
                <View className='flex flex-row items-center justify-between w-full py-2'>
                  <Text>{t("item_card.download.download_unwatched_only")}</Text>
                  <Switch
                    onValueChange={setDownloadUnwatchedOnly}
                    value={downloadUnwatchedOnly}
                  />
                </View>
              )}
              {itemsNotDownloaded.length === 1 && (
                <View>
                  <View className='items-start'>
                    <MediaSourceSelector
                      item={optionsItem}
                      onChange={(val) =>
                        setSelectedOptions((prev) => {
                          if (!prev) return prev;
                          return {
                            ...prev,
                            mediaSource: val,
                            ...tracksOnVersion(
                              optionsItem,
                              val,
                              settings,
                              picks,
                            ),
                          };
                        })
                      }
                      selected={selectedOptions?.mediaSource}
                    />
                  </View>
                  {selectedOptions?.mediaSource && (
                    <View className='flex flex-col space-y-2 items-start'>
                      <AudioTrackSelector
                        source={selectedOptions.mediaSource}
                        onChange={(val) => {
                          setSelectedOptions(
                            (prev) =>
                              prev && {
                                ...prev,
                                audioIndex: val,
                              },
                          );
                          const source = selectedOptions.mediaSource;
                          if (source) {
                            setPicks((prev) => ({
                              ...prev,
                              audio: { source, index: val },
                            }));
                          }
                        }}
                        selected={selectedOptions.audioIndex}
                      />
                      <SubtitleTrackSelector
                        source={selectedOptions.mediaSource}
                        onChange={(val) => {
                          setSelectedOptions(
                            (prev) =>
                              prev && {
                                ...prev,
                                subtitleIndex: val,
                              },
                          );
                          const source = selectedOptions.mediaSource;
                          if (source) {
                            setPicks((prev) => ({
                              ...prev,
                              subtitle: { source, index: val },
                            }));
                          }
                        }}
                        selected={selectedOptions.subtitleIndex}
                      />
                    </View>
                  )}
                </View>
              )}
            </View>

            {showsCopyHint && (
              <Text className='text-xs text-neutral-400'>
                {t("item_card.download.copy_hint")}
              </Text>
            )}
            <Button onPress={acceptDownloadOptions} color='purple'>
              {t("item_card.download.download_button")}
            </Button>
          </View>
        </BottomSheetView>
      </BottomSheetModal>
    </View>
  );
};

export const DownloadSingleItem: React.FC<{
  size?: "default" | "large";
  item: BaseItemDto;
}> = ({ item, size = "default" }) => {
  if (Platform.isTV) return;

  return (
    <DownloadItems
      size={size}
      title={
        item.Type === "Episode"
          ? t("item_card.download.download_episode")
          : t("item_card.download.download_movie")
      }
      subtitle={item.Name!}
      items={[item]}
      MissingDownloadIconComponent={SingleItemDownloadIcon}
      DownloadedIconComponent={SingleItemDownloadedIcon}
    />
  );
};
