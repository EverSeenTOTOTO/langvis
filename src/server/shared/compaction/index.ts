// compaction 共享内核：compact 原语 + summary 行内容拼装 + 执行账本。纯算法、无状态、不认识任何域；Prompt / LLM 端口由调用方注入。
export { buildLedger } from './ledger';
export { compact, type CompactOptions } from './compactor';
export {
  buildSummaryContent,
  verbatimAsks,
  ASK_CAP_CHARS,
  ASKS_TOTAL_CAP_CHARS,
} from './summary';
