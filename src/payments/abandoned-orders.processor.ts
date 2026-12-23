import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { OnModuleInit } from '@nestjs/common';
import { Queue } from 'bull';

import { PaymentService } from './payment.service';

@Processor('abandoned-orders')
export class AbandonedOrdersProcessor implements OnModuleInit {
  constructor(
    @InjectQueue('abandoned-orders') private readonly queue: Queue,
    private readonly paymentService: PaymentService,
  ) {}

  // Bull keeps a single schedule in Redis, even with several app instances
  onModuleInit() {
    this.queue
      .add('cancel-abandoned-orders', {}, {
        repeat: { every: 5 * 60 * 1000 },
        removeOnComplete: true,
        removeOnFail: true,
      })
      .catch((error) => console.error('Failed to schedule abandoned orders job:', error));
  }

  @Process('cancel-abandoned-orders')
  async handleCancelAbandonedOrders() {
    await this.paymentService.cancelAbandonedOrders();
  }
}
