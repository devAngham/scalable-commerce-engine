import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Review } from '@prisma/client';

import { Role } from '../common/decorators/roles.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { CreateReviewDto } from './dto/create-review.dto';

const REVIEWS_PER_PAGE = 20;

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

  async getProductReviews(productId: string, page: number) {
    const reviews = await this.prisma.review.findMany({
      where: { productId },
      orderBy: { createdAt: 'desc' },
      skip: (Math.max(page, 1) - 1) * REVIEWS_PER_PAGE,
      take: REVIEWS_PER_PAGE,
      select: {
        id: true,
        rating: true,
        comment: true,
        createdAt: true,
        user: { select: { firstName: true } }, // public route: no email or user id
      },
    });
    const stats = await this.prisma.review.aggregate({
      where: { productId },
      _avg: { rating: true },
      _count: true,
    });

    return { reviews, averageRating: stats._avg.rating, count: stats._count };
  }

  async deleteReview(id: string, user: { id: string; role: string }): Promise<{ message: string }> {
    const { count } = await this.prisma.review.deleteMany({
      where: user.role === Role.ADMIN ? { id } : { id, userId: user.id },
    });
    if (!count) {
      throw new NotFoundException('Review not found');
    }

    return { message: 'Review deleted successfully' };
  }
}
