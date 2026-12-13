import { MigrationInterface, QueryRunner } from 'typeorm';

// 排队先于历史:排队中的用户消息只存作业表(payload),轮到它才写入事件日志——
// 日志因此严格按轮次连续。turnId 指向的事件此刻尚不存在,原外键随之解除(rewind 显式删作业行)。
export class JobsQueue1788134400008 implements MigrationInterface {
  name = 'JobsQueue1788134400008';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "jobs" DROP CONSTRAINT IF EXISTS "FK_jobs_turn"`,
    );
    await queryRunner.query(`ALTER TABLE "jobs" ADD "payload" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "jobs" DROP COLUMN IF EXISTS "payload"`,
    );
    // 外键不回建:已排队的 turn 在日志里没有对应行。
  }
}
