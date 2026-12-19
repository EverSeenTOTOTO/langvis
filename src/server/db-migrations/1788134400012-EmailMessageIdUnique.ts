import { MigrationInterface, QueryRunner } from 'typeorm';

// 来信的 Message-ID 是幂等键:先查后插有并发双写的窗口,唯一索引让同一封信的第二次插入在库层撞车。
// 取代迁移 0001 建的非唯一索引(唯一索引同样服务按 Message-ID 的查找);库里若已有重复行,这一步会失败——那正是要人来看的信号。
export class EmailMessageIdUnique1788134400012 implements MigrationInterface {
  name = 'EmailMessageIdUnique1788134400012';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_ee8cbdef2dcb85731ed1b15a8c"`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_archived_emails_message_id" ON "archived_emails" ("messageId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_archived_emails_message_id"`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_ee8cbdef2dcb85731ed1b15a8c" ON "archived_emails" ("messageId")`,
    );
  }
}
