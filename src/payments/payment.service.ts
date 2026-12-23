import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Order, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

import Stripe from 'stripe';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from '../notifications/notifications.service';

// Orders with no payment activity for this long are cancelled and their stock released
const ABANDONED_AFTER_MS = 30 * 60 * 1000;

type OrderNotification = {
  userId: string;
  title: string;
  message: string;
  type: string;
};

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
    let event: Stripe.Event;
    try {
      event = await this.stripe.webhooks.constructEvent(
        raw,
        signatureHeader,
        this.config.get<string>('STRIPE_WEBHOOK_SECRET')!
      );
      } catch (err) {
      throw new BadRequestException(`Webhook signature verification failed`);
    }

    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const orderId = paymentIntent.metadata?.orderId;

    // The event and its effect are saved together: if anything throws, both are
    // rolled back and Stripe sends the event again.
    const notification = await this.prisma.$transaction(async (tx) => {
      // stripeEventId is unique, so an event Stripe sends twice is handled only once
      const { count } = await tx.webhookEvent.createMany({
        data: [{
          stripeEventId: event.id,
          type: event.type,
          payload: event as unknown as Prisma.InputJsonValue,
          stripeCreatedAt: new Date(event.created * 1000),
          status: 'PROCESSED',
          processedAt: new Date(),
          attempts: 1,
          orderId,
        }],
        skipDuplicates: true,
      });
      if (!count || !orderId) return null;

      if (event.type === 'payment_intent.succeeded') {
        return this.handlePaymentSucceeded(tx, orderId, paymentIntent.id);
      }
      if (event.type === 'payment_intent.payment_failed') {
        return this.handlePaymentFailed(tx, orderId, paymentIntent.id);
      }
      return null;
    }, { timeout: 15000 }); // the third failure calls Stripe inside the transaction

    // Sent outside the transaction: a failed notification must not roll back the order
    if (notification) {
      const { userId, ...message } = notification;
      this.notificationsService.sendNotification(userId, message);
    }

    return { received: true };
  }

  private async handlePaymentSucceeded(
    tx: Prisma.TransactionClient,
    orderId: string,
    paymentIntentId: string,
  ): Promise<OrderNotification | null> {
    const order = await this.lockUnpaidOrder(tx, orderId);
    if (!order) return null;

    await tx.order.update({
      where: { id: orderId },
      data: { status: 'COMPLETED', paymentIntentId },
    });

    return {
      userId: order.userId,
      title: 'Payment Successful',
      message: 'Your order has been paid successfully.',
      type: 'PAYMENT_SUCCESS',
    };
  }

  private async handlePaymentFailed(
    tx: Prisma.TransactionClient,
    orderId: string,
    paymentIntentId: string,
  ): Promise<OrderNotification | null> {
    const order = await this.lockUnpaidOrder(tx, orderId);
    if (!order) return null;

    const newAttempts = order.paymentAttempts + 1;

    if (newAttempts >= 3) {
      // Cancel in Stripe first, so the customer can't pay for a cancelled order.
      // If this throws, the order stays as is and Stripe resends the webhook.
      await this.stripe.paymentIntents.cancel(
        paymentIntentId,
        {},
        { idempotencyKey: `cancel-${paymentIntentId}` }
      );
      await this.cancelOrderAndRestoreStock(tx, order, newAttempts);

      return {
        userId: order.userId,
        title: 'Order Updated',
        message: 'Your order was cancelled after 3 failed payment attempts. Please create a new order to try again.',
        type: 'ORDER_UPDATE',
      };
    }

    await tx.order.update({
      where: { id: orderId },
      data: { status: 'PENDING', paymentAttempts: newAttempts },
    });

    return {
      userId: order.userId,
      title: 'Order Updated',
      message: `Payment failed. You have ${3 - newAttempts} attempt(s) remaining.`,
      type: 'ORDER_UPDATE',
    };
  }

  // Locks the order so two events can't change it at once. Returns null if it is
  // already completed, cancelled or refunded.
  // PENDING counts as unpaid too: a failed attempt moves the order back to PENDING,
  // but the customer can still retry the same intent.
  private async lockUnpaidOrder(tx: Prisma.TransactionClient, orderId: string): Promise<Order | null> {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId } });

    if (!order || !['PENDING', 'PAYMENT_PENDING'].includes(order.status)) return null;
    return order;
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

    const cancelled = await this.prisma.$transaction((tx) =>
      this.cancelOrderAndRestoreStock(tx, order, order.paymentAttempts)
    );
    if (!cancelled) return;

    this.notificationsService.sendNotification(order.userId, {
      title: 'Order Updated',
      message: 'Your order was cancelled because the payment was not completed.',
      type: 'ORDER_UPDATE',
    });
  }

  // Returns false if the order changed since it was read, so stock is never restored twice
  private async cancelOrderAndRestoreStock(
    tx: Prisma.TransactionClient,
    order: Order,
    paymentAttempts: number,
  ): Promise<boolean> {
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
      // Only if still COMPLETED: a second request at the same time must not restore stock again
      const { count } = await tx.order.updateMany({
        where: { id: orderId, status: 'COMPLETED' },
        data: { status: 'REFUNDED' },
      });
      if (!count) {
        throw new BadRequestException('Order already refunded');
      }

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
