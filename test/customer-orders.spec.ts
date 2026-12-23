import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { OrdersController } from '../src/orders/orders.controller';
import { OrdersService } from '../src/orders/orders.service';

describe('customer orders', () => {
  const setup = () => {
    const order = { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) };
    const service = new OrdersService({ order } as any, {} as any, {} as any);
    return { order, service };
  };

  it('requires login on both routes', () => {
    const { getMyOrders, getMyOrder } = OrdersController.prototype;

    expect(Reflect.getMetadata(GUARDS_METADATA, getMyOrders)).toEqual([JwtAuthGuard]);
    expect(Reflect.getMetadata(GUARDS_METADATA, getMyOrder)).toEqual([JwtAuthGuard]);
  });

  it('lists only the orders of the user, newest first', async () => {
    const { order, service } = setup();

    await service.getMyOrders('user-1', 1);
    expect(order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' }, orderBy: { createdAt: 'desc' }, skip: 0, take: 20 }),
    );
  });

  it.each([[2, 20], [3, 40], [0, 0], [-5, 0]])('page %i skips %i orders', async (page, skip) => {
    const { order, service } = setup();

    await service.getMyOrders('user-1', page);
    expect(order.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip }));
  });

  it('returns the details of an order', async () => {
    const { order, service } = setup();
    order.findFirst.mockResolvedValue({ id: 'order-1' });

    await expect(service.getMyOrder('user-1', 'order-1')).resolves.toEqual({ order: { id: 'order-1' } });
  });

  it("returns 404 for a missing order or someone else's order", async () => {
    const { order, service } = setup();

    await expect(service.getMyOrder('user-1', 'order-1')).rejects.toThrow(NotFoundException);
    expect(order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'order-1', userId: 'user-1' } }),
    );
  });
});
