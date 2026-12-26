import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { Roles } from '../auth/auth.decorators';
import { parse } from '../auth/dto';
import { Tenant, type TenantContext } from '../tenancy/tenancy';
import { AuditService } from './audit.service';

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
});

@Roles('OWNER')
@Controller('audit-logs')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@Tenant() t: TenantContext, @Query() query: unknown) {
    return this.audit.list(t.tenantId, parse(listQuery, query));
  }
}
