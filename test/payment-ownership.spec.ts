import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentController } from '../src/payments/payment.controller';
import { PaymentService } from '../src/payments/payment.service';

describe('POST /payment', () => {
  const order = { id: 'order-1', userId: 'owner', status: 'PENDING', totalCents: 1999 };

  const setup = (foundOrder: typeof order | null) => {
    const prisma = {
      order: { findUnique: jest.fn().mockResolvedValue(foundOrder), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const service = new PaymentService(prisma as any, { get: () => 'sk_test_fake' } as any, {} as any);
    const createIntent = jest.fn().mockResolvedValue({ id: 'pi_1', client_secret: 'secret' });
    (service as any).stripe = { paymentIntents: { create: createIntent } };

    const pay = (userId: string) =>
      new PaymentController(service).createPaymentIndent({ user: { id: userId } } as any, { orderId: order.id });

    return { prisma, createIntent, pay };
  };

  it('lets the owner pay for their order', async () => {
    const { createIntent, pay } = setup(order);

    await expect(pay('owner')).resolves.toEqual({ clientSecret: 'secret' });
    expect(createIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1999 }),
      { idempotencyKey: 'payment-order-1' },
    );
  });

  it("rejects paying for someone else's order", async () => {
    const { prisma, createIntent, pay } = setup(order);

    await expect(pay('someone-else')).rejects.toThrow(NotFoundException);
    expect(createIntent).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an order that does not exist', async () => {
    const { pay } = setup(null);

    await expect(pay('owner')).rejects.toThrow(NotFoundException);
  });

  it.each(['REFUNDED', 'COMPLETED', 'CANCELLED', 'PROCESSING'])('rejects a %s order', async (status) => {
    const { prisma, createIntent, pay } = setup({ ...order, status });

    await expect(pay('owner')).rejects.toThrow(BadRequestException);
    expect(createIntent).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });
});
