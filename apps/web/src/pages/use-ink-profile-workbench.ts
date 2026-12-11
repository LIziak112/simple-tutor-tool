import {
  DEFAULT_INK_PROFILE_CONFIG,
  type InkProfile,
  type InkProfileConfig,
} from "@tutor/contract";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import {
  bindInkProfileAccount,
  clearInkProfileSelection,
  getInkProfileSelection,
  type InkProfileAccount,
  reconcileInkProfiles,
  selectInkProfile,
  useInkProfileSelection,
} from "@/features/ink/ink-profile-store";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { resolveInkProfileAccount } from "@/portals/ink-profile-account";

export const INK_FEEL_PRESETS = [
  { name: "标准硬笔", config: DEFAULT_INK_PROFILE_CONFIG },
  {
    name: "跟手硬笔",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      smoothing: 0.3,
    },
  },
  {
    name: "自然压感",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      thinning: 0.6,
      smoothing: 0.55,
      streamline: 0.38,
    },
  },
  {
    name: "等宽书写",
    config: {
      ...DEFAULT_INK_PROFILE_CONFIG,
      renderer: "freehand" as const,
      thinning: 0,
      smoothing: 0.3,
    },
  },
];

/**
 * 手写手感调校工作台状态与账号同步编排 hook：
 * 统一负责主体识别、预设档位切换、未保存离开确认、云端保存删除与设备本机激活。
 */
export function useInkProfileWorkbench() {
  const {
    fetchTeacherMe,
    fetchStudentMe,
    fetchPublicSession,
    fetchInkProfiles,
    saveInkProfileApi,
    deleteInkProfileApi,
  } = usePortalClients();

  const { pathname } = useLocation();
  const routes = usePortalRoutes();
  const device = useInkProfileSelection();
  const [account, setAccount] = useState<InkProfileAccount | null>(null);
  const accountRef = useRef<InkProfileAccount | null>(null);
  const [profiles, setProfiles] = useState<InkProfile[]>([]);
  const [selected, setSelected] = useState<InkProfile | null>(null);
  const [config, setConfig] = useState<InkProfileConfig>(
    DEFAULT_INK_PROFILE_CONFIG,
  );
  const [name, setName] = useState("");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const isSameAccount = (target: InkProfileAccount) =>
    accountRef.current?.id === target.id &&
    accountRef.current.role === target.role;

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const resolved = await resolveInkProfileAccount(routes, pathname, {
          fetchTeacherMe,
          fetchStudentMe,
          fetchPublicSession,
        });
        if (!active || !resolved) return;
        accountRef.current = resolved;
        setAccount(resolved);
        bindInkProfileAccount(resolved);
        const list = await fetchInkProfiles(resolved);
        if (!active) return;
        setProfiles(list);
        reconcileInkProfiles(list);
        if (!dirtyRef.current) {
          const choice = list.find(
            (p) => p.id === getInkProfileSelection().profileId,
          );
          setSelected(choice ?? null);
          setName(choice?.name ?? "");
          setConfig(choice?.config ?? getInkProfileSelection().config);
        }
      } catch (e) {
        if (active && !(e instanceof ApiError && e.code === "UNAUTHORIZED")) {
          setError(e instanceof Error ? e.message : "读取失败，请重试");
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
      accountRef.current = null;
    };
  }, [pathname, fetchTeacherMe, fetchStudentMe, fetchPublicSession, fetchInkProfiles, routes]);

  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const navigation = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest("a[href]") &&
        dirtyRef.current &&
        !window.confirm("调整尚未保存，放弃调整并离开？")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", before);
    document.addEventListener("click", navigation, true);
    return () => {
      window.removeEventListener("beforeunload", before);
      document.removeEventListener("click", navigation, true);
    };
  }, []);

  function edit(next: InkProfileConfig) {
    setConfig(next);
    setDirty(true);
    setStatus("");
  }

  function rename(nextName: string) {
    setName(nextName);
    setDirty(true);
  }

  function choose(id: string) {
    if (dirty && !window.confirm("调整尚未保存，放弃调整并切换？")) return;
    const matched = profiles.find((item) => item.id === id);
    setSelected(matched ?? null);
    setName(matched?.name ?? "");
    setConfig(matched?.config ?? DEFAULT_INK_PROFILE_CONFIG);
    setDirty(false);
    setError("");
    setStatus("");
  }

  async function refresh(reload = false) {
    if (!account) return;
    if (
      reload &&
      dirtyRef.current &&
      !window.confirm("放弃未保存的调整并重新载入？")
    ) {
      return;
    }
    if (reload) setBusy(true);
    try {
      const list = await fetchInkProfiles(account);
      if (isSameAccount(account)) {
        setProfiles(list);
        reconcileInkProfiles(list);
        setError("");
        if ((reload || !dirtyRef.current) && selected) {
          const current = list.find((p) => p.id === selected.id);
          setSelected(current ?? null);
          setName(current?.name ?? "");
          setConfig(current?.config ?? DEFAULT_INK_PROFILE_CONFIG);
          setDirty(false);
          setStatus("");
        }
      }
    } catch (e) {
      if (isSameAccount(account)) {
        setError(e instanceof Error ? e.message : "读取失败");
      }
    } finally {
      if (reload) setBusy(false);
    }
  }

  function apply(profile: InkProfile | null = selected, saved = false) {
    try {
      if (profile) selectInkProfile(profile);
      else clearInkProfileSelection();
      setStatus(
        saved ? "配置已保存到账号，并在本设备使用" : "本设备已选用配置",
      );
    } catch {
      setError(
        `${saved ? "配置已保存到账号，但" : ""}浏览器未能记住设备选择，请检查存储权限。`,
      );
    }
  }

  async function save(asNew: boolean) {
    if (!account) return;
    setBusy(true);
    setError("");
    try {
      const savedProfile = await saveInkProfileApi(
        account,
        { name, config },
        asNew ? undefined : selected?.id,
        selected?.revision,
      );
      if (!isSameAccount(account)) return;
      setProfiles((list) => [
        ...list.filter((item) => item.id !== savedProfile.id),
        savedProfile,
      ]);
      setSelected(savedProfile);
      setName(savedProfile.name);
      setDirty(false);
      setStatus("配置已保存到账号");
      apply(savedProfile, true);
    } catch (e) {
      if (isSameAccount(account)) {
        setError(e instanceof Error ? e.message : "保存失败，请重试");
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (
      !account ||
      !selected ||
      !window.confirm("删除这份配置？笔迹不会删除。")
    ) {
      return;
    }
    setBusy(true);
    try {
      await deleteInkProfileApi(account, selected.id);
      if (!isSameAccount(account)) return;
      const next = profiles.filter((p) => p.id !== selected.id);
      setProfiles(next);
      reconcileInkProfiles(next);
      setSelected(null);
      setName("");
      setConfig(DEFAULT_INK_PROFILE_CONFIG);
      setDirty(false);
      setStatus("配置已删除");
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  return {
    routes,
    device,
    account,
    profiles,
    selected,
    config,
    name,
    dirty,
    busy,
    loading,
    error,
    status,
    edit,
    rename,
    choose,
    refresh,
    apply,
    save,
    remove,
  };
}
