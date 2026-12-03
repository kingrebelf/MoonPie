import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CrashFallback, ErrorBoundary } from '../src/components/ErrorBoundary';

// No DOM in these tests: the boundary's life cycle is driven by hand, the way React calls it.
function caught(props: ConstructorParameters<typeof ErrorBoundary>[0], error: Error): ErrorBoundary {
  const b = new ErrorBoundary(props);
  b.state = ErrorBoundary.getDerivedStateFromError(error);
  b.setState = ((next: Partial<typeof b.state>) => {
    b.state = { ...b.state, ...next };
  }) as typeof b.setState;
  return b;
}

describe('ErrorBoundary', () => {
  it('draws its children while nothing broke', () => {
    expect(renderToStaticMarkup(<ErrorBoundary><p>fine</p></ErrorBoundary>)).toBe('<p>fine</p>');
  });

  it('shows the default fallback with the message, "Try again" and "Reload the app"', () => {
    const b = caught({ children: <p>x</p> }, new Error('kaboom'));
    const html = renderToStaticMarkup(<>{b.render()}</>);
    expect(html).toContain('This page crumbled');
    expect(html).toContain('kaboom');
    expect(html).toContain('Try again');
    expect(html).toContain('Reload the app');
    expect(html).toContain('role="alert"');
  });

  it('uses a custom fallback, whose reset draws the children again', () => {
    const b = caught({ children: <p>back</p>, fallback: (e, reset) => <button onClick={reset}>{e.message}</button> }, new Error('nope'));
    expect(renderToStaticMarkup(<>{b.render()}</>)).toBe('<button>nope</button>');
    b.reset();
    expect(renderToStaticMarkup(<>{b.render()}</>)).toBe('<p>back</p>');
  });

  it('recovers when resetKey changes, and not before', () => {
    const b = caught({ children: <p>ok</p>, resetKey: 'a' }, new Error('broke'));
    b.componentDidUpdate({ resetKey: 'a' });
    expect(b.state.error).not.toBeNull();
    (b as { props: unknown }).props = { children: <p>ok</p>, resetKey: 'b' };
    b.componentDidUpdate({ resetKey: 'a' });
    expect(b.state.error).toBeNull();
    expect(renderToStaticMarkup(<>{b.render()}</>)).toBe('<p>ok</p>');
  });

  it('reports to onError instead of the console', () => {
    const onError = vi.fn();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = caught({ onError }, new Error('e'));
    b.componentDidCatch(new Error('e'), { componentStack: '' });
    expect(onError).toHaveBeenCalledOnce();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('turns a thrown non-Error into an Error', () => {
    expect(ErrorBoundary.getDerivedStateFromError('text').error).toBeInstanceOf(Error);
  });

  it('lets the fallback replace the extra buttons', () => {
    const html = renderToStaticMarkup(<CrashFallback error={new Error('m')} reset={() => {}} actions={<a>Go to Sessions</a>} />);
    expect(html).toContain('Go to Sessions');
    expect(html).not.toContain('Reload the app');
  });
});
