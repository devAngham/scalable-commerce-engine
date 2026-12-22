import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Order } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

import Stripe from 'stripe';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from '../notifications/notifications.service';

// Orders with no payment activity for this long are cancelled and their stock released
const ABANDONED_AFTER_MS = 30 * 60 * 1000;

@Injectable()
export class PaymentService {

  private stripe: Stripe;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly notificationsService: NotificationsService,
  ){
    this.stripe = new Stripe(this.config.get<string>('STRIPE_SECRET_KEY')!)
  }

  async createPaymentIndent(orderId: string, userId: string) {
    const existOrder = await this.prisma.order.findUnique(
      { where: { id: orderId }},
    );
    // Same 404 for a missing order and someone else's order, so order ids are not leaked
    if (!existOrder || existOrder.userId !== userId) {
      throw new NotFoundException('Order not exist');
    }

    const { totalCents, id, status } = existOrder;

    if (status === 'COMPLETED') {
      throw new BadRequestException('Order already completed');
    }

    if (status === 'PAYMENT_PENDING') {
      throw new BadRequestException('Payment already in progress');
    }

    if (status === 'CANCELLED') {
      throw new BadRequestException('Order was cancelled — please create a new order');
    }

    // Covers every other status, e.g. a REFUNDED order must not be paid again
    if (status !== 'PENDING') {
      throw new BadRequestException('Order can not be paid');
    }
    
    const result = await this.stripe.paymentIntents.create({
      amount: totalCents,
      currency: 'usd',
      metadata: { orderId: id },
      automatic_payment_methods: {
      enabled: true,
      allow_redirects: 'never',   // يمنع طرق الدفع اللي تحتاج redirect
        },
    },
      // Retrying the same order returns the same intent instead of a second payable one
      { idempotencyKey: `payment-${id}` }
    );
    // Only if still PENDING: the order may have been cancelled while we were calling Stripe
    const { count } = await this.prisma.order.updateMany({
      where: { id: orderId, status: 'PENDING' },
      data: { status: 'PAYMENT_PENDING', paymentIntentId: result.id },
    });
    if (!count) {
      throw new BadRequestException('Order can not be paid');
    }
    return { clientSecret: result.client_secret }
  }

  async verifyPayment(raw: string | Buffer, signatureHeader: string) {
    let result;
    try {
      result = await this.stripe.webhooks.constructEvent(
        raw,
        signatureHeader,
        this.config.get<string>('STRIPE_WEBHOOK_SECRET')!
      );
      } catch (err) {
      throw new BadRequestException(`Webhook signature verification failed`);
    }

      const paymentIntent = result.data.object as Stripe.PaymentIntent;
      const orderId = paymentIntent.metadata?.orderId;

      if (result.type === 'payment_intent.succeeded') {
        const lockedOrder = await this.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ id: string; status: string; userId: string }[]>`
            SELECT id, status, "userId" FROM "Order" WHERE id = ${orderId} FOR UPDATE
          `;
          const order = rows[0];

          // race-condition prevention: if the order is already completed or cancelled,
          // we don't want to process it again, so we return early.
          // PENDING is accepted too: a failed attempt moves the order back to PENDING,
          // but the customer can still retry and pay the same intent.
          if (!order || !['PENDING', 'PAYMENT_PENDING'].includes(order.status)) return null;

          await tx.order.update({
            where: { id: orderId },
            data: { status: 'COMPLETED', paymentIntentId: paymentIntent.id }
          });

          return order;
        });

        if (lockedOrder) {
          // Sent outside the transaction: notification delivery is external I/O
          // (network call to the notifications provider) that shouldn't hold the
          // row lock or DB connection open, and a failure here must not roll back
          // the COMPLETED status that already committed.
          this.notificationsService.sendNotification(lockedOrder.userId, {
            title: 'Payment Successful',
            message: 'Your order has been paid successfully.',
            type: 'PAYMENT_SUCCESS'
          });
        }
      }

      if (result.type === 'payment_intent.payment_failed') {

        const order = await this.prisma.order.findUnique({
        where: { id: orderId }
      });

      if (!order || order.status !== 'PAYMENT_PENDING') return { received: true };
        const newAttempts = order.paymentAttempts + 1;
      if (newAttempts >= 3) {
        // Cancel in Stripe first, so the customer can't pay for a cancelled order.
        // If this throws, the order stays as is and Stripe resends the webhook.
        await this.stripe.paymentIntents.cancel(
          paymentIntent.id,
          {},
          { idempotencyKey: `cancel-${paymentIntent.id}` }
        );

        const cancelled = await this.cancelOrderAndRestoreStock(order, newAttempts);
        if (!cancelled) return { received: true };

      this.notificationsService.sendNotification(order.userId, {
        title: 'Order Updated',
        message: `
          Your order was cancelled after 3 failed payment attempts.
          Please create a new order to try again.
        `,
        type: 'ORDER_UPDATE',
      });

      } else  {
          const { count } = await this.prisma.order.updateMany({
            where: { id: orderId, status: 'PAYMENT_PENDING' },
            data: { status: 'PENDING', paymentAttempts: newAttempts  }
          });
          if (!count) return { received: true };

          this.notificationsService.sendNotification(order.userId, {
            title: 'Order Updated',
            message: `Payment failed. You have ${3 - newAttempts} attempt(s) remaining.`,
            type: 'ORDER_UPDATE',
          });
        }
      }
    return { received: true };
  }

  async cancelAbandonedOrders(): Promise<void> {
    const orders = await this.prisma.order.findMany({
      where: {
        status: { in: ['PENDING', 'PAYMENT_PENDING'] },
        updatedAt: { lt: new Date(Date.now() - ABANDONED_AFTER_MS) },
        // Skip old orders that have an intent in Stripe but no saved id:
        // we can't cancel that intent, so the customer could still pay it.
        OR: [
          { paymentIntentId: { not: null } },
          { status: 'PENDING', paymentAttempts: 0 },
        ],
      },
    });

    for (const order of orders) {
      try {
        await this.cancelAbandonedOrder(order);
      } catch (error) {
        // One failing order must not block the others; it is retried on the next run
        console.error(`Failed to cancel abandoned order ${order.id}:`, error);
      }
    }
  }

  private async cancelAbandonedOrder(order: Order): Promise<void> {
    if (order.paymentIntentId) {
      const intent = await this.stripe.paymentIntents.retrieve(order.paymentIntentId);

      // Already paid or being paid — the webhook will update the order
      if (intent.status === 'succeeded' || intent.status === 'processing') return;

      if (intent.status !== 'canceled') {
        await this.stripe.paymentIntents.cancel(intent.id);
      }
    }

    const cancelled = await this.cancelOrderAndRestoreStock(order, order.paymentAttempts);
    if (!cancelled) return;

    this.notificationsService.sendNotification(order.userId, {
      title: 'Order Updated',
      message: 'Your order was cancelled because the payment was not completed.',
      type: 'ORDER_UPDATE',
    });
  }

  // Returns false if the order changed since it was read, so stock is never restored twice
  private async cancelOrderAndRestoreStock(order: Order, paymentAttempts: number): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id: order.id, status: order.status, updatedAt: order.updatedAt },
        data: { status: 'CANCELLED', paymentAttempts },
      });
      if (!count) return false;

      const orderItems = await tx.orderItem.findMany({
        where: { orderId: order.id },
      });

      for (const item of orderItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity } },
        });
      }

      return true;
    });
  }

  async refundPayment(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId }
    });
    if (!order) {
      throw new NotFoundException('Order not exist');
    }

    if (order.status === 'REFUNDED') {
      throw new BadRequestException('Order already refunded');
    }

    if (order.status !== 'COMPLETED' || !order.paymentIntentId) {
      throw new BadRequestException('Only completed orders can be refunded');
    }

    const refund = await this.stripe.refunds.create(
      { payment_intent: order.paymentIntentId },
      { idempotencyKey: `refund-${orderId}` }
    );

    // Restore stock for each item — the refunded order's products return to inventory
    await this.prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: { status: 'REFUNDED' },
      });

      const orderItems = await tx.orderItem.findMany({
        where: { orderId },
      });

      for (const item of orderItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity } },
        });
      }
    });

    
    this.notificationsService.sendNotification(order.userId, {
      title: 'Order Refunded',
      message: 'Your order has been refunded successfully.',
      type: 'ORDER_REFUND',
    });

    return { message: 'Order refunded successfully', refundId: refund.id };
  }
}
