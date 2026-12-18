import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HumanInputController } from '@/server/modules/job/human-input.controller';
import type { JobControl } from '@/server/modules/job/application/job-control';

// 控制器只是 HTTP 适配:寻址与跨实例路由都在 JobControl(其单测在 job 模块)。
describe('HumanInputController（以 jobId 经控制面提交/查询）', () => {
  let control: {
    submitInput: ReturnType<typeof vi.fn>;
    inputStatus: ReturnType<typeof vi.fn>;
  };
  let controller: HumanInputController;

  beforeEach(() => {
    control = { submitInput: vi.fn(), inputStatus: vi.fn() };
    controller = new HumanInputController(control as unknown as JobControl);
  });

  it('提交成功 → success,并透传 data 与 action', async () => {
    control.submitInput.mockResolvedValue('success');
    await expect(
      controller.submitInput('job_1', { data: { name: 'John' } }),
    ).resolves.toEqual({ success: true });
    expect(control.submitInput).toHaveBeenCalledWith(
      'job_1',
      { name: 'John' },
      'submit',
      undefined,
    );
  });

  it('取消与子 agent 上报的 requestId 都透传（旧客户端的冗余 runId 也收）', async () => {
    control.submitInput.mockResolvedValue('success');
    await controller.submitInput('job_parent', {
      runId: 'job_parent',
      requestId: 'tc_1#run_child',
      action: 'cancel',
    });
    expect(control.submitInput).toHaveBeenCalledWith(
      'job_parent',
      {},
      'cancel',
      'tc_1#run_child',
    );
    await controller.getStatus('job_parent', 'tc_1#run_child');
    expect(control.inputStatus).toHaveBeenCalledWith(
      'job_parent',
      'tc_1#run_child',
    );
  });

  it('作业不在任何实例 → 404;已提交 → 400', async () => {
    control.submitInput.mockResolvedValue('not_found');
    await expect(
      controller.submitInput('job_1', { data: {} }),
    ).rejects.toMatchObject({
      status: 404,
      response: { success: false, error: 'Request not found or expired' },
    });

    control.submitInput.mockResolvedValue('already_submitted');
    await expect(
      controller.submitInput('job_1', { data: {} }),
    ).rejects.toMatchObject({
      status: 400,
      response: { success: false, error: 'Request already submitted' },
    });
  });

  it('getStatus:无待输入 → exists:false;有 → 原样返回', async () => {
    control.inputStatus.mockResolvedValue(null);
    await expect(controller.getStatus('job_1')).resolves.toEqual({
      exists: false,
    });

    const status = {
      exists: true,
      submitted: false,
      message: 'ok?',
      schema: {},
    };
    control.inputStatus.mockResolvedValue(status);
    await expect(controller.getStatus('job_1')).resolves.toEqual(status);
  });
});
