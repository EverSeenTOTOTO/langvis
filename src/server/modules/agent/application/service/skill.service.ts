import fs from 'fs';
import matter from 'gray-matter';
import { globby } from 'globby';
import type { SkillInfo } from '@/shared/types';
import { isProd } from '@/server/utils/env';
import { DEFAULT_SKILL_GROUP } from '@/shared/constants';
import Logger from '@/server/utils/logger';

export type { SkillInfo };

interface SkillEntry extends SkillInfo {
  filePath: string;
}

export class SkillService {
  private skills = new Map<string, SkillEntry>();
  private isInitialized = false;

  private readonly logger = Logger.child({ source: 'SkillService' });

  async initialize(): Promise<void> {
    if (this.isInitialized) return;
    this.isInitialized = true;

    try {
      const pattern = `./${isProd ? 'dist' : 'src'}/server/modules/agent/implementations/skills/*/skill.md`;

      const skillPaths = await globby(pattern, {
        cwd: process.cwd(),
        absolute: true,
      });

      for (const absolutePath of skillPaths) {
        try {
          const raw = fs.readFileSync(absolutePath, 'utf-8');
          const { data } = matter(raw);

          const parts = absolutePath.split('/');
          const skillFolder = parts[parts.length - 2];
          const id = skillFolder;

          const name = data.name ?? id;
          const description = data.description ?? '';

          this.skills.set(id, {
            id,
            name,
            description,
            group:
              typeof data.group === 'string' ? data.group : DEFAULT_SKILL_GROUP,
            filePath: absolutePath,
          });
        } catch (error) {
          this.logger.error(`Failed to load skill at ${absolutePath}:`, error);
        }
      }

      this.logger.info(
        `Discovered ${this.skills.size} skills: ${[...this.skills.values()].map(s => s.id).join(', ')}`,
      );
    } catch (e) {
      this.isInitialized = false;
      this.logger.error('Failed to initialize SkillService:', e);
    }
  }

  async getAllSkillInfo(): Promise<SkillInfo[]> {
    await this.initialize();
    return [...this.skills.values()].map(({ filePath: _, ...info }) => info);
  }

  getCachedSkillIds(): string[] {
    return [...this.skills.keys()];
  }

  getSkillGroup(id: string): string | undefined {
    return this.skills.get(id)?.group;
  }

  /** 技能正文（不含 front matter）；正文每次现读，文件改动在下次加载时生效。 */
  async getSkillContent(id: string): Promise<string | undefined> {
    await this.initialize();
    const skill = this.skills.get(id);
    if (!skill) return undefined;
    return matter(fs.readFileSync(skill.filePath, 'utf-8')).content.trim();
  }
}
