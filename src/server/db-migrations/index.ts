import { BaselineSchema1788134400001 } from './1788134400001-BaselineSchema';
import { RestoreAuthUniqueIndexes1788134400002 } from './1788134400002-RestoreAuthUniqueIndexes';
import { MessageSeq1788134400003 } from './1788134400003-MessageSeq';
import { ConversationEvents1788134400004 } from './1788134400004-ConversationEvents';
import { DropLegacyTables1788134400005 } from './1788134400005-DropLegacyTables';

// app 迁移链——auth 4 条由 better-auth submodule 提供，在 datasource-options 里
// 拼在 authMigrations 之后。新增迁移 append 进此数组（时间戳递增）。
export const appMigrations = [
  BaselineSchema1788134400001,
  RestoreAuthUniqueIndexes1788134400002,
  MessageSeq1788134400003,
  ConversationEvents1788134400004,
  DropLegacyTables1788134400005,
];
