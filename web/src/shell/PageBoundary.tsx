import { Component, type ReactNode } from 'react';

/**
 * One page's crash stays in that page: without this, a render error unmounts the whole app and the window goes
 * blank (5 Dec: Guide read a field the server no longer sent).
 */
export class PageBoundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidUpdate(prev: { resetKey: string }) { if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null }); }
  componentDidCatch(error: Error) { console.error('page crashed', error); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main style={{ padding: '40px 28px', fontSize: 13, color: 'var(--t2)' }}>
        <div style={{ color: '#F59A9A', marginBottom: 8 }}>This page hit an error and couldn’t be shown.</div>
        <code style={{ color: 'var(--t3)' }}>{this.state.error.message}</code>
      </main>
    );
  }
}
