import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { ProductsController } from '../src/products/products.controller';
import { ProductsService } from '../src/products/products.service';

describe('product ownership', () => {
  const setup = (sellerId: string | null = null) => {
    const product = {
      findUnique: jest.fn().mockResolvedValue({ id: 'product-1', sellerId }),
      create: jest.fn().mockResolvedValue({ id: 'product-1' }),
      update: jest.fn().mockResolvedValue({ id: 'product-1' }),
    };
    const redis = { delX: jest.fn(), deletePattern: jest.fn() };
    const service = new ProductsService({ product } as any, redis as any, { indexProduct: jest.fn() } as any);
    const controller = new ProductsController(service);

    const edit = (id: string, role: string) =>
      controller.update({ user: { id, role } } as any, 'product-1', { priceCents: 500 });

    return { product, controller, edit };
  };

  it('saves the logged-in user as the seller', async () => {
    const { product, controller } = setup();
    product.findUnique.mockResolvedValue(null);

    await controller.create({ user: { id: 'seller-1' } } as any, { name: 'Phone', sku: 'p-1' } as any);
    expect(product.create).toHaveBeenCalledWith({ data: { name: 'Phone', sku: 'p-1', sellerId: 'seller-1' } });
  });

  it('lets a seller edit their own product', async () => {
    const { product, edit } = setup('seller-1');

    await edit('seller-1', 'SELLER');
    expect(product.update).toHaveBeenCalledWith({ where: { id: 'product-1' }, data: { priceCents: 500 } });
  });

  it.each(['seller-2', null])('stops a seller from editing a product owned by %s', async (owner) => {
    const { product, edit } = setup(owner);

    await expect(edit('seller-1', 'SELLER')).rejects.toThrow(ForbiddenException);
    expect(product.update).not.toHaveBeenCalled();
  });

  it.each(['seller-1', null])('lets an admin edit a product owned by %s', async (owner) => {
    const { product, edit } = setup(owner);

    await edit('admin-1', 'ADMIN');
    expect(product.update).toHaveBeenCalledTimes(1);
  });
});
