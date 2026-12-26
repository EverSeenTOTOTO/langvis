// 工具显式注册表（取代运行时 globby 发现 + 构建期 fetchEntries hack）：
// 新增工具目录时在此登记一行。rollup 经静态 import 自动追踪产物。
import Askuser from './AskUser';
import { config as AskuserConfig } from './AskUser/config';
import Bash from './Bash';
import { config as BashConfig } from './Bash/config';
import Callsubagents from './CallSubagents';
import { config as CallsubagentsConfig } from './CallSubagents/config';
import Documentarchive from './DocumentArchive';
import { config as DocumentarchiveConfig } from './DocumentArchive/config';
import Editfile from './EditFile';
import { config as EditfileConfig } from './EditFile/config';
import Readfile from './ReadFile';
import { config as ReadfileConfig } from './ReadFile/config';
import Linksextract from './LinksExtract';
import { config as LinksextractConfig } from './LinksExtract/config';
import Load from './Load';
import { config as LoadConfig } from './Load/config';
import Pdfextract from './PdfExtract';
import { config as PdfextractConfig } from './PdfExtract/config';
import Responseuser from './ResponseUser';
import { config as ResponseuserConfig } from './ResponseUser/config';
import Tasks from './Tasks';
import { config as TasksConfig } from './Tasks/config';
import Texttospeech from './TextToSpeech';
import { config as TexttospeechConfig } from './TextToSpeech/config';
import Speechtotext from './SpeechToText';
import { config as SpeechtotextConfig } from './SpeechToText/config';
import Webfetch from './WebFetch';
import { config as WebfetchConfig } from './WebFetch/config';
import Writefile from './WriteFile';
import { config as WritefileConfig } from './WriteFile/config';

// 数组顺序 = 同一组内进固定段的顺序(控制面在前,其后是编码核心、领域组)。
// 向量管线五个工具不再登记：归档走 DocumentArchive、检索走 bash，旧代码留到该变更 tech.md §11 第 4 步删。
export const TOOL_REGISTRY = [
  { clazz: Responseuser, config: ResponseuserConfig },
  { clazz: Askuser, config: AskuserConfig },
  { clazz: Load, config: LoadConfig },
  { clazz: Callsubagents, config: CallsubagentsConfig },
  { clazz: Bash, config: BashConfig },
  { clazz: Tasks, config: TasksConfig },
  { clazz: Readfile, config: ReadfileConfig },
  { clazz: Writefile, config: WritefileConfig },
  { clazz: Editfile, config: EditfileConfig },
  { clazz: Webfetch, config: WebfetchConfig },
  { clazz: Linksextract, config: LinksextractConfig },
  { clazz: Pdfextract, config: PdfextractConfig },
  { clazz: Documentarchive, config: DocumentarchiveConfig },
  { clazz: Texttospeech, config: TexttospeechConfig },
  { clazz: Speechtotext, config: SpeechtotextConfig },
];
