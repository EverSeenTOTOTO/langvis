import type { ThemeMode } from '@/shared/entities/Settings';
import { BaseDto, dto } from '../base';

// 可空是 ajv 类型对可选字段的要求，不是语义：null 由服务层按「没传」处理。
export interface UpdateSettingsRequest {
  themeMode?: ThemeMode | null;
  locale?: string | null;
  observabilityEnabled?: boolean | null;
}

@dto<UpdateSettingsRequest>({
  type: 'object',
  properties: {
    themeMode: {
      type: 'string',
      enum: ['light', 'dark'] as ThemeMode[],
      nullable: true,
    },
    locale: { type: 'string', nullable: true },
    observabilityEnabled: { type: 'boolean', nullable: true },
  },
  additionalProperties: false,
})
export class UpdateSettingsRequestDto
  extends BaseDto
  implements UpdateSettingsRequest
{
  themeMode?: ThemeMode | null;
  locale?: string | null;
  observabilityEnabled?: boolean | null;
}
