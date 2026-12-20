import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { UpdateSettingsRequestDto } from '@/shared/dto/controller';
import {
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { SettingsService } from './application/settings.service';
import { UnsupportedLocaleError } from './infrastructure/locale.service';
@Controller('settings')
export class SettingsController {
  constructor(
    @Inject(SettingsService) private readonly settingsService: SettingsService,
  ) {}

  @Get()
  async getSettings(@Req() req: Request) {
    const userId = req.user?.id;
    if (!userId) {
      throw new HttpException({ error: 'Unauthorized' }, 401);
    }
    return this.settingsService.getSettingsWithTranslations(userId);
  }

  @Put()
  async updateSettings(
    @Body(new DtoValidationPipe(UpdateSettingsRequestDto))
    data: UpdateSettingsRequestDto,
    @Req() req: Request,
  ) {
    const userId = req.user?.id;
    if (!userId) {
      throw new HttpException({ error: 'Unauthorized' }, 401);
    }
    try {
      await this.settingsService.updateSettings(userId, data);
    } catch (error) {
      if (error instanceof UnsupportedLocaleError) {
        throw new HttpException({ error: error.message }, 400);
      }
      throw error;
    }
    return this.settingsService.getSettingsWithTranslations(userId);
  }
}
