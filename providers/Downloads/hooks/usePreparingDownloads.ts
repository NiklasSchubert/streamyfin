import type { BaseItemDto } from "@jellyfin/sdk/lib/generated-client/models";
import { atom, useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback } from "react";

/**
 * A confirmed download that has no card yet: its item is still being fetched again, its stream
 * negotiated and, on iOS, its sidecars written, which takes seconds on a slow server.
 *
 * The object itself is the token. A cancel takes it out, and a new confirmation of the same item
 * makes a new one, so a preparation that finds itself gone knows it was cancelled.
 */
export interface PreparingDownload {
  readonly item: BaseItemDto;
}

export const preparingDownloadsAtom = atom<readonly PreparingDownload[]>([]);

export function usePreparingDownloads() {
  const store = useStore();
  const preparingDownloads = useAtomValue(preparingDownloadsAtom);
  const setPreparingDownloads = useSetAtom(preparingDownloadsAtom);

  const startPreparing = useCallback(
    (items: readonly BaseItemDto[]): readonly PreparingDownload[] => {
      const preparations = items.map((item) => ({ item }));
      setPreparingDownloads((prev) => [...prev, ...preparations]);
      return preparations;
    },
    [setPreparingDownloads],
  );

  const finishPreparing = useCallback(
    (...preparations: readonly PreparingDownload[]) => {
      setPreparingDownloads((prev) =>
        prev.filter((preparation) => !preparations.includes(preparation)),
      );
    },
    [setPreparingDownloads],
  );

  const cancelPreparing = useCallback(
    (itemId: string) => {
      setPreparingDownloads((prev) =>
        prev.filter((preparation) => preparation.item.Id !== itemId),
      );
    },
    [setPreparingDownloads],
  );

  // Read from the store, not the render: a cancel lands between two awaits of the preparation.
  const isStillPreparing = useCallback(
    (preparation: PreparingDownload) =>
      store.get(preparingDownloadsAtom).includes(preparation),
    [store],
  );

  return {
    preparingDownloads,
    startPreparing,
    finishPreparing,
    cancelPreparing,
    isStillPreparing,
  };
}
