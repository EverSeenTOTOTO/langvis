import { MigrationInterface, QueryRunner } from 'typeorm';

// 会话分组退场(基线 conversation §2):网页端会话树早已不渲染,CLI 以工作目录组织会话——一个目录就是一个集合。
// 会话行与它的工作目录都保留;分组归属与组内排序随表删除。
export class DropGroups1788134400011 implements MigrationInterface {
  name = 'DropGroups1788134400011';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "conversations" DROP COLUMN IF EXISTS "groupId"`,
    );
    await queryRunner.query(
      `ALTER TABLE "conversations" DROP COLUMN IF EXISTS "order"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "conversation_groups"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 表与列可重建,分组归属不可恢复:存量会话全部视为未分组。
    await queryRunner.query(`
      CREATE TABLE "conversation_groups" (
        "id" character varying(16) NOT NULL,
        "name" character varying(255) NOT NULL,
        "order" integer NOT NULL DEFAULT 0,
        "userId" uuid NOT NULL,
        "createdAt" TIMESTAMP NOT NULL,
        CONSTRAINT "PK_3b744f3be8a84bf8107f9b09720" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `ALTER TABLE "conversations" ADD "groupId" character varying(16) NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "conversations" ADD "order" integer NOT NULL DEFAULT 0`,
    );
  }
}
