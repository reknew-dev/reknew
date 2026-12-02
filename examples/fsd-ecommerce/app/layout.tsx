import type { ReactNode } from 'react';
import { Link } from 'reknew';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <div className="app-root">
      <header>
        <nav>
          <Link to="/">Reknew Shop</Link>
          {' | '}
          <Link to="/cart">Cart</Link>
        </nav>
      </header>
      <main>{children}</main>
    </div>
  );
}
