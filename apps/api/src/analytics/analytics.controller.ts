import { Controller, Get, Param, Query } from '@nestjs/common';
import {
  analyticsQuerySchema,
  idSchema,
  type Analytics,
  type AnalyticsQuery,
  type SessionUser,
} from '@links/shared';

import { CurrentUser } from '../common/session.guard';
import { ZodPipe } from '../common/zod.pipe';
import { AnalyticsService } from './analytics.service';

@Controller('links/:id/analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get()
  report(
    @CurrentUser() user: SessionUser,
    @Param('id', new ZodPipe(idSchema)) id: string,
    @Query(new ZodPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<Analytics> {
    return this.analytics.report(user, id, query);
  }
}
