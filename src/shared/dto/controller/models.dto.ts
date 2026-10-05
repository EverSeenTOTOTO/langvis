import { BaseDto, dto } from '../base';

export interface ModelsQueryRequest {
  type?: string;
}

@dto<ModelsQueryRequest>({
  type: 'object',
  properties: {
    type: { type: 'string', nullable: true },
  },
})
export class ModelsQueryRequestDto
  extends BaseDto
  implements ModelsQueryRequest
{
  type?: string;
}
