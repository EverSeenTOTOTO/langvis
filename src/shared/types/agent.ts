// Agent 上下文领域类型。

import type { JSONSchemaType } from 'ajv';

// AgentRun 生命周期状态。
export type RunStatus =
  | 'initialized'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

// 工具声明契约:实现侧 config 的形状(schema 边界校验、roster/prompt 渲染、并发声明)。
export interface ToolConfig<
  Input = Record<string, unknown>,
  Output = Record<string, unknown>,
> {
  extends?: string;
  name: string;
  description: string;
  inputSchema?: JSONSchemaType<Input>;
  outputSchema?: JSONSchemaType<Output>;
  enabled?: boolean;
  /** Treat tool output as untrusted external content — wrapped with untrusted_content tags */
  untrustedOutput?: boolean;
  // 并发声明：'parallel' = 只读/无本地副作用，可与同批其他 parallel 工具并发执行； 缺省 'serial' = 写操作或状态协调工具，执行时排干在飞行批独自运行（栅栏）。
  concurrency?: 'parallel' | 'serial';
}

// 技能元信息。来自 `skills/<id>/skill.md` 的 front matter；客户端技能选择器消费。
export interface SkillInfo {
  id: string;
  name: string;
  description: string;
}
