import { BaselineSchema1788134400001 } from './1788134400001-BaselineSchema';
import { RestoreAuthUniqueIndexes1788134400002 } from './1788134400002-RestoreAuthUniqueIndexes';
import { MessageSeq1788134400003 } from './1788134400003-MessageSeq';
import { ConversationEvents1788134400004 } from './1788134400004-ConversationEvents';
import { DropLegacyTables1788134400005 } from './1788134400005-DropLegacyTables';
import { Jobs1788134400006 } from './1788134400006-Jobs';
import { JobsFlip1788134400007 } from './1788134400007-JobsFlip';
import { JobsQueue1788134400008 } from './1788134400008-JobsQueue';
import { AppClock1788134400009 } from './1788134400009-AppClock';
import { JobsActiveGuards1788134400010 } from './1788134400010-JobsActiveGuards';
import { DropGroups1788134400011 } from './1788134400011-DropGroups';
import { EmailMessageIdUnique1788134400012 } from './1788134400012-EmailMessageIdUnique';
import { Observability1788134400013 } from './1788134400013-Observability';
import { ObservabilityUserIds1788134400014 } from './1788134400014-ObservabilityUserIds';
import { ObservabilitySwitch1788134400015 } from './1788134400015-ObservabilitySwitch';
import { DropDocumentTables1788134400016 } from './1788134400016-DropDocumentTables';

// app 迁移链——auth 4 条由 better-auth submodule 提供，在 datasource-options 里
// 拼在 authMigrations 之后。新增迁移 append 进此数组（时间戳递增）。
export const appMigrations = [
  BaselineSchema1788134400001,
  RestoreAuthUniqueIndexes1788134400002,
  MessageSeq1788134400003,
  ConversationEvents1788134400004,
  DropLegacyTables1788134400005,
  Jobs1788134400006,
  JobsFlip1788134400007,
  JobsQueue1788134400008,
  AppClock1788134400009,
  JobsActiveGuards1788134400010,
  DropGroups1788134400011,
  EmailMessageIdUnique1788134400012,
  Observability1788134400013,
  ObservabilityUserIds1788134400014,
  ObservabilitySwitch1788134400015,
  DropDocumentTables1788134400016,
];
