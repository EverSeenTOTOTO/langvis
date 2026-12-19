import type { ContextConfig } from './fragment';

// 上下文预算的唯一入口：全部从模型窗口推导，用户不必配置任何阈值。比例是定值，绝对值随窗口伸缩并夹在合理区间——
// 同一个「8000 字符」的上限在 1M 窗口里微不足道，在 8k 窗口里就是整个窗口。配置里显式给了的量（阈值比例、工具产出的字符上限）优先。

/** 阈值到窗口之间至少留这么多：模型这一步的输出加一条工具结果。 */
const STEP_HEADROOM_TOKENS = 2000;
/** 窗口未知时的推导基准：压缩在窗口未知时本来就不开，只有写入限流与 summary 的上限还要用。 */
const NOMINAL_WINDOW_TOKENS = 32_000;

const THRESHOLD_RATIO = 0.8;
const THRESHOLD_FLOOR_RATIO = 0.5;
const KEEP_RATIO = 0.25;
const KEPT_RATIO = 0.1;
const TOOL_OUTPUT_RATIO = 0.04;
const ASK_RATIO = 0.01;
const ASKS_TOTAL_RATIO = 0.05;
const SNAPSHOT_RATIO = 0.04;
const COMPACT_BUDGET_RATIO = 0.75;
const COOLDOWN_ROWS = 8;
const COOLDOWN_RATIO = 0.05;
/** 窗口小于这个数的会话，执行账本各项上限减半。 */
const SMALL_WINDOW_TOKENS = 64_000;

export interface LedgerCaps {
  filePaths: number;
  failedCommands: number;
  otherTools: number;
}

export const LEDGER_CAPS: LedgerCaps = {
  filePaths: 40,
  failedCommands: 15,
  otherTools: 12,
};

export interface ContextBudget {
  /** 模型窗口（token）；缺省 = 未知，压缩关闭。 */
  windowTokens: number | undefined;
  /** 视图超过它就压缩；缺省 = 压缩关闭（窗口未知，或 context 配成 null）。 */
  thresholdTokens: number | undefined;
  /** 压缩后尽量逐字留下的近期范围。 */
  keepTokens: number;
  /** 保留区（已加载资源全文）的预算。 */
  keptTokens: number;
  /** 写入限时流：单条工具结果的 token 上限；配置里给了字符上限时改按字符判定。两者皆缺省 = 不限流。 */
  toolOutputTokens: number | undefined;
  toolOutputCapChars: number | undefined;
  /** 落盘之后桩里保留的预览长度（字符）。 */
  stubPreviewChars: number;
  /** summary 行里用户提问原文的上限：单条 / 整段。 */
  askTokens: number;
  asksTotalTokens: number;
  /** 快照的长度上限，写进快照 prompt。 */
  snapshotTokens: number;
  ledger: LedgerCaps;
  /** 压缩失败后的冷却：日志再长这么多行、或视图再长这么多 token，先到为准才重试。 */
  cooldownRows: number;
  cooldownTokens: number;
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(Math.max(n, lo), hi);

export function contextBudget(
  contextSize: number | undefined,
  cfg?: ContextConfig | null,
): ContextBudget {
  const off = cfg === null;
  // 窗口未知(undefined / 0 / 非法值)→ 压缩关闭,其余按名义窗口推导;注册表对缺 contextSize 的模型给 0
  const windowTokens =
    contextSize !== undefined && contextSize > 0 ? contextSize : undefined;
  const w = windowTokens ?? NOMINAL_WINDOW_TOKENS;
  const toolOutputTokens = clamp(
    Math.round(w * TOOL_OUTPUT_RATIO),
    600,
    12_000,
  );
  return {
    windowTokens,
    thresholdTokens:
      off || windowTokens === undefined
        ? undefined
        : thresholdTokens(windowTokens, cfg?.threshold),
    keepTokens: Math.round(w * KEEP_RATIO),
    keptTokens: clamp(Math.round(w * KEPT_RATIO), 300, 12_000),
    toolOutputTokens: off ? undefined : toolOutputTokens,
    toolOutputCapChars: off ? undefined : cfg?.toolOutputCap,
    stubPreviewChars: clamp(Math.round(toolOutputTokens * 0.75), 200, 6000),
    askTokens: clamp(Math.round(w * ASK_RATIO), 200, 2000),
    asksTotalTokens: clamp(Math.round(w * ASKS_TOTAL_RATIO), 500, 8000),
    snapshotTokens: clamp(Math.round(w * SNAPSHOT_RATIO), 300, 2000),
    ledger:
      w < SMALL_WINDOW_TOKENS
        ? {
            filePaths: Math.floor(LEDGER_CAPS.filePaths / 2),
            failedCommands: Math.floor(LEDGER_CAPS.failedCommands / 2),
            otherTools: Math.floor(LEDGER_CAPS.otherTools / 2),
          }
        : LEDGER_CAPS,
    cooldownRows: COOLDOWN_ROWS,
    cooldownTokens: Math.round(w * COOLDOWN_RATIO),
  };
}

/** 阈值：窗口的八成，且给一步产出留出固定余量，不低于一半。配置里给了比例就直接乘。 */
function thresholdTokens(windowTokens: number, ratio?: number): number {
  if (ratio !== undefined) return Math.round(windowTokens * ratio);
  const ratioTokens = Math.round(windowTokens * THRESHOLD_RATIO);
  const headroomTokens = windowTokens - STEP_HEADROOM_TOKENS;
  return Math.max(
    Math.min(ratioTokens, headroomTokens),
    Math.round(windowTokens * THRESHOLD_FLOOR_RATIO),
  );
}

/** 单次压缩调用的输入预算：压缩模型窗口的四分之三，留给 prompt 与快照输出；压缩模型窗口未知时按会话模型的算。 */
export function compactionBudgetTokens(
  budget: ContextBudget,
  compactionWindowTokens: number | undefined,
): number {
  const windowTokens =
    compactionWindowTokens ?? budget.windowTokens ?? NOMINAL_WINDOW_TOKENS;
  return Math.round(windowTokens * COMPACT_BUDGET_RATIO);
}

/** 粗估 token：中日韩字符约一个一个 token，其余约四个一个 token。只给写入限流用——工具产出可能上百 KB，不值得每个都跑分词器。 */
export function roughTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCjk(text.charCodeAt(i))) cjk++;
  }
  return Math.round(cjk * 1.1 + (text.length - cjk) * 0.25);
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}
