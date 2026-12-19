import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn } from 'typeorm';
import { UserEntity } from './User';

export type ThemeMode = 'light' | 'dark';

export interface Settings {
  userId: string;
  themeMode: ThemeMode;
  locale: string;
  /** 可观测性的全局开关（按用户）：关掉后新运行不记录、不计用量（可观测性基线 §5.7）。 */
  observabilityEnabled: boolean;
}

@Entity('settings')
export class SettingsEntity implements Settings {
  @PrimaryColumn('uuid')
  userId!: string;

  @Column({ type: 'varchar', length: 16, default: 'dark' })
  themeMode!: ThemeMode;

  @Column({ type: 'varchar', length: 16, default: 'en_US' })
  locale!: string;

  @Column({ type: 'boolean', default: true })
  observabilityEnabled!: boolean;

  @OneToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user!: typeof UserEntity;
}
