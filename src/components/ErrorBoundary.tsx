/** 主界面错误边界：渲染异常时显示可读信息与“重新加载”，避免白屏。 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 只写本地控制台，不上报网络
    console.error('[界面异常]', error, info.componentStack);
  }

  private handleReload = (): void => {
    this.setState({ error: null });
    window.location.reload();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error !== null) {
      return (
        <div className="crash" role="alert">
          <h1 className="crash__title">界面出现异常</h1>
          <p className="crash__hint">挂件界面渲染失败。可以先重新加载；若反复出现请重启应用。</p>
          <pre className="crash__detail">{error.message}</pre>
          <button type="button" className="btn" onClick={this.handleReload}>
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
