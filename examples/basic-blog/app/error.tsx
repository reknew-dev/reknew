export default function ErrorBoundary({ error, reset }: { error: unknown; reset: () => void }) {
  return (
    <div data-testid="error-page">
      <h2>Something went wrong!</h2>
      <p>{String(error)}</p>
      <button type="button" onClick={() => reset()}>
        Try again
      </button>
    </div>
  );
}
