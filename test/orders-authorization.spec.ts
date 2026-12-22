import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { OrdersController } from '../src/orders/orders.controller';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';

describe('PATCH /orders/:id/status', () => {
  const handler = OrdersController.prototype.updateOrderStatus;

  const canActivate = (role: string) =>
    new RolesGuard(new Reflector()).canActivate({
      getHandler: () => handler,
      getClass: () => OrdersController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as any);

  it('runs JwtAuthGuard then RolesGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([JwtAuthGuard, RolesGuard]);
  });

  it('allows only admins', () => {
    expect(canActivate('ADMIN')).toBe(true);
    expect(canActivate('CUSTOMER')).toBe(false);
    expect(canActivate('SELLER')).toBe(false);
  });
});
