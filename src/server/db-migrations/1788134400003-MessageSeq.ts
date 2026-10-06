import { MigrationInterface, QueryRunner } from 'typeorm';

// messages 加会话内单调 seq：追加日志的排序键（createdAt 毫秒在同批写入下撞车，无平局裁决）。
// 存量行按 (createdAt, id) 回填；唯一索引 (conversationId, seq) 兼作跨进程写入 tripwire。
export class MessageSeq1788134400003 implements MigrationInterface {
  name = 'MessageSeq1788134400003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "seq" bigint`,
    );
    await queryRunner.query(`
      WITH ordered AS (
        SELECT "id",
               ROW_NUMBER() OVER (PARTITION BY "conversationId" ORDER BY "createdAt" ASC, "id" ASC) AS rn
        FROM "messages"
      )
      UPDATE "messages" m SET "seq" = o.rn
      FROM ordered o WHERE m."id" = o."id"
    `);
    await queryRunner.query(
      `ALTER TABLE "messages" ALTER COLUMN "seq" SET NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_conversation_seq" ON "messages" ("conversationId", "seq")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_messages_conversation_seq"`,
    );
    await queryRunner.query(
      `ALTER TABLE "messages" DROP COLUMN IF EXISTS "seq"`,
    );
  }
}
