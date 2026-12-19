import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { HumanInputController } from '@/server/modules/job/human-input.controller';
import type { JobControl } from '@/server/modules/job/application/job-control';

// 控制器是 HTTP 适配:归属校验、寻址、状态码映射在这里;跨实例路由在 JobControl(其单测在 job 模块)。
describe('HumanInputController（以 jobId 经控制面提交/查询）', () => {
  const reqOf = (userId?: string) =>
    ({ user: userId ? { id: userId } : undefined }) as Request;
  let control: {
    submitInput: ReturnType<typeof vi.fn>;
    inputStatus: ReturnType<typeof vi.fn>;
  };
  let conversation: { ownsJob: ReturnType<typeof vi.fn> };
  let controller: HumanInputController;

  beforeEach(() => {
    control = { submitInput: vi.fn(), inputStatus: vi.fn() };
    conversation = { ownsJob: vi.fn().mockResolvedValue(true) };
    controller = new HumanInputController(
      control as unknown as JobControl,
      conversation as never,
    );
  });

  it('提交成功 → success,并透传 data 与 action', async () => {
    control.submitInput.mockResolvedValue('success');
    await expect(
      controller.submitInput('job_1', { data: { name: 'John' } }, reqOf('u1')),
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
    await controller.submitInput(
      'job_parent',
      {
        runId: 'job_parent',
        requestId: 'tc_1#run_child',
        action: 'cancel',
      },
      reqOf('u1'),
    );
    expect(control.submitInput).toHaveBeenCalledWith(
      'job_parent',
      {},
      'cancel',
      'tc_1#run_child',
    );
    await controller.getStatus('job_parent', 'tc_1#run_child', reqOf('u1'));
    expect(control.inputStatus).toHaveBeenCalledWith(
      'job_parent',
      'tc_1#run_child',
    );
  });

  it('作业不在任何实例 → 404;已提交 → 400', async () => {
    control.submitInput.mockResolvedValue('not_found');
    await expect(
      controller.submitInput('job_1', { data: {} }, reqOf('u1')),
    ).rejects.toMatchObject({
      status: 404,
      response: { success: false, error: 'Request not found or expired' },
    });

    control.submitInput.mockResolvedValue('already_submitted');
    await expect(
      controller.submitInput('job_1', { data: {} }, reqOf('u1')),
    ).rejects.toMatchObject({
      status: 400,
      response: { success: false, error: 'Request already submitted' },
    });
  });

  it('getStatus:无待输入 → exists:false;有 → 原样返回', async () => {
    control.inputStatus.mockResolvedValue(null);
    await expect(
      controller.getStatus('job_1', undefined, reqOf('u1')),
    ).resolves.toEqual({
      exists: false,
    });

    const status = {
      exists: true,
      submitted: false,
      message: 'ok?',
      schema: {},
    };
    control.inputStatus.mockResolvedValue(status);
    await expect(
      controller.getStatus('job_1', undefined, reqOf('u1')),
    ).resolves.toEqual(status);
  });

  it('未登录 → 401，不查归属也不碰控制面', async () => {
    await expect(
      controller.submitInput('job_1', { data: {} }, reqOf()),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      controller.getStatus('job_1', undefined, reqOf()),
    ).rejects.toMatchObject({ status: 401 });
    expect(conversation.ownsJob).not.toHaveBeenCalled();
    expect(control.submitInput).not.toHaveBeenCalled();
    expect(control.inputStatus).not.toHaveBeenCalled();
  });

  it('自己的作业 → 归属校验通过后照常提交', async () => {
    control.submitInput.mockResolvedValue('success');
    await expect(
      controller.submitInput(
        'job_1',
        { data: { confirmed: true } },
        reqOf('u1'),
      ),
    ).resolves.toEqual({ success: true });
    expect(conversation.ownsJob).toHaveBeenCalledWith('job_1', 'u1');
  });

  it('别人的作业 → 与作业不存在同一个 404，不向控制面提交', async () => {
    conversation.ownsJob.mockResolvedValue(false);

    await expect(
      controller.submitInput(
        'job_1',
        { data: { confirmed: true } },
        reqOf('u2'),
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { success: false, error: 'Request not found or expired' },
    });
    await expect(
      controller.getStatus('job_1', undefined, reqOf('u2')),
    ).rejects.toMatchObject({
      status: 404,
      response: { success: false, error: 'Request not found or expired' },
    });
    expect(control.submitInput).not.toHaveBeenCalled();
    expect(control.inputStatus).not.toHaveBeenCalled();
  });
});
