// 上下文框架的配置片段契约(领域 configSchema 组装器与此同源)。
import type { JSONSchemaType } from 'ajv';

export interface ConfigFragment<K extends string = string, T = unknown> {
  key: K;
  schema: JSONSchemaType<unknown>;
  _?: T;
}

export type ComposeConfig<
  Fragments extends readonly ConfigFragment<string, unknown>[],
> = {
  [F in Fragments[number] as F extends ConfigFragment<infer K, unknown>
    ? K
    : never]?: F extends ConfigFragment<string, infer V> ? V : never;
};
