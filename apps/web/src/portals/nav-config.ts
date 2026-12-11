import type { AccountKind } from "@tutor/contract";
import {
  BookX,
  CheckSquare,
  ClipboardList,
  Database,
  FileBarChart2,
  FileDown,
  FolderOpen,
  LayoutDashboard,
  UserRoundCog,
  GraduationCap,
  History,
  Home,
  Library,
  type LucideIcon,
  NotebookPen,
  PlugZap,
  School,
  Settings,
  Settings2,
  Share2,
  Users,
} from "lucide-react";
import type { PortalView } from "@/features/runtime/portal-runtime";
import {
  type PortalCapability,
  type PortalId,
  portalCapabilitiesOf,
} from "./registry";
import { createPortalRoutes } from "./routes";

export interface ResolvedNavItem {
  readonly id: string;
  readonly to: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly group: string;
  readonly icon: LucideIcon;
  readonly matchPrefixes: readonly string[];
  readonly exactMatch?: boolean | undefined;
  readonly bottomTabOrder?: number | undefined;
  readonly chordKey?: string | undefined;
  readonly badgeCount?: number | undefined;
}

export interface ResolvedNavGroup {
  readonly label: string;
  readonly items: readonly ResolvedNavItem[];
}

interface RawNavSpec {
  readonly id: string;
  readonly view: PortalView;
  readonly pathKey: string;
  readonly label: string;
  readonly shortLabel?: string | undefined;
  readonly group: string;
  readonly icon: LucideIcon;
  readonly capability?: PortalCapability | undefined;
  readonly extraMatchSubpaths?: readonly string[] | undefined;
  readonly bottomTabOrder?: number | undefined;
  readonly chordKey?: string | undefined;
  /** 仅在独立个人门户学习视角主导航中展示（班级学生端设置由左下角身份区进入） */
  readonly personalLearningOnly?: boolean | undefined;
}

const RAW_NAV_SPECS: readonly RawNavSpec[] = [
  // ---- 学习视角（/s/* 与 /p/learn/*）----
  {
    id: "learn-home",
    view: "learning",
    pathKey: "home",
    label: "首页",
    group: "学习",
    icon: Home,
    bottomTabOrder: 1,
    chordKey: "h",
  },
  {
    id: "learn-assignments",
    view: "learning",
    pathKey: "assignments",
    label: "我的作业",
    shortLabel: "作业",
    group: "学习",
    icon: ClipboardList,
    capability: "assignments",
    bottomTabOrder: 2,
    chordKey: "a",
  },
  {
    id: "learn-courses",
    view: "learning",
    pathKey: "courses",
    label: "课程",
    group: "学习",
    icon: School,
    extraMatchSubpaths: ["lectures"],
    bottomTabOrder: 3,
    chordKey: "c",
  },
  {
    id: "learn-wrong",
    view: "learning",
    pathKey: "wrong",
    label: "错题本",
    group: "复盘",
    icon: BookX,
    bottomTabOrder: 4,
    chordKey: "w",
  },
  {
    id: "learn-records",
    view: "learning",
    pathKey: "records",
    label: "我的记录",
    shortLabel: "记录",
    group: "复盘",
    icon: History,
    extraMatchSubpaths: ["reports"],
    chordKey: "r",
  },
  {
    id: "learn-memos",
    view: "learning",
    pathKey: "memos",
    label: "随笔",
    group: "复盘",
    icon: NotebookPen,
    extraMatchSubpaths: ["notebook"],
    chordKey: "m",
  },
  {
    id: "learn-settings",
    view: "learning",
    pathKey: "settings",
    label: "设置",
    group: "复盘",
    icon: Settings2,
    personalLearningOnly: true,
  },

  // ---- 管理视角（/t/* 与 /p/manage/*）----
  {
    id: "manage-home",
    view: "management",
    pathKey: "home",
    label: "今日",
    group: "教学",
    icon: Home,
    capability: "assignments",
    bottomTabOrder: 1,
    chordKey: "h",
  },
  {
    id: "manage-library",
    view: "management",
    pathKey: "library",
    label: "资源库",
    group: "教学",
    icon: Library,
    extraMatchSubpaths: ["import"],
    bottomTabOrder: 1,
    chordKey: "l",
  },
  {
    id: "manage-shared",
    view: "management",
    pathKey: "shared",
    label: "共享资源",
    shortLabel: "共享",
    group: "教学",
    icon: Share2,
    chordKey: "s",
  },
  {
    id: "manage-courses",
    view: "management",
    pathKey: "courses",
    label: "课程",
    group: "教学",
    icon: GraduationCap,
    bottomTabOrder: 2,
    chordKey: "c",
  },
  {
    id: "manage-students",
    view: "management",
    pathKey: "students",
    label: "学生",
    group: "教学",
    icon: Users,
    capability: "members",
    bottomTabOrder: 3,
    chordKey: "u",
  },
  {
    id: "manage-assignments",
    view: "management",
    pathKey: "assignments",
    label: "作业",
    group: "教学",
    icon: ClipboardList,
    capability: "assignments",
    chordKey: "a",
  },
  {
    id: "manage-data",
    view: "management",
    pathKey: "data",
    label: "作答记录",
    shortLabel: "数据",
    group: "分析",
    icon: Database,
    extraMatchSubpaths: ["insights"],
    bottomTabOrder: 4,
    chordKey: "d",
  },
  {
    id: "manage-export",
    view: "management",
    pathKey: "export",
    label: "导出中心",
    shortLabel: "导出",
    group: "分析",
    icon: FileDown,
    chordKey: "e",
  },
  {
    id: "manage-connect",
    view: "management",
    pathKey: "connect",
    label: "连接 AI",
    group: "系统",
    icon: PlugZap,
    capability: "teacherAiConnections",
  },
  {
    id: "manage-settings",
    view: "management",
    pathKey: "settings",
    label: "设置",
    group: "系统",
    icon: Settings,
  },
] as const;

