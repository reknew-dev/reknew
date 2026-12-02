import { createHead } from 'reknew';
import { cartLoader } from '../../src/entities/cart/model/cart.server';
import { CartPage } from '../../src/pages/cart/ui/CartPage';

export const head = createHead(
  cartLoader,
  () => ({}),
  () => ({ title: 'Your Cart | Reknew FSD Ecommerce' }),
);

export default function Page() {
  return <CartPage />;
}
