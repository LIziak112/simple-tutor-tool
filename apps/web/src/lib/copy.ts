/**
 * 剪贴板复制降级工具 + 全站人话化微文案字典（UI v11 Wave 4 收官基准 + PR-9 防误触护栏）。
 *
 * 1. `copyText` / `copyPngBlobToClipboard`：在非 HTTPS 内网 / IP 部署环境下提供诚实降级；
 * 2. `UI_COPY`：集中收口四端门户（学生 / 教师 / 个人学习 / 系统管理）核心微文案，
 *    将底层工程术语统一转化为师生自然易懂的教学语言；协议级参数仅保留在可折叠排障详情内。
 */

export const UI_COPY = {
  auth: {
    homeTitle: "选择你的进入方式",
    homeSubtitle: "安静专注的纸墨学习工作区与教研批改平台。",
    studentEntryLabel: "班级学生",
    studentEntryHint: "使用老师分发的账号或专属免密链接进入课程与作业",
    teacherEntryLabel: "授课教师",
    teacherEntryHint: "管理讲义题库、布置作业、批改手写主观题与导出学情",
    personalEntryLabel: "个人自学",
    personalEntryHint: "同一账号自由切换专注刷题视角与个人题库管理视角",
    adminEntryLabel: "系统管理",
    adminEntryHint: "管理全站教师账号、注册准入开关与共享资源目录",
    linkInvalidHelp: "专属登录链接已失效或已被更新，请联系老师重新发送链接。",
    setupWelcome: "创建首个管理员与教师账号，初始化本地教学工作区。",
  },
  commandPalette: {
    dialogTitle: "全局搜索与快速跳转",
    dialogDescription: "输入页面名称、拼音首字母或操作指令即可直达",
    learningPlaceholder: "搜索课程、错题本、随手记或切换外观皮肤…",
    managementPlaceholder: "搜索资源库、课程、待批队列或切换外观皮肤…",
    adminPlaceholder: "搜索管理概览、教师账号、共享目录或切换外观皮肤…",
    emptyResult: "未找到匹配的页面或操作指令",
    openMemoAction: "新建随手记（断网自动暂存本机）",
    toggleSidebarAction: "折叠 / 展开左侧导航栏",
    openShortcutsAction: "查看快捷键速查表",
    footerLeft: "↑↓ 选择 · ↵ 直达 · Esc 关闭",
    footerRight: "G + 字母 快速跳转 · ? 快捷键速查",
  },
  shortcuts: {
    dialogTitle: "快捷键速查",
    learningSubtitle: "在非输入框焦点下直接按键触发，专注做题不离键盘。",
    managementSubtitle: "在非输入框焦点下直接按键触发，减少鼠标往返点击。",
    globalGroupTitle: "全局与工作区热键",
    chordGroupTitle: "G + 字母 快速跳转",
    openCommandPalette: "打开全局搜索与快速跳转",
    openQuickMemo: "打开随手记快速记录",
    toggleSidebar: "折叠 / 展开桌面左侧导航栏",
    openCheatSheet: "打开快捷键速查表",
    focusCabinKeys: "专注作答：切题 / 选答案 / 提交",
    gradingQueueKeys: "待批队列：判对 / 判错 / 清空 / 切题",
  },
  selectionTutor: {
    toolbarLabel: "划词伴学工具条",
    askAi: "追问 AI",
    quoteMemo: "摘录随笔",
    excerptRegionLabel: "题面摘录提示",
    excerptBannerTitle: "已摘录题面片段（可对照下方提示或手写演算）",
  },
  focusCabin: {
    loadingPractice: "正在准备练习工作区…",
    loadingLesson: "正在准备互动讲练工作区…",
    draftSavedLocal: "草稿已自动保存在本机",
    draftSynced: "作答与手写笔迹已同步保存",
    feedbackLockedHint: "本卷已有题目提交，反馈节奏已固定；仍可随时切换单题或列表布局。",
    inkSurfaceNote: "深色外观下手写演算区自动保持柔和护眼纸底",
  },
  attemptGuards: {
    submitConfirmTitle: "交卷前请确认",
    returnToCheckAction: "返回检查",
    confirmSubmitAction: "确认交卷",
    submittingAction: "正在交卷…",
    submitButtonLabel: "交卷",
    unansweredCountPrefix: "还有 ",
    unansweredCountSuffix: " 道题未作答。",
    submitFailureFallback: "交卷请求失败，请重试。",
    draftFlushRequiredError: "请先填写答案或完成草稿保存后再交卷。",
    questionUpdatedInvalidatedError:
      "题目内容已更新，旧版待交记录已失效，请确认当前答案后重新提交。",
  },
  blockBoundary: {
    degradedTitle: "该内容块显示异常",
    degradedHint:
      "当前题块排版出现异常，已自动隔离保护；试卷其余题目可继续正常作答。",
    retryAction: "重试显示",
  },
  memoGuards: {
    deleteConfirmHint: "确认删除这条随笔吗？删除后不可恢复。",
    confirmDeleteAction: "确认删除",
    cancelDeleteAction: "取消",
    discardInkTitle: "手写随笔尚未保存",
    discardInkHint: "现在关闭将丢失当前纸面上的手写笔迹，确认放弃吗？",
    confirmDiscardInkAction: "放弃手写",
    continueWritingAction: "继续书写",
  },
  studentLinkGuards: {
    dailyActionsGroupLabel: "日常教学操作",
    highRiskGroupLabel: "凭据重置操作",
    resetLinkButton: "重置链接",
    confirmResetTitlePrefix: "确认重置「",
    confirmResetTitleSuffix: "」的专属链接？",
    confirmResetWarning:
      "重置后，学生平板或浏览器中原先收藏的专属登录链接将立即失效，需将新生成的链接重新发送给学生。",
    confirmResetAction: "确认重置链接",
    cancelResetAction: "取消",
    resetSuccessDescription: "旧链接已立即失效，请把新链接发给学生（也可直接复制）。",
  },
  aiCompanion: {
    cognitiveCenterTitle: "AI 伴学与学习记忆",
    cognitiveCenterSubtitle:
      "集中查看与整理你的学习薄弱点记忆和 AI 伴学对话记录，支持随时修订或撤销删除。",
    companionQueueTitle: "AI 伴学提问记录",
    memorySaved: "已保存学习记忆修订",
    memoryDeleted: "已删除该条学习记忆",
    memoryRestored: "已撤销删除并恢复学习记忆",
    mcpAddressLabel: "MCP 连接地址",
    mcpAdvancedSummary: "高级连接参数与排障说明",
  },
  courseWorkbench: {
    studentShelfOverflowTitle: "常学课程",
    studentShelfDefaultTitle: "我的课程",
    studentPinnedBadge: "常学",
    teacherPinnedBadge: "常带",
    studentCoursesSubtitle:
      "按学科或关键词快速定位课程，星标置顶的课程将优先固定在首页常学区。",
    emptyFilteredStudentTitle: "没有匹配的课程",
    emptyFilteredTeacherTitle: "没有匹配的班级课程",
    emptyFilteredDescription: "试试更换关键词或重置当前筛选条件。",
    resetFiltersAction: "重置筛选",
    clearSearchLabel: "清空搜索",
    subjectFilterGroupLabel: "学科筛选",
    statusFilterGroupLabel: "课程状态筛选",
  },
  wrongBook: {
    summary: "复习进度随已公布的作答更新，已攻克的题也可以随时回看。",
    guidance: "看过提示后做对的题仍需复习。请试着不看提示独立作答。",
    emptyPending: "所有已公布的错题都已移入「已攻克」，可以随时回看。",
    ambiguous: "这些题在不同单元里有相同题号，暂时无法准确组卷。请先选择其他题目。",
  },
  assignmentSeal: {
    open: "结束延期窗口",
    confirm: "确认封存",
    caution: "确认后，过期未交的学生将按现有作答交卷，未开始的按白卷交卷。封存后无法恢复作答或再延期。",
    unaffected: "仍在延期内或尚未到期的学生可以继续作答，已交卷的记录不变。",
    empty: "目前没有过期未交的学生，无需封存。",
    stale: "作业状态已变化，请重新预览人数后再确认。",
    conflict: "本次请求与先前的操作不一致，请重新预览后再确认。",
    unknown: "暂时没有收到封存结果。重试会核对原请求，不会重复封存。",
    retry: "重试封存",
    refresh: "重新预览",
  },
  teacherWorkbench: {
    deskTitle: "今日教学台",
    deskPendingSubtitleSuffix: " 题待批主观作答，建议优先完成红笔批改。",
    deskClearSubtitle: "待批主观题已清空，可以按班级查看学情或准备下一讲材料。",
    redPenLabel: "红笔批改工作台",
    redPenPrimaryCta: "立即进入红笔批改",
    redPenQueueCta: "查看待批队列",
    redPenClearTitle: "今日待批主观题已全部处理",
    redPenDescription:
      "支持手写批注、快捷评语与判分实时同步，批改结果即时更新错题本与学情统计。",
    quickCommentGroupLabel: "快捷批改评语",
    quickCommentStepComplete: "步骤完整",
    quickCommentCalcSlip: "计算粗心",
    quickCommentFormulaMisuse: "公式误用",
    quickCommentMissingUnit: "漏写单位",
    quickCommentLogicDrift: "思路偏差",
    authoringTitle: "题目与配图草稿台",
    authoringSubtitle:
      "独立编写题干 Markdown 与手绘配图草稿，不影响线上在授课程与学生作答记录。",
    inkFeelLabTitle: "手写笔触与防误触调校",
    inkFeelLabDescription:
      "支持手写笔压感采样、手掌防误触、整笔擦除与多步撤销重做。",
    inkStrokeVersionPrefix: "第",
    inkStrokeVersionSuffix: "版",
    learningPackPrivacyHint:
      "开启学生姓名脱敏后，导出包内自动替换为匿名编号，保护学生隐私。",
  },
  adminPortal: {
    overviewSubtitle:
      "管理端只管教师账号、注册准入开关与共享目录，不触碰任何老师的题库、课程与学生隐私数据。",
    teacherRegOpenHint: "当前允许新教师在登录页自助注册教学账号",
    teacherRegClosedHint: "仅管理员可在「教师管理」手动创建账号",
    personalInviteDescription:
      "配置邀请码后，自学者可在登录页凭邀请码自助注册（同一账号兼具专注做题视角与题库管理视角）；关闭后仅暂停新注册，已注册账号不受影响。",
    sharedFilesDescription:
      "全站共享目录内的讲义与练习文件一览；管理员可清理任意在线发布或直接放入服务器的本地文件。",
  },
  devicesAndBackup: {
    deviceScopeHint:
      "设备名称仅用于帮助你辨认常用浏览器，不代表硬件绑定。清理浏览器数据或更换浏览器时会生成新记录。",
    backupSafetyHint:
      "下载前会先拍摄当前时刻的数据库快照，备份内容始终为下载时的最新数据。",
    restoreDeletionHint:
      "已永久删除的记录不会因恢复而重新出现；完成后可能需要重新登录。",
  },
  oneTimeDialog: {
    copiedSuccess: "已复制",
    copiedFallback: "复制失败，请长按上方内容手动复制",
    doneAction: "完成",
  },
} as const;

