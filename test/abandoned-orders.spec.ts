import 'reflect-metadata';
import { PaymentService } from '../src/payments/payment.service';

describe('cancelAbandonedOrders', () => {
  const setup = (intentStatus: string, order: any = {}) => {
    const found = {
      id: 'order-1',
      userId: 'owner',
      status: 'PAYMENT_PENDING',
      paymentAttempts: 0,
      paymentIntentId: 'pi_1',
      updatedAt: new Date('2026-01-01'),
      ...order,
    };
    const prisma: any = {
      $transaction: jest.fn((fn: any) => fn(prisma)),
      order: {
        findMany: jest.fn().mockResolvedValue([found]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orderItem: { findMany: jest.fn().mockResolvedValue([{ productId: 'product-1', quantity: 2 }]) },
      product: { update: jest.fn() },
    };
    const service = new PaymentService(
      prisma,
      { get: () => 'sk_test_fake' } as any,
      { sendNotification: jest.fn() } as any,
    );
    const stripe = {
      retrieve: jest.fn().mockResolvedValue({ id: 'pi_1', status: intentStatus }),
      cancel: jest.fn().mockResolvedValue({}),
    };
    (service as any).stripe = { paymentIntents: stripe };

    return { found, prisma, service, stripe };
  };

  it('cancels the intent, cancels the order and restores stock', async () => {
    const { found, prisma, service, stripe } = setup('requires_payment_method');

    await service.cancelAbandonedOrders();

    expect(stripe.cancel).toHaveBeenCalledWith('pi_1');
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', status: 'PAYMENT_PENDING', updatedAt: found.updatedAt },
      data: { status: 'CANCELLED', paymentAttempts: 0 },
    });
    expect(prisma.product.update).toHaveBeenCalledWith({
      where: { id: 'product-1' },
      data: { stock: { increment: 2 } },
    });
  });

  it('cancels an order whose payment never started without calling Stripe', async () => {
    const { prisma, service, stripe } = setup('', { status: 'PENDING', paymentIntentId: null });

    await service.cancelAbandonedOrders();

    expect(stripe.retrieve).not.toHaveBeenCalled();
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
  });

  it.each(['succeeded', 'processing'])('leaves the order alone when the payment is %s', async (status) => {
    const { prisma, service, stripe } = setup(status);

    await service.cancelAbandonedOrders();

    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('does not restore stock if the order changed in the meantime', async () => {
    const { prisma, service } = setup('requires_payment_method');
    prisma.order.updateMany.mockResolvedValue({ count: 0 });

    await service.cancelAbandonedOrders();

    expect(prisma.product.update).not.toHaveBeenCalled();
  });

  it('continues with the other orders when one fails', async () => {
    const { found, prisma, service, stripe } = setup('requires_payment_method');
    prisma.order.findMany.mockResolvedValue([{ ...found, id: 'order-0' }, found]);
    stripe.cancel.mockRejectedValueOnce(new Error('Stripe is down'));
    const log = jest.spyOn(console, 'error').mockImplementation();

    await service.cancelAbandonedOrders();
    log.mockRestore();

    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1);
  });
});
