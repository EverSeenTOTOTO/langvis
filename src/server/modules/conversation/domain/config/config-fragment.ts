// 契约本体在 shared/context(框架所有);此处 re-export 保 BC 内引用稳定。
export type {
  ConfigFragment,
  ComposeConfig,
} from '@/server/shared/context/config-fragment';
