import { Controller, Get, Inject } from '@nestjs/common';
import { configSchema } from '@/server/modules/conversation/contracts';
import { SkillService } from './application/service/skill.service';

@Controller('agent')
export class AgentController {
  constructor(
    @Inject(SkillService) private readonly skillService: SkillService,
  ) {}

  // 收敛单一 agent 后返回聚合后的对话配置 schema（各域 ConfigFragment 平铺）。
  @Get()
  getConfig() {
    return configSchema;
  }

  @Get('skills')
  async listSkills() {
    return this.skillService.getAllSkillInfo();
  }
}
