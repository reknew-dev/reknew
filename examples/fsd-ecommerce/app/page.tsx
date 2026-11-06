import { createHead } from 'reknew';
import { productListLoader } from '../src/entities/product/model/product.server';
import { ProductListPage } from '../src/pages/product-list/ui/ProductListPage';

export const head = createHead(
  productListLoader,
  () => ({}),
  () => ({ title: 'Shop Home | Reknew FSD Ecommerce' }),
);

export default function Page() {
  return <ProductListPage />;
}
