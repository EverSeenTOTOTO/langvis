import { BaseDto, dto } from '../base';

export interface SubmitHumanInputRequest {
  /** 以 URL 参数为准； body 里的 runId 只是客户端习惯带的冗余字段。 */
  runId?: string;
  data?: Record<string, unknown>;
  /** 缺省 submit。 */
  action?: 'submit' | 'cancel';
  /** 子 agent 上报的请求 id（elicitation 的 requestId）：答案据此回到发起提问的子 run。 */
  requestId?: string;
}

@dto<SubmitHumanInputRequest>({
  type: 'object',
  properties: {
    runId: { type: 'string', nullable: true },
    data: { type: 'object', additionalProperties: true, nullable: true },
    action: { type: 'string', enum: ['submit', 'cancel'], nullable: true },
    requestId: { type: 'string', nullable: true },
  },
  required: [],
  additionalProperties: false,
})
export class SubmitHumanInputRequestDto
  extends BaseDto
  implements SubmitHumanInputRequest
{
  runId?: string;
  data?: Record<string, unknown>;
  action?: 'submit' | 'cancel';
  requestId?: string;
}

export interface SubmitHumanInputResponse {
  success: boolean;
  error?: string;
}

export interface GetHumanInputStatusRequest {
  runId: string;
}

@dto<GetHumanInputStatusRequest>({
  type: 'object',
  properties: {
    runId: { type: 'string' },
  },
  required: ['runId'],
  additionalProperties: false,
})
export class GetHumanInputStatusRequestDto
  extends BaseDto
  implements GetHumanInputStatusRequest
{
  runId!: string;
}

export interface GetHumanInputStatusResponse {
  exists: boolean;
  submitted?: boolean;
  message?: string;
  schema?: Record<string, unknown>;
}
