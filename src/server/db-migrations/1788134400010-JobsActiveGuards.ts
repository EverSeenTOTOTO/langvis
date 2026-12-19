import { MigrationInterface, QueryRunner } from 'typeorm';

// 作业表补强:(conversationId) 单列、键不可变——删会话时的级联删除与会话级查找靠它;状态是易变列,不进键,
// 活跃作业的读取改写成 OR 让规划器走已有的两个部分索引(BitmapOr)。UNIQUE (turnId) WHERE 活跃让并发重试在库层撞车。
export class JobsActiveGuards1788134400010 implements MigrationInterface {
  name = 'JobsActiveGuards1788134400010';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "idx_jobs_conversation" ON "jobs" ("conversationId")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_jobs_one_active_per_turn" ON "jobs" ("turnId") WHERE "status" IN ('pending', 'running')`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_jobs_one_active_per_turn"`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_jobs_conversation"`);
  }
}
