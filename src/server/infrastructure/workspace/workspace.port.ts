// 工作区能力契约:消费方(conversation application 与终端)只依赖此接口,
// 具体实现(文件系统 IO)经 WORKSPACE_PORT 注入。
export interface WorkspacePort {
  environmentSnapshot(workDir: string): Promise<string>;
  getWorkDir(conversationId: string): Promise<string>;
  generateEphemeralPath(): string;
  readFile(
    filename: string,
    workDir: string,
  ): Promise<{ content: string; size: number } | null>;
  editFile(
    filename: string,
    oldString: string,
    newString: string,
    workDir: string,
  ): Promise<{ changes: number }>;
  /** 建文件或整体覆盖（父目录按需创建）。 */
  writeFile(
    filename: string,
    content: string,
    workDir: string,
  ): Promise<{ size: number; created: boolean }>;
}

export const WORKSPACE_PORT = Symbol('WORKSPACE_PORT');