export const TEACHER_QUICK_COMMENT_TAGS: readonly string[] = [
  UI_COPY.teacherWorkbench.quickCommentStepComplete,
  UI_COPY.teacherWorkbench.quickCommentCalcSlip,
  UI_COPY.teacherWorkbench.quickCommentFormulaMisuse,
  UI_COPY.teacherWorkbench.quickCommentMissingUnit,
  UI_COPY.teacherWorkbench.quickCommentLogicDrift,
];

export function formatAttemptSubmitConfirmSummary(
  unansweredCount: number,
): string | null {
  if (unansweredCount <= 0) return null;
  return `${UI_COPY.attemptGuards.unansweredCountPrefix}${unansweredCount}${UI_COPY.attemptGuards.unansweredCountSuffix}`;
}

export function formatAttemptSubmitConfirmDetail(
  unansweredQuestionNos: readonly number[],
  flaggedQuestionNos: readonly number[],
): string {
  const parts: string[] = [];
  if (unansweredQuestionNos.length > 0) {
    parts.push(`第 ${unansweredQuestionNos.join("、")} 题尚未作答`);
  }
  if (flaggedQuestionNos.length > 0) {
    parts.push(`第 ${flaggedQuestionNos.join("、")} 题标为待检查`);
  }
  return `${parts.join("，")}，确认现在交卷吗？`;
}

