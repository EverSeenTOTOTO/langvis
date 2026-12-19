import { MigrationInterface, QueryRunner } from 'typeorm';

// 可观测性的全局开关放在用户设置里（基线决策 13）：默认开，改了立刻对新运行生效，不用重启。
export class ObservabilitySwitch1788134400015 implements MigrationInterface {
  name = 'ObservabilitySwitch1788134400015';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "settings" ADD "observabilityEnabled" boolean NOT NULL DEFAULT true`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "settings" DROP COLUMN "observabilityEnabled"`,
    );
  }
}
