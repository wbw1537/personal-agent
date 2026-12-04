import { A2uiSurface, MarkdownComponentContext, type MarkdownComponentProps } from '@a2ui/react';
import { injectBasicCatalogStyles } from '@a2ui/web_core/catalogs/basic/v1';
import { Component, memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { A2uiStore, type A2uiSurfaceModel, type A2uiSurfaces } from './a2ui-store.ts';
import type { A2uiActionMessage, Message } from './api.ts';
import { renderMarkdown } from './markdown.ts';

if (typeof document !== 'undefined') injectBasicCatalogStyles();

export function useA2uiSurfaces(messages: readonly Message[], onAction: (action: A2uiActionMessage) => void) {
  const store = useRef<A2uiStore>(null);
  const submitAction = useRef(onAction);
  const [surfaces, setSurfaces] = useState<A2uiSurfaces>(() => new Map());
  useLayoutEffect(() => { submitAction.current = onAction; }, [onAction]);
  useLayoutEffect(() => {
    const session = new A2uiStore(action => submitAction.current(action));
    store.current = session;
    return () => {
      store.current = null;
      session.dispose();
    };
  }, []);
  useLayoutEffect(() => {
    if (store.current) setSurfaces(store.current.sync(messages));
  }, [messages]);
  return surfaces;
}

function A2uiMarkdown({ markdown }: MarkdownComponentProps) {
  return <>{renderMarkdown(markdown)}</>;
}

type BoundaryProps = { surface: A2uiSurfaceModel; children: ReactNode };

class SurfaceBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidUpdate(previous: BoundaryProps) {
    if (this.state.failed && previous.surface !== this.props.surface) this.setState({ failed: false });
  }

  render() {
    return this.state.failed ? <p className="turn-notice" role="status">无法显示交互内容</p> : this.props.children;
  }
}

export const A2uiSurfaceView = memo(function A2uiSurfaceView({ surface }: { surface: A2uiSurfaceModel }) {
  return <div className="a2ui-surface-host a2ui-light">
    <SurfaceBoundary surface={surface}>
      <MarkdownComponentContext.Provider value={A2uiMarkdown}>
        <A2uiSurface surface={surface} />
      </MarkdownComponentContext.Provider>
    </SurfaceBoundary>
  </div>;
});
