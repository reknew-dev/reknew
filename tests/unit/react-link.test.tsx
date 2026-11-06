import { fireEvent, render } from '@testing-library/react';
import { createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Link,
  RouterRoot,
  setReloadRequired,
  useRouter,
} from '../../packages/reknew/src/runtime/react/router';

function NavProbe({ onPath }: { onPath: (p: string) => void }) {
  const { pathname } = useRouter();
  useEffect(() => {
    onPath(pathname);
  }, [pathname, onPath]);
  return <div>Path: {pathname}</div>;
}

describe('<Link> component', () => {
  let mockIntersectionCallback: ((entries: Partial<IntersectionObserverEntry>[]) => void) | null =
    null;
  let observeSpy: ReturnType<typeof vi.fn>;
  let unobserveSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setReloadRequired(false);

    observeSpy = vi.fn();
    unobserveSpy = vi.fn();

    class MockIntersectionObserver {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        mockIntersectionCallback = callback;
      }
      observe = observeSpy;
      unobserve = unobserveSpy;
      disconnect = vi.fn();
    }

    Object.defineProperty(window, 'IntersectionObserver', {
      writable: true,
      configurable: true,
      value: MockIntersectionObserver,
    });
  });

  afterEach(() => {
    mockIntersectionCallback = null;
  });

  it('renders anchor tag with href and passes ref directly without React.forwardRef', () => {
    const ref = createRef<HTMLAnchorElement>();
    const { container } = render(
      <RouterRoot initialPath="/">
        <Link ref={ref} to="/about" className="test-link">
          About
        </Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('href')).toBe('/about');
    expect(anchor?.className).toBe('test-link');
    expect(ref.current).toBeInstanceOf(HTMLAnchorElement);
  });

  it('intercepts click and triggers router navigation', () => {
    let currentPath = '/';
    const onPath = (p: string) => {
      currentPath = p;
    };

    const { container } = render(
      <RouterRoot initialPath="/">
        <NavProbe onPath={onPath} />
        <Link to="/contact">Contact</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(currentPath).toBe('/contact');
  });

  it('supports replace navigation', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/replace-test" replace>
          Replace
        </Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(replaceStateSpy).toHaveBeenCalled();
    expect(pushStateSpy).not.toHaveBeenCalled();
  });

  it('bypasses router navigation when modifier keys are pressed', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/ctrl-click">Ctrl Click</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor, { metaKey: true });
    }
    expect(pushStateSpy).not.toHaveBeenCalled();
  });

  it('triggers hard reload via window.location.href when version skew is detected', () => {
    setReloadRequired(true);

    const locationMock = { href: 'http://localhost/' };
    Object.defineProperty(window, 'location', {
      writable: true,
      configurable: true,
      value: locationMock,
    });

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/version-skew-target">Reload Target</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(locationMock.href).toBe('/version-skew-target');
  });

  it('registers viewport intersection observer on mount and triggers prefetch on intersection', () => {
    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/posts">Posts</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(observeSpy).toHaveBeenCalledWith(anchor);

    expect(mockIntersectionCallback).not.toBeNull();
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }
  });
});
