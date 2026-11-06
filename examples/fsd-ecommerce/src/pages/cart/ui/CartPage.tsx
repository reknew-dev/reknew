import { Link, useAction } from 'reknew';
import { cartLoader } from '../../../entities/cart/model/cart.server';
import { logoutAction, userProfileLoader } from '../../../entities/user/model/user.server';

export function CartPage() {
  const cart = cartLoader.read({});
  const user = userProfileLoader.read({});

  const { execute: onLogout, isPending: isLoggingOut } = useAction(logoutAction);

  const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);

  return (
    <div data-testid="cart-page">
      <h2>Your Cart ({user.name})</h2>
      {cart.length === 0 ? (
        <p data-testid="empty-cart-message">Your cart is empty.</p>
      ) : (
        <ul data-testid="cart-item-list">
          {cart.map((item) => (
            <li key={item.productId} data-testid={`cart-item-${item.productId}`}>
              {item.name} x {item.quantity} - ${item.price * item.quantity}
            </li>
          ))}
        </ul>
      )}
      <div data-testid="cart-total">Total: ${total}</div>
      <button
        type="button"
        data-testid="logout-button"
        disabled={isLoggingOut}
        onClick={() => onLogout({})}
      >
        Logout
      </button>
      <Link to="/">Back to Products</Link>
    </div>
  );
}
