import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { validateSync } from 'class-validator';
import { CreateReviewDto } from '../src/reviews/dto/create-review.dto';
import { ReviewsService } from '../src/reviews/reviews.service';

describe('reviews', () => {
  const setup = () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue({ id: 'order-1' }) },
      review: { upsert: jest.fn().mockResolvedValue({ id: 'review-1' }) },
    };
    return { prisma, service: new ReviewsService(prisma as any) };
  };

  describe('saving a review', () => {
    it('saves one review per user and product', async () => {
      const { prisma, service } = setup();

      await service.saveReview('user-1', 'product-1', { rating: 5, comment: 'Great' });
      expect(prisma.review.upsert).toHaveBeenCalledWith({
        where: { userId_productId: { userId: 'user-1', productId: 'product-1' } },
        create: { userId: 'user-1', productId: 'product-1', rating: 5, comment: 'Great' },
        update: { rating: 5, comment: 'Great' },
      });
    });

    it('rejects a user who did not buy the product', async () => {
      const { prisma, service } = setup();
      prisma.order.findFirst.mockResolvedValue(null);

      await expect(service.saveReview('user-1', 'product-1', { rating: 5 })).rejects.toThrow(ForbiddenException);
      expect(prisma.order.findFirst).toHaveBeenCalledWith({
        where: { userId: 'user-1', status: 'COMPLETED', items: { some: { productId: 'product-1' } } },
      });
      expect(prisma.review.upsert).not.toHaveBeenCalled();
    });

    it.each([[1, true], [5, true], [0, false], [6, false], [4.5, false]])('rating %p valid: %p', (rating, valid) => {
      const errors = validateSync(Object.assign(new CreateReviewDto(), { rating }));
      expect(errors.length === 0).toBe(valid);
    });
  });
});
