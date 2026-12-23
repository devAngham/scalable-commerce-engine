import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { ProductsService } from '../src/products/products.service';

describe('product sku', () => {
  const setup = () => {
    const product = {
      // Prisma throws when a unique lookup has no value
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.sku == null) throw new Error('sku is missing');
        return where.sku === 'taken' ? { id: 'product-1' } : null;
      }),
      create: jest.fn().mockResolvedValue({ id: 'product-2' }),
    };
    const service = new ProductsService(
      { product } as any,
      { deletePattern: jest.fn() } as any,
      { indexProduct: jest.fn() } as any,
    );
    const create = (sku?: string) =>
      service.createProduct({ name: 'Phone', priceCents: 500, categoryId: 'category-1', sku }, 'seller-1');

    return { product, create };
  };

  it.each([undefined, 'new'])('creates a product with sku %s', async (sku) => {
    const { create } = setup();

    await expect(create(sku)).resolves.toEqual({ product: { id: 'product-2' } });
  });

  it('rejects a sku that is already used', async () => {
    const { product, create } = setup();

    await expect(create('taken')).rejects.toThrow(ConflictException);
    expect(product.create).not.toHaveBeenCalled();
  });
});
