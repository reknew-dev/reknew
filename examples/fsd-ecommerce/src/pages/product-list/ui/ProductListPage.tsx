import { Suspense } from 'react';
import { Image, Link, useAction } from 'reknew';
import { addToCartAction } from '../../../entities/cart/model/cart.server';
import { productListLoader } from '../../../entities/product/model/product.server';
import { userProfileLoader } from '../../../entities/user/model/user.server';

function UserBanner() {
  const user = userProfileLoader.read({});
  return (
    <div data-testid="user-banner">
      Hello, {user.name} ({user.isLoggedIn ? 'Member' : 'Guest'})
    </div>
  );
}

function UserBannerSkeleton() {
  return <div data-testid="user-banner-skeleton">Loading user profile...</div>;
}

export function ProductListPage() {
  const products = productListLoader.read({});
  const { execute: onAddToCart, isPending } = useAction(addToCartAction);

  return (
    <div data-testid="product-list-page">
      <Suspense fallback={<UserBannerSkeleton />}>
        <UserBanner />
      </Suspense>
      <h2>Featured Products</h2>
      <div className="product-grid">
        {products.map((product) => (
          <div key={product.id} data-testid={`product-${product.id}`}>
            <Image src={product.imageUrl} alt={product.name} width={300} height={200} />
            <h3>{product.name}</h3>
            <p>${product.price}</p>
            <button
              type="button"
              data-testid={`add-to-cart-${product.id}`}
              disabled={isPending}
              onClick={() =>
                onAddToCart({
                  productId: product.id,
                  name: product.name,
                  price: product.price,
                })
              }
            >
              Add to Cart
            </button>
          </div>
        ))}
      </div>
      <Link to="/cart">Go to Cart</Link>
    </div>
  );
}
