import { createTag, invalidate, serverAction, serverLoader } from 'reknew';

export interface CartItem {
  productId: string;
  name: string;
  price: number;
  quantity: number;
}

export const CartTag = createTag(() => 'user-cart');

export const mockUserCart: CartItem[] = [
  {
    productId: 'p1',
    name: 'Reknew Mechanical Keyboard',
    price: 149,
    quantity: 1,
  },
];

export const cartLoader = serverLoader(
  async () => {
    return mockUserCart;
  },
  {
    scope: 'private',
    cacheTag: () => [CartTag()],
    serverStaleTime: 60_000,
    staleTime: 5_000,
  },
);

export const addToCartAction = serverAction(
  async ({ productId, name, price }: { productId: string; name: string; price: number }) => {
    const existing = mockUserCart.find((i) => i.productId === productId);
    if (existing) {
      existing.quantity += 1;
    } else {
      mockUserCart.push({ productId, name, price, quantity: 1 });
    }
    await invalidate(CartTag());
    return { ok: true, cart: mockUserCart };
  },
);
