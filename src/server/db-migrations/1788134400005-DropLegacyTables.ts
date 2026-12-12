import { MigrationInterface, QueryRunner } from 'typeorm';

// 会话事件日志统一后,两张旧事实表退役:messages(消息行模型)与 agent_runs(run 事件流+乐观锁)。
// 旧数据按重建丢弃策略不回填(用户拍板)。
export class DropLegacyTables1788134400005 implements MigrationInterface {
  name = 'DropLegacyTables1788134400005';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "messages"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "agent_runs"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "messages_role_enum"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 不可逆:旧表结构见 BaselineSchema1788134400001(数据已弃)。
    void queryRunner;
  }
}
