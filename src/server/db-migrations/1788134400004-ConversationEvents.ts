import { MigrationInterface, QueryRunner } from 'typeorm';

// 会话事件日志表(唯一事实源)。两个部分唯一索引做 run 生命周期幂等——并发终态写变重复追加
// →调用方吞掉,取代 agent_runs 的 @Version 乐观锁。
export class ConversationEvents1788134400004 implements MigrationInterface {
  name = 'ConversationEvents1788134400004';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "conversation_events" (
        "id" varchar(16) NOT NULL,
        "conversationId" varchar(16) NOT NULL,
        "seq" bigint NOT NULL,
        "type" varchar(32) NOT NULL,
        "runId" varchar(16),
        "parentRunId" varchar(16),
        "payload" jsonb NOT NULL,
        "at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_conversation_events" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_conversation_events_seq" ON "conversation_events" ("conversationId", "seq")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_conversation_events_run_started" ON "conversation_events" ("runId") WHERE "type" = 'run_started'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_conversation_events_run_ended" ON "conversation_events" ("runId") WHERE "type" = 'run_ended'`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_conversation_events_type" ON "conversation_events" ("conversationId", "type")`,
    );
    await queryRunner.query(`
      ALTER TABLE "conversation_events"
      ADD CONSTRAINT "FK_conversation_events_conversation"
      FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "conversation_events"`);
  }
}