export interface ChordRouteSpec {
  readonly key: string;
  readonly label: string;
  readonly to: string;
  readonly icon: LucideIcon;
}

/**
 * 构建指定门户与视角的分组导航表（侧边栏、移动底栏、抽屉、面包屑与全局命令面板共用单源）。
 */
const ADMIN_NAV_GROUP: ResolvedNavGroup = {
  label: "系统",
  items: [
    {
      id: "admin-overview",
      to: "/a",
      label: "概览",
      shortLabel: "概览",
      group: "系统",
      icon: LayoutDashboard,
      matchPrefixes: ["/a"],
      exactMatch: true,
      bottomTabOrder: 1,
      chordKey: "o",
    },
    {
      id: "admin-teachers",
      to: "/a/teachers",
      label: "教师管理",
      shortLabel: "教师",
      group: "系统",
      icon: UserRoundCog,
      matchPrefixes: ["/a/teachers"],
      bottomTabOrder: 2,
      chordKey: "t",
    },
    {
      id: "admin-shared-files",
      to: "/a/shared-files",
      label: "共享文件",
      shortLabel: "共享",
      group: "系统",
      icon: FolderOpen,
      matchPrefixes: ["/a/shared-files"],
      bottomTabOrder: 3,
      chordKey: "f",
    },
  ],
};

export function buildPortalNavGroups(
  portal: PortalId,
  view: PortalView,
  accountKind: AccountKind,
  badges?: Readonly<Record<string, number | undefined>>,
): readonly ResolvedNavGroup[] {
  if (portal === "admin") {
    return [ADMIN_NAV_GROUP];
  }
  const routes = createPortalRoutes(portal);
  const capabilityPortal: PortalId =
    portal === "personal"
      ? view === "learning"
        ? "student"
        : "teacher"
      : portal;
  const capabilities = portalCapabilitiesOf(capabilityPortal, accountKind);
  const resolveUrl = view === "learning" ? routes.learning : routes.management;

  const filtered = RAW_NAV_SPECS.filter((spec) => {
    if (spec.view !== view) return false;
    if (spec.personalLearningOnly && portal !== "personal") return false;
    if (spec.capability && !capabilities[spec.capability]) return false;
    return true;
  });

  const groupMap = new Map<string, ResolvedNavItem[]>();
  for (const spec of filtered) {
    const to = resolveUrl(spec.pathKey);
    const prefixes = [
      to,
      ...(spec.extraMatchSubpaths ?? []).map((sub) => resolveUrl(sub)),
    ];
    const item: ResolvedNavItem = {
      id: spec.id,
      to,
      label: spec.label,
      shortLabel: spec.shortLabel ?? spec.label,
      group: spec.group,
      icon: spec.icon,
      matchPrefixes: prefixes,
      bottomTabOrder: spec.bottomTabOrder,
      chordKey: spec.chordKey,
      badgeCount: badges?.[spec.id],
    };
    const bucket = groupMap.get(spec.group);
    if (bucket) bucket.push(item);
    else groupMap.set(spec.group, [item]);
  }

  return Array.from(groupMap.entries()).map(([label, items]) => ({
    label,
    items,
  }));
}

