import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { PaymentService } from '../src/payments/payment.service';

describe('refundPayment', () => {
  const setup = () => {
    const order = { id: 'order-1', userId: 'owner', status: 'COMPLETED', paymentIntentId: 'pi_1' };
    const prisma: any = {
      $transaction: jest.fn((fn: any) => fn(prisma)),
      order: {
        findUnique: jest.fn(async () => ({ ...order })),
        update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.status !== order.status) return { count: 0 };
          Object.assign(order, data);
          return { count: 1 };
        }),
      },
      orderItem: { findMany: jest.fn().mockResolvedValue([{ productId: 'product-1', quantity: 2 }]) },
      product: { update: jest.fn() },
    };
    const notifications = { sendNotification: jest.fn() };
    const service = new PaymentService(prisma, { get: () => 'sk_test_fake' } as any, notifications as any);
    (service as any).stripe = { refunds: { create: jest.fn().mockResolvedValue({ id: 're_1' }) } };

    return { order, prisma, notifications, service };
  };

  it('refunds the order and restores stock', async () => {
    const { order, prisma, service } = setup();

    await expect(service.refundPayment('order-1')).resolves.toMatchObject({ refundId: 're_1' });
    expect(order.status).toBe('REFUNDED');
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
  });

  it('restores stock once when two refunds arrive together', async () => {
    const { prisma, notifications, service } = setup();

    const results = await Promise.allSettled([
      service.refundPayment('order-1'),
      service.refundPayment('order-1'),
    ]);

    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestException);
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
    expect(notifications.sendNotification).toHaveBeenCalledTimes(1);
  });
});
