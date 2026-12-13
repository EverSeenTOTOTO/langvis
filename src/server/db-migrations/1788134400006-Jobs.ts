import { MigrationInterface, QueryRunner } from 'typeorm';

// 生成作业表(纯增量):状态机不可逆,"每会话至多一个 running"由部分唯一索引兜底,
// 同会话同 clientRequestId 至多一个(用户消息幂等)。turnId 外键级联——rewind 删 turn 连带删 job。
export class Jobs1788134400006 implements MigrationInterface {
  name = 'Jobs1788134400006';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "jobs" (
        "id" varchar(16) NOT NULL,
        "conversationId" varchar(16) NOT NULL,
        "turnId" varchar(16) NOT NULL,
        "attempt" int NOT NULL DEFAULT 1,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "reason" text,
        "owner" varchar(64),
        "leaseExpiresAt" timestamp,
        "cancelRequested" boolean NOT NULL DEFAULT false,
        "clientRequestId" varchar(64),
        "ttftMs" int,
        "tokens" jsonb,
        "upstreamResponseId" varchar(128),
        "errorCode" varchar(32),
        "createdAt" timestamp NOT NULL,
        "startedAt" timestamp,
        "finishedAt" timestamp,
        CONSTRAINT "PK_jobs" PRIMARY KEY ("id"),
        CONSTRAINT "FK_jobs_conversation" FOREIGN KEY ("conversationId")
          REFERENCES "conversations"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_jobs_turn" FOREIGN KEY ("turnId")
          REFERENCES "conversation_events"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_jobs_one_running_per_conv" ON "jobs" ("conversationId") WHERE "status" = 'running'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_jobs_client_request" ON "jobs" ("conversationId", "clientRequestId") WHERE "clientRequestId" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_jobs_pending" ON "jobs" ("conversationId", "createdAt") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_jobs_turn" ON "jobs" ("turnId", "attempt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "jobs"`);
  }
}
