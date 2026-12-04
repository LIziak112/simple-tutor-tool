import type Database from 'better-sqlite3';
import type { Clock } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';

export interface McpContentDeps {
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly blobDir: string;
}

export type Guard = (operation: () => Record<string, unknown> | Promise<Record<string, unknown>>) => Promise<{
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;
