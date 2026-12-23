import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { validateSync } from 'class-validator';
import { CreateReviewDto } from '../src/reviews/dto/create-review.dto';
import { ReviewsService } from '../src/reviews/reviews.service';

describe('reviews', () => {
  const setup = () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue({ id: 'order-1' }) },
      review: {
        upsert: jest.fn().mockResolvedValue({ id: 'review-1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'review-1' }]),
        aggregate: jest.fn().mockResolvedValue({ _avg: { rating: 4.5 }, _count: 22 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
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

  describe('listing reviews', () => {
    it('returns a page of reviews with the average and count', async () => {
      const { prisma, service } = setup();

      await expect(service.getProductReviews('product-1', 2)).resolves.toEqual({
        reviews: [{ id: 'review-1' }],
        averageRating: 4.5,
        count: 22,
      });
      expect(prisma.review.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { productId: 'product-1' }, skip: 20, take: 20 }),
      );
    });

    it('shows only the first name of the reviewer', async () => {
      const { prisma, service } = setup();

      await service.getProductReviews('product-1', 1);
      const { select } = prisma.review.findMany.mock.calls[0][0];
      expect(select.user).toEqual({ select: { firstName: true } });
      expect(select.userId).toBeUndefined();
    });
  });

  describe('deleting a review', () => {
    it.each([
      ['CUSTOMER', { id: 'review-1', userId: 'user-1' }],
      ['ADMIN', { id: 'review-1' }],
    ])('%s deletes with %p', async (role, where) => {
      const { prisma, service } = setup();

      await service.deleteReview('review-1', { id: 'user-1', role });
      expect(prisma.review.deleteMany).toHaveBeenCalledWith({ where });
    });

    it("returns 404 for a missing review or someone else's review", async () => {
      const { prisma, service } = setup();
      prisma.review.deleteMany.mockResolvedValue({ count: 0 });

      await expect(service.deleteReview('review-1', { id: 'user-1', role: 'CUSTOMER' })).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
