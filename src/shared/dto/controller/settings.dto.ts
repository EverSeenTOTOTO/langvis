import type { ThemeMode } from '@/shared/entities/Settings';
import { BaseDto, dto } from '../base';

export interface UpdateSettingsRequest {
  themeMode?: ThemeMode;
  locale?: string;
  observabilityEnabled?: boolean;
}

@dto<UpdateSettingsRequest>({
  type: 'object',
  properties: {
    themeMode: { type: 'string', enum: ['light', 'dark'], nullable: true },
    locale: { type: 'string', nullable: true },
    observabilityEnabled: { type: 'boolean', nullable: true },
  },
  additionalProperties: false,
})
export class UpdateSettingsRequestDto
  extends BaseDto
  implements UpdateSettingsRequest
{
  themeMode?: ThemeMode;
  locale?: string;
  observabilityEnabled?: boolean;
}
