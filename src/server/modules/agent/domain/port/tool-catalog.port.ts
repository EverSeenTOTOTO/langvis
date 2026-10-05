import type { Tool } from '../model/tool.base';

// conv 侧过程摘要需要的工具目录面(按 id 取工具以自述)——跨 BC 消费经 AGENT_TOOL_CATALOG_PORT。
export interface ToolCatalogPort {
  resolve(id: string): Tool | undefined;
}
