import { createTag, serverLoader } from 'reknew';

export interface Product {
  id: string;
  name: string;
  price: number;
  imageUrl: string;
}

export const ProductTag = createTag((id: string) => `product:${id}`);
export const ProductsListTag = createTag(() => 'products-list');

export const mockProducts: Product[] = [
  {
    id: 'p1',
    name: 'Reknew Mechanical Keyboard',
    price: 149,
    imageUrl: '/keyboard.jpg',
  },
  {
    id: 'p2',
    name: 'Ultra-wide Developer Monitor',
    price: 499,
    imageUrl: '/monitor.jpg',
  },
  {
    id: 'p3',
    name: 'Ergonomic Desk Mat',
    price: 39,
    imageUrl: '/mat.jpg',
  },
];

export const productListLoader = serverLoader(
  async () => {
    return mockProducts;
  },
  {
    scope: 'public',
    schema: { parse: (val: unknown) => (val && typeof val === 'object' ? val : {}) },
    cacheTag: () => [ProductsListTag()],
    serverStaleTime: 600_000,
    staleTime: 60_000,
  },
);
