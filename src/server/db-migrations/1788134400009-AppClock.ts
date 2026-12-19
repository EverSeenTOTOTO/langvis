import { MigrationInterface, QueryRunner } from 'typeorm';

// 时间戳统一到应用时钟:库默认 now() 是库时钟(会话 UTC),应用写的 createdAt 是进程本地墙钟,同一张表两套时钟差 8 小时。
// 删默认值让没给值的 INSERT 直接失败;存量库时钟列拨 8 小时(jobs 按"早于应用时钟列"识别)。前提已核实,换环境别照抄。
const CLOCK_COLUMNS: Array<[table: string, column: string]> = [
  ['conversation_events', 'at'],
  ['conversations', 'createdAt'],
  ['conversation_groups', 'createdAt'],
  ['documents', 'createdAt'],
  ['documents', 'updatedAt'],
  ['document_chunks', 'createdAt'],
];

export class AppClock1788134400009 implements MigrationInterface {
  name = 'AppClock1788134400009';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of CLOCK_COLUMNS) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ALTER COLUMN "${column}" DROP DEFAULT`,
      );
    }
    const shift = `+ interval '8 hours'`;
    await queryRunner.query(
      `UPDATE "jobs" SET "startedAt" = "startedAt" ${shift} WHERE "startedAt" < "createdAt"`,
    );
    await queryRunner.query(
      `UPDATE "jobs" SET "finishedAt" = "finishedAt" ${shift} WHERE "finishedAt" < "createdAt"`,
    );
    await queryRunner.query(
      `UPDATE "conversation_events" SET "at" = "at" ${shift}`,
    );
    await queryRunner.query(
      `UPDATE "conversations" SET "createdAt" = "createdAt" ${shift}`,
    );
    await queryRunner.query(
      `UPDATE "conversation_groups" SET "createdAt" = "createdAt" ${shift}`,
    );
    await queryRunner.query(
      `UPDATE "documents" SET "createdAt" = "createdAt" ${shift}, "updatedAt" = "updatedAt" ${shift}`,
    );
    await queryRunner.query(
      `UPDATE "document_chunks" SET "createdAt" = "createdAt" ${shift}`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 只还默认值;拨过的存量数据不回拨——哪些行来自库时钟,拨完就分辨不出了。
    for (const [table, column] of CLOCK_COLUMNS) {
      await queryRunner.query(
        `ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DEFAULT now()`,
      );
    }
  }
}
