import { Link } from 'reknew';

export default function NotFound() {
  return (
    <div data-testid="not-found-page">
      <h2>404 - Post Not Found</h2>
      <Link to="/">Back to Home</Link>
    </div>
  );
}
