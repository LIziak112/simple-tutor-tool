import { z } from "zod";

/**
 * 备份与恢复 API 契约（T4.5 起为权威定义，依据 Phase4 清单 §2 D20/D21 与 §4 T4.5）：
 * 快照列表、恢复请求（multipart）与恢复摘要的 data 部分；错误码。
 *
 * 口径（D20 备份范围，用户定）：
 * - 备份 = 四库一致快照（Kernel / Annotation / Cognitive / Authority）+ blobs/（笔迹）+
 *   shared/（共享发布）+ 有效 secret.key，排除 backups/ 自身；
 * - 启动、每 24h、下载与恢复前均创建完整 ZIP，保留最近 14 份；
 * - 备份/恢复是**整库操作**：多教师共存一个库（D14 一生一师但同库），
 *   主机指定的有效管理员才可查看快照、下载或恢复，恢复仍需登录密码（D21）。
 *
 * 恢复安全（D21，用户定）：
 * - 恢复请求必须带**登录密码**（multipart 的 password 字段），服务端 scrypt 校验，
 *   错误密码 → 403 BACKUP_INVALID_PASSWORD；
 * - 仅接受同实例、同密钥签名的 v3 归档，不兼容旧版 tutor.db 压缩包；
 * - 先验证路径、清单哈希、体积与 SQLite 完整性，再保存恢复前快照，
 *   在维护窗口中协调替换三库与附件。Authority 在线删除账本与运行密钥不被覆盖；
 *   永久删除须重放，自动回滚失败则保持实例暂停；
 * - 恢复后以**恢复库中的会话**为准：当前登录会话可能失效，属预期——
 *   响应携带 sessionWarning=true，UI 据此提示重新登录。
 *
 * 下载响应（GET /api/teacher/backup/download）是 zip 文件直出、无 JSON schema，
 * 响应头约定（与 /export/learning-pack 同模式）：
 * - content-type: application/zip；
 * - content-disposition: attachment; filename="ownclass-<UTC timestamp>-<UUID>.zip"；
 * - cache-control: no-store；
 * - zip 内包含 kernel.db、annotation.db、cognitive.db、authority.db、secret.key、
 *   manifest.json、manifest.hmac 与存在的 blobs/**、shared/**。
 *
 * 恢复请求（POST /api/teacher/backup/restore）为 multipart/form-data（与笔迹上传同模式）：
 * - 字段 zip：File（备份 zip 全量字节）；
 * - 字段 password：string（当前教师登录密码，非空）。
 * hc RPC 对 multipart 路由推断不出 form 入参类型，前端用同构 fetch 直调
 * （见 apps/web/src/lib/api.ts），本文件仍权威定义响应 data 与错误码。
 */

/** 备份上传体积上限（zip 文件本身）：256 MB（一对一自部署规模留足余量） */
export const BACKUP_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

/**
 * multipart 整包 body 预检上限（content-length 比较，app.ts 路由前置中间件）：
 * zip 上限 + boundary/头部等开销余量 1 MB。
 */
export const BACKUP_UPLOAD_BODY_LIMIT = BACKUP_MAX_UPLOAD_BYTES + 1024 * 1024;

/** 快照保留份数（超出删最旧；启动 + 每 24h + 下载兜底 + 恢复前保险共用同一轮转） */
export const BACKUP_KEEP_COUNT = 14;

/** 旧版 DB 快照名，仅供历史格式识别；v3 热恢复不接受该格式。 */
export const BACKUP_SNAPSHOT_NAME_PATTERN = /^tutor-\d{8}-\d{6}(-\d+)?\.db$/;

// ---------- 快照列表 ----------

/** 最近快照项（GET /api/teacher/backup/snapshots 的 data 元素） */
export const backupSnapshotSchema = z.object({
  /** 文件名（tutor-YYYYMMDD-HHMMSS.db） */
  filename: z.string().min(1),
  /** 快照创建时间（文件 mtime，UTC ISO 字符串） */
  createdAt: z.string().min(1),
  /** 文件大小（字节） */
  sizeBytes: z.number().int().min(0),
});

/** 快照列表响应 data（按创建时间倒序，最多 BACKUP_KEEP_COUNT 个） */
export const backupSnapshotListDataSchema = z.object({
  snapshots: z.array(backupSnapshotSchema),
});

// ---------- 恢复摘要 ----------

/**
 * 恢复响应 data（POST /api/teacher/backup/restore）。
 * restoredFiles = 实际写入的三库与 blobs/shared 文件数，不含 Authority 与密钥。
 * snapshotTime = 已验签清单中的 UTC ISO 快照时间。
 */
export const backupRestoreResultSchema = z.object({
  /** v3 主库归档名称 kernel.db */
  dbFilename: z.string().min(1),
  /** 已验签清单中的 UTC ISO 时间；nullable 保留客户端兼容 */
  snapshotTime: z.string().nullable(),
  /** 实际恢复三库与 blobs/shared 的文件总数 */
  restoredFiles: z.number().int().min(1),
  /** 当前登录会话可能已失效（恢复库中的会话为准）——UI 据此提示重新登录 */
  sessionWarning: z.literal(true),
});

// ---------- 错误码 ----------

export const BACKUP_OPERATOR_REQUIRED = "BACKUP_OPERATOR_REQUIRED";

/**
 * 备份相关错误码（鉴权 401 见 auth.ts）：
 * - BACKUP_OPERATOR_REQUIRED：当前会话无整站备份权限（403）；
 * - BACKUP_INVALID_PASSWORD：恢复时登录密码不正确（403，D21）；
 * - BACKUP_ZIP_INVALID：zip 损坏 / 结构不符（400，中文说明缺什么——必备 db 文件、
 *   顶层只允许 db / blobs / shared / secret.key，禁路径穿越与 backups/ 覆写）；
 * - BACKUP_TOO_LARGE：恢复上传或 ZIP 展开预算超限（413）；
 * - BACKUP_ROLLBACK_FAILED：自动回滚未完成，保留旧数据暂存目录并保持数据库关闭（500）；
 * - BACKUP_RESTORE_FAILED：暂存时数据连接已被另一恢复替换（409），或替换 DATA_DIR 失败（500，响应说明是否已回滚）。
 */
export const backupErrorCodeSchema = z.enum([
  BACKUP_OPERATOR_REQUIRED,
  "BACKUP_INVALID_PASSWORD",
  "BACKUP_ZIP_INVALID",
  "BACKUP_TOO_LARGE",
  "BACKUP_RESTORE_FAILED",
  "BACKUP_ROLLBACK_FAILED",
]);

// ---------- 具体化的成功壳 ----------

/** 在本文件内把成功响应壳的 data 具体化（不从 index.ts 导入，避免循环依赖） */
function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

export const backupSnapshotListOkSchema = apiOkExtend(
  backupSnapshotListDataSchema,
);
export const backupRestoreOkSchema = apiOkExtend(backupRestoreResultSchema);

// ---------- 推断类型导出 ----------

export type BackupSnapshot = z.infer<typeof backupSnapshotSchema>;
export type BackupSnapshotList = z.infer<typeof backupSnapshotListDataSchema>;
export type BackupRestoreResult = z.infer<typeof backupRestoreResultSchema>;
