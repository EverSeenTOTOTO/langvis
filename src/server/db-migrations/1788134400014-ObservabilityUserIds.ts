import { MigrationInterface, QueryRunner } from 'typeorm';

// 记录表里的用户 id 对齐 conversations.userId（varchar）：better-auth 的用户 id 不是 UUID，uuid 列会拒写。
export class ObservabilityUserIds1788134400014 implements MigrationInterface {
  name = 'ObservabilityUserIds1788134400014';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "run_records" ALTER COLUMN "userId" TYPE varchar(64) USING "userId"::text`,
    );
    await queryRunner.query(
      `ALTER TABLE "run_tool_calls" ALTER COLUMN "answeredBy" TYPE varchar(64) USING "answeredBy"::text`,
    );
    await queryRunner.query(
      `ALTER TABLE "request_traces" ALTER COLUMN "userId" TYPE varchar(64) USING "userId"::text`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "request_traces" ALTER COLUMN "userId" TYPE uuid USING NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "run_tool_calls" ALTER COLUMN "answeredBy" TYPE uuid USING NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "run_records" ALTER COLUMN "userId" TYPE uuid USING NULL`,
    );
  }
}
