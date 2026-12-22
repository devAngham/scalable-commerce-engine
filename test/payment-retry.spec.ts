import 'reflect-metadata';
import { PaymentService } from '../src/payments/payment.service';

describe('payment webhook', () => {
  const setup = (status: string, paymentAttempts = 0) => {
    const order = { id: 'order-1', userId: 'owner', status, paymentAttempts };
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([order]),
      $transaction: jest.fn((fn: any) => fn(prisma)),
      order: {
        findUnique: jest.fn().mockResolvedValue(order),
        update: jest.fn(({ data }: any) => Object.assign(order, data)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.status !== order.status) return { count: 0 };
          Object.assign(order, data);
          return { count: 1 };
        }),
      },
      orderItem: { findMany: jest.fn().mockResolvedValue([{ productId: 'product-1', quantity: 2 }]) },
      product: { update: jest.fn() },
    };
    const service = new PaymentService(
      prisma,
      { get: () => 'sk_test_fake' } as any,
      { sendNotification: jest.fn() } as any,
    );
    const cancel = jest.fn().mockResolvedValue({});
    (service as any).stripe = {
      webhooks: { constructEvent: (event: any) => event },
      paymentIntents: { cancel },
    };

    const send = (type: string) =>
      service.verifyPayment(
        { type, data: { object: { id: 'pi_1', metadata: { orderId: order.id } } } } as any,
        'signature',
      );

    return { order, prisma, cancel, send };
  };

  it('completes the order when a retry succeeds after a failed attempt', async () => {
    const { order, send } = setup('PAYMENT_PENDING');

    await send('payment_intent.payment_failed');
    expect(order).toMatchObject({ status: 'PENDING', paymentAttempts: 1 });

    await send('payment_intent.succeeded');
    expect(order).toMatchObject({ status: 'COMPLETED', paymentIntentId: 'pi_1' });
  });

  it.each(['COMPLETED', 'CANCELLED', 'REFUNDED'])('ignores a success event for a %s order', async (status) => {
    const { prisma, send } = setup(status);

    await send('payment_intent.succeeded');
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('cancels the Stripe intent and restores stock on the third failure', async () => {
    const { order, prisma, cancel, send } = setup('PAYMENT_PENDING', 2);

    await send('payment_intent.payment_failed');
    expect(cancel).toHaveBeenCalledWith('pi_1', {}, { idempotencyKey: 'cancel-pi_1' });
    expect(order.status).toBe('CANCELLED');
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
  });

  it('keeps the order and stock unchanged if Stripe refuses to cancel', async () => {
    const { order, prisma, cancel, send } = setup('PAYMENT_PENDING', 2);
    cancel.mockRejectedValue(new Error('already succeeded'));

    await expect(send('payment_intent.payment_failed')).rejects.toThrow();
    expect(order.status).toBe('PAYMENT_PENDING');
    expect(prisma.product.update).not.toHaveBeenCalled();
  });
});
