import type { AiTaskPublic } from "@tutor/contract";

/** 助教任务处理状态短文案（队列项、题卡助教记录与教师端详情抽屉共用；完整状态说明见 AiConversationPanel） */
export function aiTaskStatusLabelOf(status: AiTaskPublic["status"]): string {
  switch (status) {
    case "created":
      return "待领取";
    case "dispatching":
      return "发送中";
    case "uncertain":
      return "待确认";
    case "claimed":
      return "处理中";
    case "replied":
      return "已回复";
    case "paused":
      return "已暂停";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}
