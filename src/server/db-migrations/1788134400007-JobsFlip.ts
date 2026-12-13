import { MigrationInterface, QueryRunner } from 'typeorm';

// 作业脊柱翻转:run 生命周期事实从事件日志移除(由 jobs 表承载,状态机不可逆),
// 子 run 生命周期行不再记录(parentRunId 列随之删除)。
export class JobsFlip1788134400007 implements MigrationInterface {
  name = 'JobsFlip1788134400007';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "conversation_events" WHERE "type" IN ('run_started', 'run_ended')`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_conversation_events_run_started"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_conversation_events_run_ended"`,
    );
    await queryRunner.query(
      `ALTER TABLE "conversation_events" DROP COLUMN IF EXISTS "parentRunId"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 不可逆:生命周期行已由 jobs 表承载,不回填。
    void queryRunner;
  }
}
