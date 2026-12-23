import { ForbiddenException, Injectable } from '@nestjs/common';
import { Review } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { CreateReviewDto } from './dto/create-review.dto';

@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService) {}

  // One review per user and product: sending a second one replaces the first
  async saveReview(userId: string, productId: string, dto: CreateReviewDto): Promise<{ review: Review }> {
    const order = await this.prisma.order.findFirst({
      where: { userId, status: 'COMPLETED', items: { some: { productId } } },
    });
    if (!order) {
      throw new ForbiddenException('You can only review products you bought');
    }

    const data = { rating: dto.rating, comment: dto.comment ?? null };
    const review = await this.prisma.review.upsert({
      where: { userId_productId: { userId, productId } },
      create: { userId, productId, ...data },
      update: data,
    });

    return { review };
  }
}