/** 判断导航项在当前 pathname 下是否激活（支持二级详情与附属路径前缀高亮） */
export function isPortalNavItemActive(
  item: Pick<ResolvedNavItem, "matchPrefixes" | "exactMatch">,
  pathname: string,
): boolean {
  if (item.exactMatch) {
    return item.matchPrefixes.some((prefix) => pathname === prefix);
  }
  return item.matchPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/** 提取手机端底部 4-Tab 栏（最多 4 项，确保单手拇指热区 >= 44px） */
export function resolveBottomTabs(
  groups: readonly ResolvedNavGroup[],
): readonly ResolvedNavItem[] {
  const all = groups.flatMap((g) => g.items);
  const ordered = all
    .filter((item) => item.bottomTabOrder !== undefined)
    .sort((a, b) => (a.bottomTabOrder ?? 99) - (b.bottomTabOrder ?? 99));
  if (ordered.length >= 4) return ordered.slice(0, 4);
  const ids = new Set(ordered.map((it) => it.id));
  for (const item of all) {
    if (ordered.length >= 4) break;
    if (!ids.has(item.id)) {
      ordered.push(item);
      ids.add(item.id);
    }
  }
  return ordered;
}

/** 构建当前门户专属 `G + 字母` 双键序列跳转表与 `⌘K` 扩展直达项 */
export function buildPortalChordRoutes(
  portal: PortalId,
  view: PortalView,
  accountKind: AccountKind,
): readonly ChordRouteSpec[] {
  const groups = buildPortalNavGroups(portal, view, accountKind);
  const routes = createPortalRoutes(portal);
  const list: ChordRouteSpec[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      if (item.chordKey) {
        list.push({
          key: item.chordKey,
          label: item.label,
          to: item.to,
          icon: item.icon,
        });
      }
    }
  }
  if (view === "learning") {
    list.push({
      key: "p",
      label: "AI 学习报告",
      to: routes.learning("reports"),
      icon: FileBarChart2,
    });
  } else if (portal !== "admin") {
    list.push({
      key: "p",
      label: "待批主观题队列",
      to: routes.management("data/pending"),
      icon: CheckSquare,
    });
  }
  return list;
}

/** 解析顶栏面包屑（精确区分附属二级页如 AI 报告、讲义列表、偏好设置、连接 AI、手写手感） */
export function resolvePortalBreadcrumb(opts: {
  readonly pathname: string;
  readonly breadcrumbPrefix?: string | undefined;
  readonly currentGroupLabel?: string | undefined;
  readonly currentItemLabel?: string | undefined;
  readonly fallbackPageTitle: string;
}): { readonly group?: string | undefined; readonly label: string } {
  const {
    pathname,
    breadcrumbPrefix,
    currentGroupLabel,
    currentItemLabel,
    fallbackPageTitle,
  } = opts;
  const clean = pathname.replace(/\/+$/, "") || "/";

  if (/^\/(?:t|p\/manage)\/data\/pending(?:\/|$)/.test(clean)) {
    return { group: breadcrumbPrefix ?? "分析", label: "待批队列" };
  }
  if (/^\/(?:s|p\/learn)\/reports(?:\/|$)/.test(clean)) {
    return { group: breadcrumbPrefix ?? "复盘", label: "AI 报告" };
  }
  if (/^\/(?:s|p\/learn)\/lectures$/.test(clean)) {
    return { group: breadcrumbPrefix ?? "学习", label: "讲义" };
  }
  if (/^\/(?:s|p\/learn)\/lectures\/[^/]+\/lesson$/.test(clean)) {
    return { group: breadcrumbPrefix ?? "学习", label: "讲练详情" };
  }
  if (/\/settings\/ai(?:\/|$)/.test(clean)) {
    return { group: breadcrumbPrefix ?? "设置", label: "连接 AI" };
  }
  if (/\/(?:settings\/)?ink-feel(?:\/|$)/.test(clean)) {
    return { group: breadcrumbPrefix ?? "设置", label: "手写手感" };
  }
  if (/^\/(?:s|p\/learn)\/settings$/.test(clean)) {
    return { group: breadcrumbPrefix ?? "设置", label: "偏好设置" };
  }

  return {
    group: breadcrumbPrefix ?? currentGroupLabel,
    label: currentItemLabel ?? fallbackPageTitle,
  };
}
