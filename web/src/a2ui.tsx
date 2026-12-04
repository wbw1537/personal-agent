import { Component, memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  A2uiStore, registerA2uiSurfaceElement, type A2uiSurfaceModel, type A2uiSurfaces, type HvA2uiSurfaceElement,
} from '../../packages/a2ui-kit/src/index.ts';
import '../../packages/a2ui-kit/src/styles.css';
import type { DetailedHTMLProps, HTMLAttributes } from 'react';
import type { A2uiActionMessage, Message } from './api.ts';
declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'hv-a2ui-surface': DetailedHTMLProps<HTMLAttributes<HvA2uiSurfaceElement>, HvA2uiSurfaceElement>;
    }
  }
}

registerA2uiSurfaceElement();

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

function SurfaceElement({ surface }: { surface: A2uiSurfaceModel }) {
  const ref = useRef<HvA2uiSurfaceElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element) element.surface = surface;
  }, [surface]);
  return <hv-a2ui-surface data-theme="console" ref={ref} />;
}

export const A2uiSurfaceView = memo(function A2uiSurfaceView({ surface }: { surface: A2uiSurfaceModel }) {
  return <SurfaceBoundary surface={surface}><SurfaceElement surface={surface} /></SurfaceBoundary>;
});
