import { Controller, Get } from '@nestjs/common';
import { asc, menuCategories, menuItems } from '@ros/db';
import { AllowAnonymous } from '../auth/auth.decorators';
import { DbService } from '../db/db.service';
import { Tenant, type TenantContext } from '../tenancy/tenancy';

/**
 * Pattern every tenant-scoped endpoint follows:
 *   1. @Tenant() gives the tenant that the guard resolved (never from the body)
 *   2. db.forTenant() opens a transaction with the tenant context, RLS does the rest
 * @AllowAnonymous(): the customer menu needs a restaurant but NOT a logged-in user.
 */
@AllowAnonymous()
@Controller('menu')
export class MenuController {
  constructor(private readonly db: DbService) {}

  @Get()
  async list(@Tenant() t: TenantContext) {
    return this.db.forTenant(t.tenantId, async (tx) => {
      const categories = await tx.select().from(menuCategories).orderBy(asc(menuCategories.sortOrder));
      const items = await tx.select().from(menuItems).orderBy(asc(menuItems.sortOrder));
      return categories.map((c) => ({
        id: c.id,
        name: c.name,
        items: items
          .filter((i) => i.categoryId === c.id && i.isAvailable)
          .map((i) => ({ id: i.id, name: i.name, description: i.description, priceMinor: i.priceMinor })),
      }));
    });
  }
}
