import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentService } from './payment.service';
import { PaymentController } from './payment.controller';
import { AbandonedOrdersProcessor } from './abandoned-orders.processor';
import { PrismaModule } from '../prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    NotificationsModule,
    BullModule.registerQueue({ name: 'abandoned-orders' }),
  ],
  controllers: [PaymentController],
  providers: [PrismaService, PaymentService, AbandonedOrdersProcessor],
  exports: [PaymentService]
})
export class PaymentModule {}
