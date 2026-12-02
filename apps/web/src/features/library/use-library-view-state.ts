import { useEffect, useMemo, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { FolderSelection } from "@/features/library/FolderSidebar";
import {
  useLibraryFolders,
  useLibraryLectures,
  useLibraryUnits,
} from "@/features/library/library-queries";
import {
  type LibraryTab,
  parseLibraryTab,
  readRememberedFolder,
  readRememberedTab,
  writeRememberedFolder,
  writeRememberedTab,
} from "@/features/library/library-view-memory";
import type { UnitDetailOptions } from "@/features/library/UnitDetailSheet";
import { useAdaptiveDeferredValue } from "@/lib/use-adaptive-deferred-value";

/**
 * 资源库视图筛选、URL 页签记忆、文件夹回落与多选状态无头 Hook（Wave 3 Slice 3A 行为不变抽离）。
 */
export function useLibraryViewState() {
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const [rememberedTab, setRememberedTab] = useState<LibraryTab>(() =>
    readRememberedTab(),
  );
  const tab: LibraryTab =
    tabParam !== null ? parseLibraryTab(tabParam) : rememberedTab;

  const [folder, setFolder] = useState<FolderSelection>(() =>
    readRememberedFolder(),
  );
  const [search, setSearch] = useState("");
  const [selectedLectures, setSelectedLectures] = useState<Set<string>>(
    new Set(),
  );
  const [selectedUnits, setSelectedUnits] = useState<Set<string>>(new Set());

  const isRecycle = tab === "recycle";

  const listParams = useMemo(
    () => ({
      folderId: folder === undefined ? undefined : folder,
      deleted: isRecycle === false ? undefined : true,
    }),
    [folder, isRecycle],
  );

  const foldersQuery = useLibraryFolders();
  const lecturesQuery = useLibraryLectures(listParams);
  const unitsQuery = useLibraryUnits(listParams);
  const effectiveSearch = useAdaptiveDeferredValue(
    search,
    (lecturesQuery.data?.lectures.length ?? 0) +
      (unitsQuery.data?.units.length ?? 0),
  );

  useEffect(() => {
    setRememberedTab(tab);
    writeRememberedTab(tab);
  }, [tab]);
  useEffect(() => {
    writeRememberedFolder(folder);
  }, [folder]);

  const folderList = foldersQuery.data?.folders;
  useEffect(() => {
    if (
      foldersQuery.isSuccess &&
      typeof folder === "string" &&
      !(folderList ?? []).some((f) => f.id === folder)
    ) {
      setFolder(undefined);
    }
  }, [foldersQuery.isSuccess, folderList, folder]);

  const keyword = effectiveSearch.trim().toLowerCase();
  const lectures = useMemo(
    () =>
      (lecturesQuery.data?.lectures ?? []).filter((l) =>
        keyword.length === 0 ? true : l.title.toLowerCase().includes(keyword),
      ),
    [lecturesQuery.data?.lectures, keyword],
  );
  const units = useMemo(
    () =>
      (unitsQuery.data?.units ?? []).filter((u) =>
        keyword.length === 0
          ? true
          : u.title.toLowerCase().includes(keyword) ||
            u.id.toLowerCase().includes(keyword) ||
            (u.topic?.toLowerCase().includes(keyword) ?? false) ||
            u.knowledge.some((name) => name.toLowerCase().includes(keyword)),
      ),
    [unitsQuery.data?.units, keyword],
  );

  const allLectures = useLibraryLectures({ deleted: false });
  const allUnits = useLibraryUnits({ deleted: false });
  const uncategorized = {
    lectures: (allLectures.data?.lectures ?? []).filter(
      (l) => l.folderId === null,
    ).length,
    units: (allUnits.data?.units ?? []).filter((u) => u.folderId === null)
      .length,
  };
  const totalCount = {
    lectures: allLectures.data?.lectures.length ?? 0,
    units: allUnits.data?.units.length ?? 0,
  };
  const folderOptions: UnitDetailOptions = {
    folders: (foldersQuery.data?.folders ?? []).map((f) => ({
      id: f.id,
      name: f.name,
    })),
    lectures: (allLectures.data?.lectures ?? []).map((l) => ({
      id: l.id,
      title: l.title,
    })),
  };

  function switchTab(nextTab: LibraryTab): void {
    setSearchParams(
      { tab: nextTab },
      {
        replace: true,
        state: location.state,
      },
    );
    setSelectedLectures(new Set());
    setSelectedUnits(new Set());
  }

  function toggleLecture(id: string): void {
    setSelectedLectures((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleUnit(id: string): void {
    setSelectedUnits((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAllLectures(): void {
    setSelectedLectures(
      selectedLectures.size === lectures.length
        ? new Set()
        : new Set(lectures.map((l) => l.id)),
    );
  }

  function selectAllUnits(): void {
    setSelectedUnits(
      selectedUnits.size === units.length
        ? new Set()
        : new Set(units.map((u) => u.id)),
    );
  }

  return {
    tab,
    isRecycle,
    switchTab,
    folder,
    setFolder,
    search,
    setSearch,
    foldersQuery,
    lecturesQuery,
    unitsQuery,
    lectures,
    units,
    uncategorized,
    totalCount,
    folderOptions,
    selectedLectures,
    selectedUnits,
    toggleLecture,
    toggleUnit,
    selectAllLectures,
    selectAllUnits,
  };
}
