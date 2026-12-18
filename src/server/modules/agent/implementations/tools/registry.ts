// 工具显式注册表（取代运行时 globby 发现 + 构建期 fetchEntries hack）：
// 新增工具目录时在此登记一行。rollup 经静态 import 自动追踪产物。
import Askuser from './AskUser';
import { config as AskuserConfig } from './AskUser/config';
import Bash from './Bash';
import { config as BashConfig } from './Bash/config';
import Callsubagents from './CallSubagents';
import { config as CallsubagentsConfig } from './CallSubagents/config';
import Contentchunk from './ContentChunk';
import { config as ContentchunkConfig } from './ContentChunk/config';
import Documentmetadataextract from './DocumentMetadataExtract';
import { config as DocumentmetadataextractConfig } from './DocumentMetadataExtract/config';
import Documentsearch from './DocumentSearch';
import { config as DocumentsearchConfig } from './DocumentSearch/config';
import Documentstore from './DocumentStore';
import { config as DocumentstoreConfig } from './DocumentStore/config';
import Embeddinggenerate from './EmbeddingGenerate';
import { config as EmbeddinggenerateConfig } from './EmbeddingGenerate/config';
import Fileedit from './FileEdit';
import { config as FileeditConfig } from './FileEdit/config';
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
export const TOOL_REGISTRY = [
  { clazz: Responseuser, config: ResponseuserConfig },
  { clazz: Askuser, config: AskuserConfig },
  { clazz: Load, config: LoadConfig },
  { clazz: Callsubagents, config: CallsubagentsConfig },
  { clazz: Bash, config: BashConfig },
  { clazz: Tasks, config: TasksConfig },
  { clazz: Readfile, config: ReadfileConfig },
  { clazz: Writefile, config: WritefileConfig },
  { clazz: Fileedit, config: FileeditConfig },
  { clazz: Webfetch, config: WebfetchConfig },
  { clazz: Linksextract, config: LinksextractConfig },
  { clazz: Pdfextract, config: PdfextractConfig },
  { clazz: Documentstore, config: DocumentstoreConfig },
  { clazz: Documentsearch, config: DocumentsearchConfig },
  { clazz: Documentmetadataextract, config: DocumentmetadataextractConfig },
  { clazz: Contentchunk, config: ContentchunkConfig },
  { clazz: Embeddinggenerate, config: EmbeddinggenerateConfig },
  { clazz: Texttospeech, config: TexttospeechConfig },
  { clazz: Speechtotext, config: SpeechtotextConfig },
];
