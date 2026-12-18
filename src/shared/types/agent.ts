// Agent 上下文领域类型。

import type { JSONSchemaType } from 'ajv';

// AgentRun 生命周期状态。
export type RunStatus =
  | 'initialized'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ToolKind = 'read' | 'write';

// 工具声明契约:实现侧 config 的形状(schema 边界校验、固定段渲染、分组与并发声明)。
export interface ToolConfig<
  Input = Record<string, unknown>,
  Output = Record<string, unknown>,
> {
  name: string;
  description: string;
  /** read = 无本地副作用,可与同批其它 read 工具并发;write = 改变状态,批执行时是栅栏。 */
  kind: ToolKind;
  /** 所属组:决定在哪些预设下可见、内联还是只列目录。 */
  group: string;
  inputSchema?: JSONSchemaType<Input>;
  outputSchema?: JSONSchemaType<Output>;
  // Treat tool output as untrusted external content — wrapped with untrusted_content tags
  untrustedOutput?: boolean;
}

// 技能元信息。来自 `skills/<id>/skill.md` 的 front matter;group 缺省为 general。
export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  group: string;
}