/** 禁止直接裸露给普通师生的底层工程黑话正则表（供测试门禁自动巡检） */
export const FORBIDDEN_UI_JARGON_PATTERNS: readonly RegExp[] = [
  /Plane\s*[123]/i,
  /平面\s*[123]/,
  /cognitive\.db/i,
  /authority\.db/i,
  /annotation\.db/i,
  /旁路追问/,
  /\/btw\b/i,
  /删除墓碑|橡皮擦墓碑|墓碑/,
  /幂等/,
  /\bCAS\b/,
  /Authoring Studio/i,
  /删除账本/,
];

export function hasRawEngineeringJargon(text: string): boolean {
  return FORBIDDEN_UI_JARGON_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 复制文本到剪贴板，带 HTTP 环境降级。
 * navigator.clipboard 仅在安全上下文（https / localhost）可用；本工具常部署在
 * 公网 IP + HTTP（§5.10 备案前临时方案），必须降级到隐藏 textarea + execCommand。
 * 返回是否复制成功，调用方据此提示「已复制」或「复制失败，请手动复制」。
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒等：继续走降级路径
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 把 PNG Blob 写入剪贴板（合成图「复制图片」辅助出口，T6R.19）：
 * navigator.clipboard.write + ClipboardItem 仅安全上下文（HTTPS/localhost）
 * 且浏览器支持时可用——任一不可用或写入被拒都返回 false（调用方提示改用
 * 下载文件，绝不显示「已复制」）。与 copyText 的降级纪律同口径。
 */
export async function copyPngBlobToClipboard(blob: Blob): Promise<boolean> {
  const clipboard = (
    navigator as {
      clipboard?: { write?: (items: unknown[]) => Promise<void> };
    }
  ).clipboard;
  const ClipboardItemCtor = (
    globalThis as {
      ClipboardItem?: new (
        items: Record<string, Blob | Promise<Blob>>,
      ) => unknown;
    }
  ).ClipboardItem;
  if (clipboard?.write === undefined || ClipboardItemCtor === undefined) {
    return false;
  }
  try {
    await clipboard.write([
      new ClipboardItemCtor({ "image/png": Promise.resolve(blob) }),
    ]);
    return true;
  } catch {
    return false;
  }
}
