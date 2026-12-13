import { Controller, Get, Inject } from '@nestjs/common';
import { Public } from '../../guards/auth.guard';
import { HEALTH_PORT, type HealthPort } from './health.port';

// 就绪/存活探针:多实例测试与部署按此等实例起好。
@Controller('health')
export class HealthController {
  constructor(@Inject(HEALTH_PORT) private readonly health: HealthPort) {}

  @Public()
  @Get()
  check(): Promise<{ ok: boolean; db: boolean; redis: boolean }> {
    return this.health.check();
  }
}
